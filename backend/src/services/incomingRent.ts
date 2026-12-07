/**
 * Logging a transfer from a tenant as rent — from the bank, a payment email,
 * or the owner's Apply — with what to do when it is more than the month owes.
 *
 * Paying more than the month's rent happens now and then. Where the extra
 * goes depends on what else the tenant owes:
 *   - nothing else (no back rent, no utility invoice open): the extra is next
 *     month's rent, logged as such, and the owner is told (an insight on the
 *     property, and a note on the payment in Incoming);
 *   - back rent or utilities owed: the owner chooses — next month, back rent
 *     or utilities — so the payment waits in Incoming with the reason.
 * More than a whole extra month is never guessed at: it waits too.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { recordRentPayment, chargesFor, creditedTo } from './rentPaymentService';
import { rentMonthFor } from './p2pPaymentEmails';
import { monthRentDue } from '../lib/rentDue';
import { reimbursableItems, recordReimbursementPayment } from './reimbursement';
import { paysUtilitiesWithRent } from './utilityPayers';
export { paysUtilitiesWithRent };

export type ExtraChoice = 'next' | 'arrears' | 'utilities';

export interface PaymentPlan {
  month: string;              // YYYY-MM the payment is for
  due: number;                // what that month still owes
  extra: number;              // the amount over it (0 when none)
  arrears: number;            // back rent on the lease
  utilitiesOwed: number;      // open utility invoices
  openInvoiceId: string | null;
  nextMonth: string;
  /** null: no extra; 'next': the extra goes to next month on its own; 'utilities': to the tenant's utilities on its own; 'ask': the owner chooses. */
  extraGoes: null | 'next' | 'utilities' | 'ask';
  note: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const ym = (d: Date) => d.toISOString().slice(0, 7);
const addMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
const monthName = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function planPayment(leaseId: string, userId: string, amount: number, period: Date, paidOn?: Date): Promise<PaymentPlan> {
  const lease = await db.lease.findUnique({ where: { id: leaseId }, select: { rentAmount: true, startDate: true, firstMonthRent: true, proratedNextMonth: true, arrearsBalance: true } });
  const rent = Number(lease?.rentAmount ?? 0);
  const due = lease ? Math.max(0, r2(monthRentDue(lease as any, period) + await chargesFor(leaseId, period) - await creditedTo(leaseId, period))) : 0;
  const extra = Math.max(0, r2(amount - due));
  const arrears = Math.max(0, Number(lease?.arrearsBalance ?? 0));
  const month = ym(period), nextMonth = ym(addMonth(period));
  const base = { month, due, extra, arrears, nextMonth };
  if (extra < 0.5) return { ...base, extra: 0, utilitiesOwed: 0, openInvoiceId: null, extraGoes: null, note: null };

  let utilitiesOwed = 0, openInvoiceId: string | null = null;
  try {
    const { invoices } = await reimbursableItems(leaseId, userId);
    const open = invoices.filter(i => i.outstanding > 0.005).sort((a, b) => a.periodStart.localeCompare(b.periodStart));
    utilitiesOwed = r2(open.reduce((s, i) => s + i.outstanding, 0));
    openInvoiceId = open[0]?.id ?? null;
  } catch { /* no utility billing on this lease */ }

  const over = `${usd(extra)} more than ${monthName(month)}'s rent`;
  // Less than a month's rent over, from a tenant who pays the utilities back with the rent: utilities.
  // With back rent owed it could be either, so the owner says.
  if (arrears <= 0.5 && rent > 0 && extra < rent - 0.5 && await paysUtilitiesWithRent(leaseId, paidOn ?? new Date())) {
    return { ...base, utilitiesOwed, openInvoiceId, extraGoes: 'utilities', note: `${over} — recorded as utilities (they pay the utilities back with the rent).` };
  }
  if (arrears > 0.5 || utilitiesOwed > 0.5) {
    const owes = [arrears > 0.5 && `${usd(arrears)} back rent`, utilitiesOwed > 0.5 && `${usd(utilitiesOwed)} in utilities`].filter(Boolean).join(' and ');
    return { ...base, utilitiesOwed, openInvoiceId, extraGoes: 'ask', note: `${over}. They also owe ${owes} — choose where the extra goes.` };
  }
  if (rent > 0 && extra > rent + 0.5) {
    return { ...base, utilitiesOwed, openInvoiceId, extraGoes: 'ask', note: `${over} — more than a month extra. Choose where it goes.` };
  }
  return { ...base, utilitiesOwed, openInvoiceId, extraGoes: 'next', note: `${over} — the extra was applied to ${monthName(nextMonth)}'s rent.` };
}

