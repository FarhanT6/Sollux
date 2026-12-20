/**
 * A tenant's payment that bounced — a check returned unpaid, a transfer reversed. The only way to say so was to delete
 * the payment, which lost that it was paid at all, the bank's fee and the tenant's returned-check fee.
 *
 * Marked bounced (Edit → Bounced… on the payment, or found on its own from the bank's returned-item email or line),
 * the rent payment moves out of rent_payments into bounced_rent_payments: everything that totals rent stops counting it
 * with no change of its own, and what it paid is owed again — the back rent it paid down, and the month's rent it
 * covered once that month rolled into back rent (balanceHeldBy, as deleting it does). A check still pending on the
 * account is no longer pending; the owner's bank's fee is an expense on the property; a returned-payment fee charged to
 * the tenant is a rent charge for the month it bounced in (on back rent too when that month already rolled in). The
 * payment history keeps it as a bounced row, the ledger shows the payment and the check coming back, the timeline says
 * when, and Undo puts every payment back as it was, with its own id.
 *
 * The bank's word that a deposit came back (services/returnedDeposits in this file: noteReturnedDeposit) is kept once
 * however it arrives — the email and the bank line are one — and tied to the rent check it surely is (sureBounce: the
 * check number it names, or the one check of that amount into that account in the 60 days before), else it waits on
 * Incoming payments → Bounced checks and in Needs you. Either way the owner is told at once.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { balanceHeldBy, periodStartOf } from './rentPaymentService';
import { dropFromPendingDeposit, pendingForRentCheck } from './pendingMoney';
import { emailConfigured, smsConfigured, sendAlertEmail, sendAlertSMS } from './notificationService';
import { RETURN_REASON_LABEL, checkNumbersIn, sureBounce, type BounceCandidate, type ReturnReason } from '../lib/returnedItem';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayIso = (d: Date) => d.toISOString().slice(0, 10);
const at = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** Methods a payment can bounce on: money that can come back. Cash and credits cannot. */
export const BOUNCEABLE = ['CHECK', 'MONEY_ORDER', 'BANK_DEPOSIT', 'ACH', 'CARD', 'OTHER', 'SECTION_8', 'RENTAL_ASSISTANCE', 'ZELLE', 'VENMO', 'PAYPAL', 'CASH_APP', 'APPLE_CASH'] as const;
/** What a returned deposited item can be: a paper check. */
const CHECKLIKE = ['CHECK', 'MONEY_ORDER', 'BANK_DEPOSIT'] as const;
const what = (method: string) => (method === 'MONEY_ORDER' ? 'money order' : CHECKLIKE.includes(method as never) ? 'check' : 'payment');

export class BounceError extends Error {}

/** A rent payment row, kept as JSON to be put back as it was. */
type Snapshot = { row: Record<string, unknown>; held: number };
const DATE_FIELDS = ['periodDate', 'paidDate', 'expectedDate', 'depositedAt', 'createdAt'];
function snapshot(p: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) out[k] = v instanceof Date ? v.toISOString() : v instanceof Prisma.Decimal ? v.toString() : v;
  return out;
}
function restoreRow(s: Record<string, unknown>): Prisma.RentPaymentUncheckedCreateInput {
  const out: Record<string, unknown> = { ...s };
  for (const k of DATE_FIELDS) if (typeof out[k] === 'string') out[k] = new Date(out[k] as string);
  return out as unknown as Prisma.RentPaymentUncheckedCreateInput;
}

async function leaseFacts(leaseId: string) {
  return db.lease.findUnique({
    where: { id: leaseId },
    select: {
      id: true, arrearsCaughtUpThrough: true,
      unit: { select: { unitLabel: true, property: { select: { id: true, userId: true, address: true, nickname: true } } } },
      leaseTenants: { select: { tenant: { select: { fullName: true } } } },
    },
  });
}
const tenantsOf = (l: NonNullable<Awaited<ReturnType<typeof leaseFacts>>>) => l.leaseTenants.map(t => t.tenant.fullName).filter(Boolean).join(' & ') || 'The tenant';
const placeOf = (l: NonNullable<Awaited<ReturnType<typeof leaseFacts>>>) => `${l.unit.property.nickname || l.unit.property.address}${l.unit.unitLabel ? ` ${l.unit.unitLabel}` : ''}`;

/** The owner's bank's fee for the returned item: an expense on the property. */
async function bankFeeExpense(userId: string, l: NonNullable<Awaited<ReturnType<typeof leaseFacts>>>, fee: number, on: Date, bankAccountId: string | null, checkAmount: number, method: string, reason: string | null) {
  const acct = bankAccountId ? await db.bankAccount.findFirst({ where: { id: bankAccountId, userId }, select: { name: true, nickname: true, bank: true, last4: true } }) : null;
  const e = await db.expense.create({
    data: {
      userId, propertyId: l.unit.property.id, category: 'OTHER', amount: r2(fee), date: on,
      vendor: acct ? (acct.bank || acct.nickname || acct.name) : 'Bank',
      description: `Returned ${what(method)} fee: ${tenantsOf(l)}'s ${usd(checkAmount)} ${what(method)} came back${reason ? ` (${RETURN_REASON_LABEL[reason as ReturnReason] ?? reason})` : ''}${acct?.last4 ? ` · ··${acct.last4}` : ''}`.slice(0, 500),
    },
    select: { id: true },
  });
  return e.id;
}

export interface BounceInput {
  returnedOn: string;
  reason?: ReturnReason | null;
  /** The owner's bank's fee for it. */
  bankFee?: number | null;
  /** A returned-payment fee charged to the tenant. */
  tenantFee?: number | null;
  source?: 'OWNER' | 'EMAIL' | 'BANK' | 'EMAIL+BANK';
  returnedDepositId?: string | null;
}

/**
 * Mark payments bounced — one check, which may have been logged as several payments of one lease (this month and
 * next). Each moves out of rent_payments with what the back-rent balance held of it put back; the fees are recorded.
 */
export async function markRentBounced(userId: string, paymentIds: string[], input: BounceInput) {
  const ids = [...new Set(paymentIds)];
  if (!ids.length) throw new BounceError('Pick the payment that bounced.');
  const rows = await db.rentPayment.findMany({ where: { id: { in: ids }, lease: { unit: { property: { userId } } } }, orderBy: { createdAt: 'asc' } });
  if (rows.length !== ids.length) throw new BounceError('Payment not found.');
  if (new Set(rows.map(r => r.leaseId)).size > 1) throw new BounceError('A check is one tenant’s: pick payments of one lease.');
  if (rows.some(r => r.method === 'CREDIT' || r.method === 'CASH')) throw new BounceError('Cash and credits toward rent cannot bounce.');
  const l = await leaseFacts(rows[0].leaseId);
  if (!l) throw new BounceError('Payment not found.');
  const returnedOn = at(input.returnedOn);
  const amount = r2(rows.reduce((s, r) => s + Number(r.amount), 0));
  const first = [...rows].sort((a, b) => a.paidDate.getTime() - b.paidDate.getTime())[0];

  // Each payment out as deleting it would take it: what the balance held of it back on the balance, its pending deposit gone.
  const snaps: Snapshot[] = [];
  let wasPending = false;
  for (const p of rows) {
    const held = await balanceHeldBy(p);
    const pending = await db.pendingOutflow.findFirst({
      where: { userId, cleared: false, OR: [{ sourceRef: `rent:${p.id}` }, { sourceRef: { startsWith: 'slip:', contains: `r:${p.id}` } }] }, select: { id: true },
    });
    if (pending) wasPending = true;
    snaps.push({ row: snapshot(p as unknown as Record<string, unknown>), held });
    await db.rentPayment.delete({ where: { id: p.id } });
    await dropFromPendingDeposit(userId, `r:${p.id}`, Number(p.amount)).catch(() => {});
    if (held > 0) await db.lease.update({ where: { id: p.leaseId }, data: { arrearsBalance: { increment: held } } });
  }

  const bankFee = input.bankFee && input.bankFee > 0 ? r2(input.bankFee) : null;
  const bankFeeExpenseId = bankFee ? await bankFeeExpense(userId, l, bankFee, returnedOn, first.bankAccountId, amount, first.method, input.reason ?? null) : null;

  // The tenant's returned-payment fee: charged to the month it bounced in, owed with it.
  const tenantFee = input.tenantFee && input.tenantFee > 0 ? r2(input.tenantFee) : null;
  let tenantFeeChargeId: string | null = null;
  let tenantFeeOnBalance = false;
  if (tenantFee) {
    const period = periodStartOf(returnedOn);
    const c = await db.rentCharge.create({
      data: { leaseId: l.id, periodDate: period, kind: 'RETURNED', amount: tenantFee, chargedOn: returnedOn, note: `${usd(amount)} ${what(first.method)} paid ${dayIso(first.paidDate)} came back` },
      select: { id: true },
    });
    tenantFeeChargeId = c.id;
    // That month was already rolled into back rent without it.
    if (l.arrearsCaughtUpThrough && period.getTime() <= periodStartOf(l.arrearsCaughtUpThrough).getTime()) {
      await db.lease.update({ where: { id: l.id }, data: { arrearsBalance: { increment: tenantFee } } });
      tenantFeeOnBalance = true;
    }
    await db.appSetting.upsert({ where: { key: `bounce-fee:${userId}` }, create: { key: `bounce-fee:${userId}`, value: String(tenantFee) }, update: { value: String(tenantFee) } }).catch(() => {});
  }

  const bounced = await db.bouncedRentPayment.create({
    data: {
      userId, leaseId: l.id, payments: snaps as unknown as Prisma.InputJsonValue, amount, paidDate: first.paidDate, periodDate: first.periodDate,
      method: first.method, bankAccountId: first.bankAccountId, returnedOn, reason: input.reason ?? null,
      bankFee, bankFeeExpenseId, tenantFee, tenantFeeChargeId, tenantFeeOnBalance, wasPending,
      source: input.source ?? 'OWNER', returnedDepositId: input.returnedDepositId ?? null,
    },
  });
  if (input.returnedDepositId) await db.returnedDeposit.update({ where: { id: input.returnedDepositId }, data: { status: 'MATCHED', bouncedId: bounced.id } }).catch(() => {});
  return bounced;
}