export interface IncomingToLog {
  txId: string; userId: string; leaseId: string;
  amount: number; date: Date; memo: string | null;
  method: string; bankAccountId?: string | null; notes: string;
  /** The month the owner chose; it is paid first, before anything older. */
  forMonth?: string | null;
  /** Where the extra goes, when the owner has said. */
  choice?: ExtraChoice | null;
}

/**
 * Logs the transfer and marks it applied — unless the extra needs the owner's
 * word, when it is left waiting (status SUGGESTED) with the reason and the
 * plan is returned for the owner to choose.
 */
export async function logIncomingRent(t: IncomingToLog): Promise<{ applied: boolean; plan: PaymentPlan; rentPaymentId: string | null }> {
  const period = t.forMonth ? new Date(`${t.forMonth}-01T00:00:00.000Z`) : await rentMonthFor(t.leaseId, t.date, t.memo);
  const plan = await planPayment(t.leaseId, t.userId, t.amount, period, t.date);
  const choice: ExtraChoice | null = plan.extraGoes === null ? null
    : t.choice ?? (plan.extraGoes === 'next' ? 'next' : plan.extraGoes === 'utilities' ? 'utilities' : null);

  if (plan.extraGoes !== null && !choice) {
    await db.incomingTransaction.update({ where: { id: t.txId }, data: { status: 'SUGGESTED', matchedLeaseId: t.leaseId, reviewNote: plan.note } });
    return { applied: false, plan, rentPaymentId: null };
  }

  const common = { leaseId: t.leaseId, paidDate: t.date, method: t.method as any, bankAccountId: t.bankAccountId ?? undefined };
  let first: { id: string } | null = null;
  let note: string | null = null;
  // What this records, kept on the transaction so its Undo removes exactly that (undoIncoming).
  const refs: AppliedRefs = { rent: [], utilities: [], deposits: [] };

  if (!choice || choice === 'arrears') {
    // One payment for the month; past what it owes it pays down back rent (splitPayment).
    first = await recordRentPayment({ ...common, periodDate: period, amount: t.amount, notes: t.notes, ...(t.forMonth || choice ? { applyTo: 'CURRENT' as const } : {}) });
    refs.rent.push(first.id);
    if (choice === 'arrears') note = `${usd(plan.extra)} over ${monthName(plan.month)}'s rent went to back rent.`;
  } else {
    if (plan.due > 0.005) { first = await recordRentPayment({ ...common, periodDate: period, amount: plan.due, notes: t.notes, applyTo: 'CURRENT' }); refs.rent.push(first.id); }
    if (choice === 'next') {
      const nextP = await recordRentPayment({ ...common, periodDate: addMonth(period), amount: plan.extra, applyTo: 'CURRENT', notes: `${t.notes} · paid ahead: ${usd(plan.extra)} over ${monthName(plan.month)}'s rent` });
      refs.rent.push(nextP.id);
      first ??= nextP;
      note = `${usd(plan.extra)} over ${monthName(plan.month)}'s rent was applied to ${monthName(plan.nextMonth)}'s rent.`;
    } else {
      const util = await recordReimbursementPayment(t.leaseId, t.userId, {
        amount: plan.extra, paidDate: t.date.toISOString().slice(0, 10), method: t.method, bankAccountId: t.bankAccountId ?? null,
        notes: `${t.notes} · ${usd(plan.extra)} over ${monthName(plan.month)}'s rent`, allocations: [], invoiceId: plan.openInvoiceId,
      });
      refs.utilities.push(util.id);
      note = `${usd(plan.extra)} over ${monthName(plan.month)}'s rent went to utilities.`;
    }
  }

  await db.incomingTransaction.update({ where: { id: t.txId }, data: { status: 'APPLIED', matchedLeaseId: t.leaseId, rentPaymentId: first?.id ?? null, reviewNote: note, appliedRefsJson: refs as unknown as Prisma.InputJsonValue } });

  // Extra logged on its own: say so where the owner looks.
  // Utilities from a tenant who always pays them with the rent is no news.
  if (note && !t.choice && plan.extraGoes !== 'utilities') {
    const lease = await db.lease.findUnique({ where: { id: t.leaseId }, select: { unit: { select: { propertyId: true } }, leaseTenants: { select: { tenant: { select: { fullName: true } } } } } });
    const who = lease?.leaseTenants.map(lt => lt.tenant.fullName).join(', ') || 'A tenant';
    if (lease?.unit.propertyId) {
      await db.aIInsight.create({
        data: { propertyId: lease.unit.propertyId, insightType: 'INFO', severity: 'INFO', title: `${who} paid ${usd(plan.extra)} extra`, body: note, dedupeKey: `overpayment:${t.txId}` },
      }).catch(() => {});
    }
  }
  return { applied: true, plan, rentPaymentId: first?.id ?? null };
}