/** Not bounced after all (or the wrong payment): every payment goes back as it was logged, the fees come off. */
export async function undoRentBounced(userId: string, bouncedId: string) {
  const b = await db.bouncedRentPayment.findFirst({ where: { id: bouncedId, userId } });
  if (!b) return null;
  const snaps = (b.payments as unknown as Snapshot[]) ?? [];
  const restored: string[] = [];
  for (const s of [...snaps].reverse()) {
    const row = restoreRow(s.row);
    if (row.bankAccountId && !(await db.bankAccount.findFirst({ where: { id: row.bankAccountId as string, userId }, select: { id: true } }))) row.bankAccountId = null;
    if (await db.rentPayment.findUnique({ where: { id: row.id as string }, select: { id: true } })) continue;
    const p = await db.rentPayment.create({ data: row });
    restored.push(p.id);
    if (s.held > 0) {
      const lease = await db.lease.findUnique({ where: { id: p.leaseId }, select: { arrearsBalance: true } });
      const next = Math.max(0, r2(Number(lease?.arrearsBalance ?? 0) - s.held));
      await db.lease.update({ where: { id: p.leaseId }, data: { arrearsBalance: next } });
    }
    if (b.wasPending) await pendingForRentCheck(userId, { id: p.id, method: p.method, bankAccountId: p.bankAccountId, paidDate: p.paidDate, depositedAt: p.depositedAt, amount: Number(p.amount) }).catch(() => null);
  }
  if (b.bankFeeExpenseId) await db.expense.deleteMany({ where: { id: b.bankFeeExpenseId, userId } });
  if (b.tenantFeeChargeId) {
    const gone = await db.rentCharge.deleteMany({ where: { id: b.tenantFeeChargeId, leaseId: b.leaseId } });
    if (gone.count && b.tenantFeeOnBalance && b.tenantFee) {
      const lease = await db.lease.findUnique({ where: { id: b.leaseId }, select: { arrearsBalance: true } });
      await db.lease.update({ where: { id: b.leaseId }, data: { arrearsBalance: Math.max(0, r2(Number(lease?.arrearsBalance ?? 0) - Number(b.tenantFee))) } });
    }
  }
  // The bank's word it came back waits again, to be tied to the right payment or set aside — never matched on its own again.
  if (b.returnedDepositId) await db.returnedDeposit.updateMany({ where: { id: b.returnedDepositId, userId }, data: { status: 'WAITING', bouncedId: null } });
  await db.aIInsight.deleteMany({ where: { dedupeKey: `bounced:${b.id}` } }).catch(() => {});
  await db.bouncedRentPayment.delete({ where: { id: b.id } });
  return { restored };
}

export interface BouncedRow {
  id: string; leaseId: string; amount: number; paidDate: string; periodDate: string; method: string;
  bankAccountId: string | null; returnedOn: string; reason: ReturnReason | null;
  bankFee: number | null; tenantFee: number | null; source: string;
  /** The payments it was, as logged: month, amount, notes. */
  payments: { id: string; periodDate: string; amount: number; notes: string | null }[];
}
export function serializeBounced(b: Awaited<ReturnType<typeof db.bouncedRentPayment.findFirst>> & object): BouncedRow {
  const snaps = (b.payments as unknown as Snapshot[]) ?? [];
  return {
    id: b.id, leaseId: b.leaseId, amount: Number(b.amount), paidDate: dayIso(b.paidDate), periodDate: dayIso(b.periodDate), method: b.method,
    bankAccountId: b.bankAccountId, returnedOn: dayIso(b.returnedOn), reason: (b.reason as ReturnReason | null) ?? null,
    bankFee: b.bankFee != null ? Number(b.bankFee) : null, tenantFee: b.tenantFee != null ? Number(b.tenantFee) : null, source: b.source,
    payments: snaps.map(s => ({ id: String(s.row.id), periodDate: String(s.row.periodDate).slice(0, 10), amount: Number(s.row.amount), notes: (s.row.notes as string | null) ?? null })),
  };
}

/** Bounced payments of one lease (or every lease of the owner), newest first. */
export async function bouncedFor(userId: string, leaseId?: string | null) {
  const rows = await db.bouncedRentPayment.findMany({ where: { userId, ...(leaseId ? { leaseId } : {}) }, orderBy: { returnedOn: 'desc' }, take: 200 });
  const last = await db.appSetting.findUnique({ where: { key: `bounce-fee:${userId}` } }).catch(() => null);
  return { bounced: rows.map(serializeBounced), lastTenantFee: last ? Number(last.value) || null : null };
}

// ─── The bank's word that a deposit came back ──────────────────────────

export interface ReturnSeen {
  bankAccountId: string | null;
  amount: number;
  /** YYYY-MM-DD */
  on: string;
  checkNumber?: string | null;
  reason?: ReturnReason | null;
  fee?: number | null;
  source: 'EMAIL' | 'BANK';
  /** email:<message id> or plaid:<transaction id> */
  ref: string;
  detail?: string | null;
}