// ─── Utilities ───────────────────────────────────────────────────────────
// A tenant paying back utilities (an invoice from the lease's utility
// reimbursement) is not rent: it is recorded on that invoice.

const UTILITY_MEMO = /util|water|electric|power|\bgas\b|sewer|trash|internet|wifi|reimburs/i;
export const memoSaysUtilities = (memo: string | null | undefined) => !!memo && UTILITY_MEMO.test(memo);

/** The open utility invoice this amount pays: the one whose balance it equals, else the oldest open one. */
export async function utilityInvoiceFor(leaseId: string, userId: string, amount: number): Promise<{ invoiceId: string; outstanding: number; label: string; exact: boolean } | null> {
  try {
    const { invoices } = await reimbursableItems(leaseId, userId);
    const open = invoices.filter(i => i.outstanding > 0.005).sort((a, b) => a.periodStart.localeCompare(b.periodStart));
    const label = (i: typeof open[number]) => `${monthName(i.periodStart.slice(0, 7))}${i.periodEnd.slice(0, 7) !== i.periodStart.slice(0, 7) ? ` – ${monthName(i.periodEnd.slice(0, 7))}` : ''}`;
    const exact = open.find(i => Math.abs(i.outstanding - amount) < 0.5 || Math.abs(i.total - amount) < 0.5);
    const pick = exact ?? open[0];
    return pick ? { invoiceId: pick.id, outstanding: pick.outstanding, label: label(pick), exact: !!exact } : null;
  } catch { return null; }
}

/** The lease's utility invoices, newest first, for the owner to pick from — paid ones too. */
export async function leaseUtilityInvoices(leaseId: string) {
  const rows = await db.reimbursementInvoice.findMany({
    where: { reimbursement: { leaseId }, status: { not: 'DRAFT' } },
    orderBy: { periodStart: 'desc' }, take: 18,
    select: { id: true, periodStart: true, periodEnd: true, total: true, paidAmount: true, status: true },
  });
  return rows.map(i => {
    const start = ym(i.periodStart), end = ym(i.periodEnd);
    return {
      id: i.id, label: `${monthName(start)}${end !== start ? ` – ${monthName(end)}` : ''}`,
      total: Number(i.total), paid: Number(i.paidAmount), outstanding: Math.max(0, r2(Number(i.total) - Number(i.paidAmount))), status: i.status,
    };
  });
}

/**
 * Records the transfer as a utility reimbursement payment and marks it applied:
 * on the invoice the owner picked, or the open one it pays (exactly, else the
 * oldest). An invoice already paid can be picked too: this transfer then
 * replaces what closed it (the payments recorded on it are removed, and the
 * invoice is paid by this one) — the same money logged earlier by hand.
 */