/** The rent checks a returned item could be: of the owner's checks into that account (or none recorded) in the 60 days before. */
export async function bounceCandidates(userId: string, ret: { amount: number; bankAccountId: string | null; on: string }): Promise<BounceCandidate[]> {
  const on = at(ret.on);
  const rows = await db.rentPayment.findMany({
    where: {
      lease: { unit: { property: { userId } } }, method: { in: [...CHECKLIKE] },
      paidDate: { gte: new Date(on.getTime() - 60 * DAY), lte: new Date(on.getTime() + DAY) },
      ...(ret.bankAccountId ? { OR: [{ bankAccountId: ret.bankAccountId }, { bankAccountId: null }] } : {}),
    },
    select: { id: true, leaseId: true, amount: true, paidDate: true, depositedAt: true, bankAccountId: true, method: true, notes: true },
  });
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const k = `${r.leaseId}|${dayIso(r.paidDate)}|${r.method}|${r.bankAccountId ?? ''}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const out: BounceCandidate[] = [];
  const cand = (rs: typeof rows): BounceCandidate => ({
    paymentIds: rs.map(r => r.id), leaseId: rs[0].leaseId, amount: r2(rs.reduce((s, r) => s + Number(r.amount), 0)),
    paidDate: dayIso(rs[0].depositedAt ?? rs[0].paidDate), bankAccountId: rs[0].bankAccountId, checkNumbers: rs.flatMap(r => checkNumbersIn(r.notes)),
  });
  for (const rs of groups.values()) {
    for (const r of rs) if (Math.abs(Number(r.amount) - ret.amount) < 0.005) out.push(cand([r]));
    if (rs.length > 1 && Math.abs(rs.reduce((s, r) => s + Number(r.amount), 0) - ret.amount) < 0.005) out.push(cand(rs));
  }
  return out;
}

/** The candidates as the page lists them: who, where, which month. */
export async function describeCandidates(cands: BounceCandidate[]) {
  const leases = await db.lease.findMany({
    where: { id: { in: [...new Set(cands.map(c => c.leaseId))] } },
    select: { id: true, unit: { select: { unitLabel: true, property: { select: { address: true, nickname: true } } } }, leaseTenants: { select: { tenant: { select: { fullName: true } } } } },
  });
  const byId = new Map(leases.map(l => [l.id, l]));
  const pays = await db.rentPayment.findMany({ where: { id: { in: cands.flatMap(c => c.paymentIds) } }, select: { id: true, periodDate: true } });
  const monthOf = new Map(pays.map(p => [p.id, dayIso(p.periodDate).slice(0, 7)]));
  return cands.map(c => {
    const l = byId.get(c.leaseId);
    return {
      ...c,
      tenant: l?.leaseTenants.map(t => t.tenant.fullName).join(' & ') || 'Tenant',
      place: l ? `${l.unit.property.nickname || l.unit.property.address}${l.unit.unitLabel ? ` ${l.unit.unitLabel}` : ''}` : '',
      months: [...new Set(c.paymentIds.map(id => monthOf.get(id)).filter((m): m is string => !!m))].sort(),
    };
  });
}

/** Tell the owner (and the people they share Sollux with): a bounced rent check matters now — the rent is owed again. */
async function tellOwner(userId: string, headline: string, lines: string[], path: string, propertyId: string | null, key: string) {
  if (propertyId) {
    const data = { insightType: 'REMINDER' as const, severity: 'ALERT' as const, title: headline.slice(0, 190), body: lines.join(' '), recommendation: 'Ask the tenant for the rent again, by a payment that cannot bounce.', isDismissed: false, isRead: false };
    const existing = await db.aIInsight.findFirst({ where: { dedupeKey: key }, select: { id: true } });
    if (existing) await db.aIInsight.update({ where: { id: existing.id }, data });
    else await db.aIInsight.create({ data: { ...data, propertyId, dedupeKey: key } }).catch(() => {});
  }
  const people = await db.user.findMany({ where: { OR: [{ id: userId }, { ownerUserId: userId }] }, select: { email: true, phone: true, isDemo: true } });
  if (people.some(p => p.isDemo)) return;
  const prefs = await db.notificationPreference.findMany({ where: { userId, eventType: 'BOUNCED_CHECK' } });
  const wants = (channel: 'EMAIL' | 'SMS') => prefs.find(p => p.channel === channel)?.isEnabled ?? true;
  for (const person of people) {
    if (person.email && wants('EMAIL') && emailConfigured()) await sendAlertEmail({ to: person.email, subject: `⚠ ${headline}`, headline, lines, path }).catch(e => console.warn('[Bounced] email failed:', e?.message ?? e));
    if (person.phone && wants('SMS') && smsConfigured()) await sendAlertSMS({ to: person.phone, body: `Sollux: ${headline}.`.slice(0, 300) }).catch(() => {});
  }
}

async function tellBounced(userId: string, bouncedId: string) {
  const b = await db.bouncedRentPayment.findFirst({ where: { id: bouncedId, userId } });
  if (!b) return;
  const l = await leaseFacts(b.leaseId);
  if (!l) return;
  const thing = what(b.method);
  const headline = `${tenantsOf(l)}'s ${usd(Number(b.amount))} ${thing} bounced`;
  const lines = [
    placeOf(l),
    `Paid ${dayIso(b.paidDate)}, returned ${dayIso(b.returnedOn)}${b.reason ? ` — ${RETURN_REASON_LABEL[b.reason as ReturnReason] ?? b.reason}` : ''}.`,
    'Sollux took it off their rent: what it paid is owed again. Undo it on their payment history if this is not their check.',
    b.bankFee ? `Your bank's ${usd(Number(b.bankFee))} fee is recorded as an expense.` : '',
  ].filter(Boolean);
  await tellOwner(userId, headline, lines, `/tenants/ledger/${b.leaseId}`, l.unit.property.id, `bounced:${b.id}`);
}

const twinWindow = 5 * DAY;

/**
 * The bank says a deposited check came back (its email or its line): kept once, tied to the rent check it surely is
 * and marked bounced, else waiting for the owner. Either way the owner is told. A bounce the owner already marked by
 * hand is that one. Returns the row, or null when it was seen already.
 */
export async function noteReturnedDeposit(userId: string, seen: ReturnSeen) {
  const amount = r2(seen.amount);
  if (!(amount > 0)) return null;
  if (await db.returnedDeposit.findFirst({ where: { userId, refs: { contains: seen.ref } }, select: { id: true } })) return null;
  const on = at(seen.on);
  // The same return seen the other way (the email, then the bank's line): one row.
  const twin = await db.returnedDeposit.findFirst({
    where: {
      userId, amount, returnedOn: { gte: new Date(on.getTime() - twinWindow), lte: new Date(on.getTime() + twinWindow) },
      NOT: { source: { contains: seen.source } },
      ...(seen.bankAccountId ? { OR: [{ bankAccountId: seen.bankAccountId }, { bankAccountId: null }] } : {}),
    },
  });
  if (twin) {
    const updated = await db.returnedDeposit.update({
      where: { id: twin.id },
      data: {
        refs: `${twin.refs},${seen.ref}`, source: 'EMAIL+BANK',
        bankAccountId: twin.bankAccountId ?? seen.bankAccountId, checkNumber: twin.checkNumber ?? seen.checkNumber ?? null,
        reason: twin.reason ?? seen.reason ?? null, bankFee: twin.bankFee ?? (seen.fee ? r2(seen.fee) : null),
      },
    });
    if (!twin.bankFee && seen.fee) await feeOntoBounce(userId, updated.bouncedId, seen.fee);
    return updated;
  }

  const row = await db.returnedDeposit.create({
    data: {
      userId, bankAccountId: seen.bankAccountId, amount, returnedOn: on, checkNumber: seen.checkNumber ?? null, reason: seen.reason ?? null,
      bankFee: seen.fee ? r2(seen.fee) : null, source: seen.source, refs: seen.ref, detail: seen.detail?.slice(0, 300) ?? null,
    },
  });
  // Marked bounced by hand already (before the bank said so): that is this one.
  const byHand = await db.bouncedRentPayment.findFirst({
    where: {
      userId, amount, returnedDepositId: null, returnedOn: { gte: new Date(on.getTime() - 7 * DAY), lte: new Date(on.getTime() + 7 * DAY) },
      ...(seen.bankAccountId ? { OR: [{ bankAccountId: seen.bankAccountId }, { bankAccountId: null }] } : {}),
    },
  });
  if (byHand) {
    await db.bouncedRentPayment.update({ where: { id: byHand.id }, data: { returnedDepositId: row.id } });
    if (!byHand.bankFee && seen.fee) await feeOntoBounce(userId, byHand.id, seen.fee);
    return db.returnedDeposit.update({ where: { id: row.id }, data: { status: 'MATCHED', bouncedId: byHand.id } });
  }

  const cands = await bounceCandidates(userId, { amount, bankAccountId: seen.bankAccountId, on: seen.on });
  const sure = sureBounce({ amount, bankAccountId: seen.bankAccountId, checkNumber: seen.checkNumber ?? null }, cands);
  if (sure) {
    const b = await markRentBounced(userId, sure.paymentIds, {
      returnedOn: seen.on, reason: seen.reason ?? null, bankFee: seen.fee ?? null, source: seen.source, returnedDepositId: row.id,
    });
    await tellBounced(userId, b.id).catch(err => console.warn('[Bounced] not told:', err instanceof Error ? err.message : err));
    return db.returnedDeposit.findUnique({ where: { id: row.id } });
  }
  // Not sure whose: the owner says.
  const acct = seen.bankAccountId ? await db.bankAccount.findFirst({ where: { id: seen.bankAccountId, userId }, select: { last4: true } }) : null;
  const named = await describeCandidates(cands);
  await tellOwner(userId, `A ${usd(amount)} check you deposited bounced`, [
    `Returned ${seen.on}${acct?.last4 ? ` on the account ending ${acct.last4}` : ''}${seen.reason ? ` — ${RETURN_REASON_LABEL[seen.reason]}` : ''}.`,
    named.length ? `It could be ${named.slice(0, 3).map(c => `${c.tenant}'s (${c.place}, paid ${c.paidDate})`).join(' or ')}: pick which on Incoming payments.` : 'No rent check of that amount is logged: if it was rent, find the payment on Incoming payments → Bounced checks.',
  ], '/finances?tab=income&view=incoming', null, `returned:${row.id}`).catch(() => {});
  return row;
}