export async function logIncomingUtilities(t: Omit<IncomingToLog, 'forMonth' | 'choice'> & { invoiceId?: string | null }): Promise<{ note: string }> {
  let invoiceId: string | null = null, label = '', exact = false, replaced = 0;
  if (t.invoiceId) {
    const chosen = (await leaseUtilityInvoices(t.leaseId)).find(i => i.id === t.invoiceId);
    if (!chosen) throw new Error('That invoice is not on this lease.');
    invoiceId = chosen.id; label = chosen.label;
    if (chosen.status === 'PAID') {
      const { invoicePayments, deleteReimbursementPayment } = await import('./reimbursement');
      const before = await invoicePayments(chosen.id, t.userId);
      for (const p of before.payments) { await deleteReimbursementPayment(p.id, t.userId); replaced += p.amount; }
      // Marked paid without a payment logged: that mark goes too.
      const left = await db.reimbursementInvoice.findUnique({ where: { id: chosen.id }, select: { paidAmount: true } });
      if (Number(left?.paidAmount ?? 0) > 0.005) {
        replaced += Number(left!.paidAmount);
        await db.reimbursementInvoice.update({ where: { id: chosen.id }, data: { paidAmount: 0, paidAt: null, status: 'SENT' } });
      }
    }
    exact = Math.abs(chosen.total - t.amount) < 0.5;
  } else {
    const inv = await utilityInvoiceFor(t.leaseId, t.userId, t.amount);
    if (inv) { invoiceId = inv.invoiceId; label = inv.label; exact = inv.exact; }
  }
  let util: { id: string };
  if (invoiceId) {
    const { payInvoice } = await import('./reimbursement');
    util = await payInvoice(invoiceId, t.userId, { amount: t.amount, paidAt: t.date.toISOString().slice(0, 10), method: t.method, bankAccountId: t.bankAccountId ?? null, notes: t.notes });
  } else {
    util = await recordReimbursementPayment(t.leaseId, t.userId, {
      amount: t.amount, paidDate: t.date.toISOString().slice(0, 10), method: t.method, bankAccountId: t.bankAccountId ?? null,
      notes: t.notes, allocations: [], invoiceId: null,
    });
  }
  const note = invoiceId
    ? `Applied to utilities — the ${label} invoice${replaced > 0.005 ? `, in place of the ${usd(replaced)} logged on it before` : exact ? ' (paid in full)' : ''}.`
    : 'Applied to utilities (no invoice: recorded on the lease\'s utility payments).';
  const refs: AppliedRefs = { rent: [], utilities: [util.id], deposits: [] };
  await db.incomingTransaction.update({ where: { id: t.txId }, data: { status: 'APPLIED', matchedLeaseId: t.leaseId, rentPaymentId: null, reviewNote: note, appliedRefsJson: refs as unknown as Prisma.InputJsonValue } });
  return { note };
}

/**
 * The auto-log for a transfer from a known tenant (bank feed, payment email,
 * Sync's second look): an amount that is exactly an open utility invoice's —
 * with a memo about utilities, or one that is not the rent — goes to that
 * invoice; otherwise, from the tenant and not marked as something else, it is
 * rent (logIncomingRent). Anything else is left waiting. Returns what it did.
 */
export async function autoLogIncoming(t: Omit<IncomingToLog, 'forMonth' | 'choice'>, sureSender: boolean): Promise<'utilities' | 'rent' | 'waiting'> {
  const inv = await utilityInvoiceFor(t.leaseId, t.userId, t.amount);
  if (inv?.exact) {
    const lease = await db.lease.findUnique({ where: { id: t.leaseId }, select: { rentAmount: true } });
    if (memoSaysUtilities(t.memo) || Math.abs(Number(lease?.rentAmount ?? 0) - t.amount) > 0.5) {
      await logIncomingUtilities(t);
      return 'utilities';
    }
  }
  if (!sureSender) return 'waiting';
  const r = await logIncomingRent(t);
  return r.applied ? 'rent' : 'waiting';
}

/**
 * A logged rent payment that was the tenant paying utilities back: it comes off the rent (what it
 * took off back rent goes back on, as when deleted) and is recorded as a utility payment on the
 * lease, on its open invoice when there is one, with the same date, method and account. For the
 * extra Sollux once put on next month's rent ("paid ahead"), and for the owner's "It was utilities".
 */
export async function rentPaymentToUtilities(userId: string, rentPaymentId: string): Promise<{ note: string } | null> {
  const p = await db.rentPayment.findFirst({
    where: { id: rentPaymentId, lease: { unit: { property: { userId } } } },
    select: { id: true, leaseId: true, amount: true, paidDate: true, method: true, bankAccountId: true, notes: true, appliedToArrears: true, settledRolledRent: true, expenseId: true, periodDate: true, status: true, applyTo: true, createdAt: true },
  });
  if (!p || p.method === 'CREDIT') return null;
  const amount = Number(p.amount);
  const notes = [p.notes, 'moved from rent to utilities'].filter(Boolean).join(' · ');
  const inv = await utilityInvoiceFor(p.leaseId, userId, amount);
  if (inv) {
    const { payInvoice } = await import('./reimbursement');
    await payInvoice(inv.invoiceId, userId, { amount, paidAt: p.paidDate.toISOString().slice(0, 10), method: p.method, bankAccountId: p.bankAccountId, notes });
  } else {
    await recordReimbursementPayment(p.leaseId, userId, { amount, paidDate: p.paidDate.toISOString().slice(0, 10), method: p.method, bankAccountId: p.bankAccountId, notes, allocations: [], invoiceId: null });
  }
  const { balanceHeldBy } = await import('./rentPaymentService');
  const restored = await balanceHeldBy(p);
  await db.rentPayment.delete({ where: { id: p.id } });
  if (restored > 0) await db.lease.update({ where: { id: p.leaseId }, data: { arrearsBalance: { increment: restored } } });
  const note = inv ? `${usd(amount)} moved to utilities — the ${inv.label} invoice.` : `${usd(amount)} moved to utilities.`;
  await db.incomingTransaction.updateMany({ where: { rentPaymentId: p.id }, data: { rentPaymentId: null, reviewNote: note } });
  return { note };
}

/**
 * Once: the extra Sollux put on a coming month's rent ("paid ahead") for a tenant who pays the
 * utilities back with the rent goes to utilities, so the tenant no longer reads as paid for a month
 * they have not paid. Only months still ahead: past months' rent has been reckoned with since.
 */
export async function movePaidAheadToUtilities(): Promise<number> {
  const thisMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const rows = await db.rentPayment.findMany({
    where: { periodDate: { gt: thisMonth }, notes: { contains: '· paid ahead:' }, status: 'RECEIVED' },
    select: { id: true, leaseId: true, paidDate: true, lease: { select: { unit: { select: { property: { select: { userId: true } } } } } } },
  });
  let moved = 0;
  for (const r of rows) {
    if (!(await paysUtilitiesWithRent(r.leaseId, r.paidDate))) continue;
    if (await rentPaymentToUtilities(r.lease.unit.property.userId, r.id).catch(() => null)) moved++;
  }
  return moved;
}

// ─── Security deposits ───────────────────────────────────────────────────
// A new tenant often sends the deposit with the first rent in one transfer.
// The owner says how much of it is deposit; the rest is rent for the month.

/** What part of a transfer looks like a deposit: a lease started in the last 90 days with no deposit on record, paying more than the month still owes. */
export async function depositHint(leaseId: string, userId: string, amount: number, period: Date): Promise<{ suggested: boolean; amount: number; rentDue: number; arrears: number }> {
  const lease = await db.lease.findUnique({ where: { id: leaseId }, select: { startDate: true, _count: { select: { deposits: true } } } });
  const plan = await planPayment(leaseId, userId, amount, period);
  const recent = !!lease?.startDate && Date.now() - lease.startDate.getTime() < 90 * 86_400_000;
  // rentDue and arrears also let Incoming payments ask what an overpayment is for (components/payments/ExtraChoice.tsx).
  return { suggested: recent && (lease?._count.deposits ?? 0) === 0 && plan.extra > 0.5, amount: plan.extra > 0.5 ? plan.extra : amount, rentDue: plan.due, arrears: plan.arrears };
}

/** Records `depositAmount` of the transfer as the lease's security deposit and the rest as rent for the month, and marks it applied. */
export async function logIncomingDeposit(t: Omit<IncomingToLog, 'choice'>, depositAmount: number | null): Promise<{ note: string }> {
  const deposit = r2(Math.min(t.amount, depositAmount != null && depositAmount > 0 ? depositAmount : t.amount));
  const rent = r2(t.amount - deposit);
  const dep = await db.leaseDeposit.create({
    data: { leaseId: t.leaseId, amount: deposit, paidDate: t.date, method: t.method as any, bankAccountId: t.bankAccountId ?? null, notes: `${t.notes} · security deposit` },
  });
  let rentPaymentId: string | null = null, month = '';
  if (rent > 0.005) {
    const period = t.forMonth ? new Date(`${t.forMonth}-01T00:00:00.000Z`) : await rentMonthFor(t.leaseId, t.date, t.memo);
    month = ym(period);
    const p = await recordRentPayment({ leaseId: t.leaseId, periodDate: period, amount: rent, paidDate: t.date, method: t.method as any, bankAccountId: t.bankAccountId ?? undefined, notes: `${t.notes} · with a ${usd(deposit)} deposit`, applyTo: 'CURRENT' });
    rentPaymentId = p.id;
  }
  const note = rent > 0.005 ? `${usd(deposit)} security deposit · ${usd(rent)} rent for ${monthName(month)}.` : `${usd(deposit)} security deposit.`;
  const refs: AppliedRefs = { rent: rentPaymentId ? [rentPaymentId] : [], utilities: [], deposits: [dep.id] };
  await db.incomingTransaction.update({ where: { id: t.txId }, data: { status: 'APPLIED', matchedLeaseId: t.leaseId, rentPaymentId, reviewNote: note, appliedRefsJson: refs as unknown as Prisma.InputJsonValue } });
  return { note };
}