/** The bank's fee for a returned item, learned after the bounce was recorded: an expense on it now. */
async function feeOntoBounce(userId: string, bouncedId: string | null, fee: number) {
  if (!bouncedId || !(fee > 0)) return;
  const b = await db.bouncedRentPayment.findFirst({ where: { id: bouncedId, userId } });
  if (!b || b.bankFeeExpenseId) return;
  const l = await leaseFacts(b.leaseId);
  if (!l) return;
  const expenseId = await bankFeeExpense(userId, l, fee, b.returnedOn, b.bankAccountId, Number(b.amount), b.method, b.reason);
  await db.bouncedRentPayment.update({ where: { id: b.id }, data: { bankFee: r2(fee), bankFeeExpenseId: expenseId } });
}

/** The bank's fee line for a returned item: put on the return it is for (same account, within 10 days). True when it was. */
export async function noteReturnedFee(userId: string, bankAccountId: string, fee: number, on: string, ref: string): Promise<boolean> {
  if (await db.returnedDeposit.findFirst({ where: { userId, refs: { contains: ref } }, select: { id: true } })) return true;
  const day = at(on);
  const ret = await db.returnedDeposit.findFirst({
    where: { userId, bankAccountId, bankFee: null, returnedOn: { gte: new Date(day.getTime() - 10 * DAY), lte: new Date(day.getTime() + 10 * DAY) } },
    orderBy: { returnedOn: 'desc' },
  });
  if (!ret) return false;
  await db.returnedDeposit.update({ where: { id: ret.id }, data: { bankFee: r2(fee), refs: `${ret.refs},${ref}` } });
  await feeOntoBounce(userId, ret.bouncedId, fee);
  return true;
}

/** Waiting returns with what each could be, and the ones tied lately (with Undo on the payment history). */
export async function returnedDeposits(userId: string) {
  const rows = await db.returnedDeposit.findMany({
    where: { userId, OR: [{ status: 'WAITING' }, { status: 'MATCHED', createdAt: { gte: new Date(Date.now() - 45 * DAY) } }] },
    orderBy: { returnedOn: 'desc' }, take: 50,
  });
  const accts = await db.bankAccount.findMany({ where: { userId, id: { in: rows.map(r => r.bankAccountId).filter((x): x is string => !!x) } }, select: { id: true, name: true, nickname: true, bank: true, last4: true } });
  const acctOf = new Map(accts.map(a => [a.id, a]));
  const out = [];
  for (const r of rows) {
    const a = r.bankAccountId ? acctOf.get(r.bankAccountId) : null;
    const base = {
      id: r.id, amount: Number(r.amount), returnedOn: dayIso(r.returnedOn), checkNumber: r.checkNumber, reason: r.reason as ReturnReason | null,
      bankFee: r.bankFee != null ? Number(r.bankFee) : null, source: r.source, detail: r.detail, status: r.status, bouncedId: r.bouncedId,
      account: a ? `${a.nickname || a.bank || a.name}${a.last4 ? ` ··${a.last4}` : ''}` : null,
    };
    if (r.status === 'WAITING') {
      const cands = await describeCandidates(await bounceCandidates(userId, { amount: Number(r.amount), bankAccountId: r.bankAccountId, on: dayIso(r.returnedOn) }));
      out.push({ ...base, candidates: cands, bounced: null });
    } else {
      const b = r.bouncedId ? await db.bouncedRentPayment.findFirst({ where: { id: r.bouncedId, userId } }) : null;
      const l = b ? await leaseFacts(b.leaseId) : null;
      out.push({ ...base, candidates: [], bounced: b && l ? { ...serializeBounced(b), tenant: tenantsOf(l), place: placeOf(l) } : null });
    }
  }
  return out;
}