/** What applying an incoming payment recorded (incoming_transactions.appliedRefsJson); charges: late fees a split charged. */
export interface AppliedRefs { rent: string[]; utilities: string[]; deposits: string[]; charges?: string[] }

/** Notes Sollux writes on what it logs from a transfer (routes/transactions.ts txInput, the bank feed, payment emails). */
const LOGGED_FROM = /^(Matched from|Auto-logged|Logged from)\b/;

/**
 * Undo an applied incoming payment — applied to the wrong tenant, or not rent at all: everything it recorded is
 * removed as if never logged (rent through deleteRentPayment, so back rent it paid is owed again; utility payments
 * come off their invoices; a deposit part goes), and the transfer goes back to the list, unmatched, to be applied to
 * the right tenant. A rent payment the owner had logged by hand, which the transfer was only linked to, is kept and
 * unlinked. Applied before what it recorded was kept: the payment it names, and one paid ahead with it, by their notes.
 * The tenant it was applied to (null when nothing was applied).
 */
export async function undoIncoming(userId: string, txId: string): Promise<{ leaseId: string | null; removed: number; kept: number } | null> {
  const tx = await db.incomingTransaction.findFirst({ where: { id: txId, userId } });
  if (!tx) return null;
  if (tx.status !== 'APPLIED') return { leaseId: null, removed: 0, kept: 0 };
  const { deleteRentPayment } = await import('./rentPaymentService');
  const { deleteReimbursementPayment } = await import('./reimbursement');
  let refs = tx.appliedRefsJson as AppliedRefs | null;
  let kept = 0;
  if (!refs) {
    refs = { rent: [], utilities: [], deposits: [] };
    const first = tx.rentPaymentId ? await db.rentPayment.findUnique({ where: { id: tx.rentPaymentId }, select: { id: true, leaseId: true, paidDate: true, notes: true } }) : null;
    if (first && LOGGED_FROM.test(first.notes ?? '')) {
      refs.rent.push(first.id);
      // Paid ahead with it: logged at the same time, its notes the first one's and more.
      const ahead = await db.rentPayment.findMany({ where: { leaseId: first.leaseId, paidDate: first.paidDate, id: { not: first.id }, notes: { startsWith: `${first.notes} · paid ahead` } }, select: { id: true } });
      refs.rent.push(...ahead.map(a => a.id));
    } else if (first) kept++;
  }
  let removed = 0;
  for (const id of refs.rent) if (await deleteRentPayment(userId, id)) removed++;
  for (const id of refs.utilities) { try { await deleteReimbursementPayment(id, userId); removed++; } catch { /* already gone */ } }
  if (refs.deposits.length) removed += (await db.leaseDeposit.deleteMany({ where: { id: { in: refs.deposits }, lease: { unit: { property: { userId } } } } })).count;
  // A late fee the split charged goes with it (off back rent too where the month was rolled in).
  if (refs.charges?.length) {
    const { waiveCharge } = await import('./rentCharges');
    const mine = await db.rentCharge.findMany({ where: { id: { in: refs.charges }, lease: { unit: { property: { userId } } } }, select: { id: true } });
    for (const c of mine) await waiveCharge(c.id);
  }
  await db.aIInsight.deleteMany({ where: { dedupeKey: `overpayment:${tx.id}` } }).catch(() => {});
  await db.incomingTransaction.update({ where: { id: tx.id }, data: { status: 'UNMATCHED', matchedLeaseId: null, rentPaymentId: null, reviewNote: null, appliedRefsJson: Prisma.DbNull } });
  return { leaseId: tx.matchedLeaseId, removed, kept };
}