/** The owner says which payment(s) a waiting return was. */
export async function matchReturnedDeposit(userId: string, id: string, paymentIds: string[], opts: { tenantFee?: number | null } = {}) {
  const r = await db.returnedDeposit.findFirst({ where: { id, userId, status: 'WAITING' } });
  if (!r) throw new BounceError('That returned check is not waiting any more.');
  const rows = await db.rentPayment.findMany({ where: { id: { in: paymentIds }, lease: { unit: { property: { userId } } } }, select: { amount: true } });
  const sum = r2(rows.reduce((s, p) => s + Number(p.amount), 0));
  if (Math.abs(sum - Number(r.amount)) > 0.005) throw new BounceError(`Those payments add up to ${usd(sum)}; the bank returned ${usd(Number(r.amount))}.`);
  return markRentBounced(userId, paymentIds, {
    returnedOn: dayIso(r.returnedOn), reason: (r.reason as ReturnReason | null) ?? null, bankFee: r.bankFee != null ? Number(r.bankFee) : null,
    tenantFee: opts.tenantFee ?? null, source: r.source as BounceInput['source'], returnedDepositId: r.id,
  });
}

export async function ignoreReturnedDeposit(userId: string, id: string) {
  const r = await db.returnedDeposit.updateMany({ where: { id, userId, status: 'WAITING' }, data: { status: 'IGNORED' } });
  await db.aIInsight.deleteMany({ where: { dedupeKey: `returned:${id}` } }).catch(() => {});
  return r.count > 0;
}

/** The bank's returned-item email: its account found by the last 4 it names, then kept and tied as any return is. */
export async function recordReturnedEmail(userId: string, e: import('../lib/returnedItem').ReturnedDepositEmail, ref: string): Promise<{ outcome: string; detail: string }> {
  const acct = e.last4
    ? await db.bankAccount.findFirst({ where: { userId, last4: e.last4, accountType: { not: 'CREDIT_CARD' } }, select: { id: true } })
    : null;
  const row = await noteReturnedDeposit(userId, {
    bankAccountId: acct?.id ?? null, amount: e.amount, on: e.on, checkNumber: e.checkNumber, reason: e.reason, fee: e.fee,
    source: 'EMAIL', ref: `email:${ref}`, detail: e.detail,
  });
  if (!row) return { outcome: 'skipped', detail: `Returned check of ${usd(e.amount)}: seen already` };
  return row.status === 'MATCHED'
    ? { outcome: 'applied', detail: `Returned check of ${usd(e.amount)}: marked bounced on the tenant's payment` }
    : { outcome: 'review', detail: `Returned check of ${usd(e.amount)}: waiting to be matched to a tenant's payment` };
}

/** A bank feed line: a deposited item returned (kept and tied) or the bank's fee for one (put on it). True when it was one. */
export async function noteReturnedLine(userId: string, bankAccountId: string, tx: { id: string; amount: number; date: string; name: string }, kind: 'RETURN' | 'FEE'): Promise<boolean> {
  const amount = Math.abs(tx.amount);
  if (kind === 'FEE') return noteReturnedFee(userId, bankAccountId, amount, tx.date, `plaid:${tx.id}`);
  const { returnReasonOf } = await import('../lib/returnedItem');
  const checkNumber = /(?:check|chk|ck|item)\s*#?\s*(\d{3,8})\b|#\s*(\d{3,8})\b/i.exec(tx.name)?.slice(1).find(Boolean) ?? null;
  await noteReturnedDeposit(userId, { bankAccountId, amount, on: tx.date, checkNumber, reason: returnReasonOf(tx.name), source: 'BANK', ref: `plaid:${tx.id}`, detail: tx.name });
  return true;
}
