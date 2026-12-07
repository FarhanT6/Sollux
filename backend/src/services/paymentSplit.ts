/**
 * One payment from a tenant split across what it pays: the month's rent, a late fee, the security deposit and
 * utilities — a move-in transfer that is rent and deposit at once, rent with the utilities paid back, rent with the
 * late fee. The owner says how much goes to each (it need not be what is owed: $1,000 of a $1,600 move-in can be
 * $400 rent and $600 deposit); the parts must add up to the payment. The same split from Incoming payments (a
 * transfer, POST /api/transactions/:id/apply `as: 'split'`) and Log payment (POST /api/rent-payments/split).
 *
 *  - rent: a rent payment for the month (anything over what the month owes goes to back rent, as any rent payment)
 *  - backRent: a rent payment that pays down back rent first (applyTo ARREARS)
 *  - nextMonth: a rent payment for the month after
 *  - lateFee: a rent payment for the month marked as its late fee; with no late fee charged for that month yet, the
 *    fee is charged at the amount paid (put on back rent too when the month is already rolled into it)
 *  - others: something else the tenant paid for (a pet fee, parking, damage, keys, "Other: …" —
 *    lib/rentChargeKinds.ts): charged to the month at what was paid and paid by a rent payment, so it is income and
 *    back rent is left as it was
 *  - deposit: a security deposit payment on the lease
 *  - utilities: a utility payment on the invoice picked, else the open one it pays, else the lease's utility payments
 *
 * splitFacts gives what is owed for each, to fill the parts in before the owner changes them.
 */
import { db } from '../config/db';
import { recordRentPayment, chargesFor, creditedTo } from './rentPaymentService';
import { monthRentDue } from '../lib/rentDue';
import { leaseUtilityInvoices, utilityInvoiceFor, type AppliedRefs } from './incomingRent';
import { recordReimbursementPayment, ReimbursementError } from './reimbursement';
import type { RentPaymentMethod } from '@prisma/client';
import { z } from 'zod';
import { CHARGE_KIND_KEYS, chargeLabel, type ChargeKind } from '../lib/rentChargeKinds';

const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthName = (m: string) => new Date(`${m}-01T00:00:00.000Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const periodOf = (m: string) => new Date(`${m}-01T00:00:00.000Z`);
const nextMonthOf = (m: string) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };

export interface SplitParts {
  rent?: { amount: number; month: string } | null;
  backRent?: { amount: number; month: string } | null;
  nextMonth?: { amount: number; month: string } | null;
  lateFee?: { amount: number; month: string } | null;
  others?: { kind: ChargeKind; amount: number; note?: string | null; month: string }[] | null;
  deposit?: { amount: number } | null;
  utilities?: { amount: number; invoiceId?: string | null } | null;
}

export interface SplitFacts {
  month: string;
  /** The month's rent, and what of it is still owed. */
  rent: number; rentOwed: number;
  /** Late fees charged for the month still owed, and the lease's late fee when none is charged yet. */
  feeOwed: number; leaseFee: number | null;
  /** The deposit the lease asks, and what of it is not paid yet. */
  deposit: number | null; depositOwed: number;
  invoices: { id: string; label: string; outstanding: number; status: string }[];
  arrears: number;
}

export class SplitError extends Error { status = 400; }

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
/** The parts as the API takes them (POST /api/transactions/:id/apply `as: 'split'`, POST /api/rent-payments/split). */
export const SplitPartsSchema = z.object({
  rent: z.object({ amount: z.number().min(0), month }).nullable().optional(),
  backRent: z.object({ amount: z.number().min(0), month }).nullable().optional(),
  nextMonth: z.object({ amount: z.number().min(0), month }).nullable().optional(),
  lateFee: z.object({ amount: z.number().min(0), month }).nullable().optional(),
  others: z.array(z.object({ kind: z.enum(CHARGE_KIND_KEYS), amount: z.number().min(0), note: z.string().max(200).nullable().optional(), month })).max(10).nullable().optional(),
  deposit: z.object({ amount: z.number().min(0) }).nullable().optional(),
  utilities: z.object({ amount: z.number().min(0), invoiceId: z.string().nullable().optional() }).nullable().optional(),
});

/** What the lease owes for each part, for `month` (YYYY-MM). */
export async function splitFacts(leaseId: string, month: string): Promise<SplitFacts> {
  const lease = await db.lease.findUnique({
    where: { id: leaseId },
    select: { rentAmount: true, startDate: true, firstMonthRent: true, proratedNextMonth: true, arrearsBalance: true, securityDeposit: true, lateFeeAmount: true, lateFeePercent: true, deposits: { select: { amount: true } } },
  });
  if (!lease) throw new SplitError('Lease not found');
  const period = periodOf(month);
  const rent = monthRentDue(lease, period);
  const charges = await chargesFor(leaseId, period);
  const credited = await creditedTo(leaseId, period);
  // Money toward the month pays its rent first, then its fees.
  const rentOwed = Math.max(0, r2(rent - credited));
  const feeOwed = Math.max(0, r2(rent + charges - credited) - rentOwed);
  const leaseFee = lease.lateFeeAmount != null ? Number(lease.lateFeeAmount)
    : lease.lateFeePercent != null ? r2(Number(lease.rentAmount) * Number(lease.lateFeePercent) / 100) : null;
  const deposit = lease.securityDeposit != null ? Number(lease.securityDeposit) : null;
  const depositPaid = lease.deposits.reduce((s, d) => s + Number(d.amount), 0);
  const invoices = (await leaseUtilityInvoices(leaseId)).map(i => ({ id: i.id, label: i.label, outstanding: i.outstanding, status: i.status }));
  return {
    month, rent, rentOwed, feeOwed, leaseFee,
    deposit, depositOwed: deposit != null ? Math.max(0, r2(deposit - depositPaid)) : 0,
    invoices, arrears: Math.max(0, Number(lease.arrearsBalance)),
  };
}

/**
 * Record a payment split into parts. Throws SplitError when the parts do not add up to `amount`. Returns what it
 * recorded (for an incoming transfer's Undo) and a one-line note.
 */
export async function logSplitPayment(input: {
  leaseId: string; userId: string; amount: number; date: Date; method: RentPaymentMethod | string;
  bankAccountId?: string | null; notes?: string | null; parts: SplitParts;
}): Promise<{ refs: AppliedRefs; note: string; firstRentPaymentId: string | null }> {
  const p = input.parts;
  const rent = r2(p.rent?.amount ?? 0), fee = r2(p.lateFee?.amount ?? 0), dep = r2(p.deposit?.amount ?? 0), util = r2(p.utilities?.amount ?? 0);
  const back = r2(p.backRent?.amount ?? 0), next = r2(p.nextMonth?.amount ?? 0);
  const others = (p.others ?? []).filter(o => o.amount > 0).map(o => ({ ...o, amount: r2(o.amount) }));
  if ([rent, fee, dep, util, back, next, ...others.map(o => o.amount)].some(n => n < 0)) throw new SplitError('A part cannot be below zero.');
  const otherSum = r2(others.reduce((t, o) => t + o.amount, 0));
  const sum = r2(rent + fee + dep + util + back + next + otherSum);
  if (!(sum > 0)) throw new SplitError('Put the payment toward at least one part.');
  if (Math.abs(sum - input.amount) > 0.01) throw new SplitError(`The parts add up to ${usd(sum)}, not the ${usd(input.amount)} paid.`);
  for (const part of [p.rent, p.lateFee, p.backRent, p.nextMonth, ...others]) if (part && part.amount > 0 && !/^\d{4}-(0[1-9]|1[0-2])$/.test(part.month)) throw new SplitError('Pick the month the payment is for.');

  const lease = await db.lease.findFirst({ where: { id: input.leaseId, unit: { property: { userId: input.userId } } }, select: { id: true, arrearsCaughtUpThrough: true } });
  if (!lease) throw new SplitError('Lease not found');
  const refs: AppliedRefs = { rent: [], utilities: [], deposits: [], charges: [] };
  const words: string[] = [];
  const parts = (except: string) => [
    rent > 0 && except !== 'rent' && `${usd(rent)} rent`, back > 0 && except !== 'back' && `${usd(back)} back rent`,
    next > 0 && except !== 'next' && `${usd(next)} next month's rent`, fee > 0 && except !== 'fee' && `${usd(fee)} late fee`,
    ...others.map((o, i) => except !== `other${i}` && `${usd(o.amount)} ${chargeLabel(o.kind, o.note).toLowerCase()}`),
    dep > 0 && except !== 'deposit' && `${usd(dep)} deposit`, util > 0 && except !== 'utilities' && `${usd(util)} utilities`,
  ].filter(Boolean).join(', ');
  const noteFor = (what: string) => [input.notes, parts(what) && `with ${parts(what)}`].filter(Boolean).join(' · ') || null;
  const method = input.method as RentPaymentMethod;
  const bank = input.bankAccountId ?? undefined;
  // The invoice the utility part goes on, checked before anything is recorded.
  let invoiceId = util > 0 ? p.utilities?.invoiceId ?? null : null;
  if (invoiceId && !(await leaseUtilityInvoices(lease.id)).some(i => i.id === invoiceId)) throw new SplitError('That utility invoice is not on this lease.');

  // All or nothing: a part that fails takes back the parts recorded before it.
  try {
    if (rent > 0) {
      const r = await recordRentPayment({ leaseId: lease.id, periodDate: periodOf(p.rent!.month), amount: rent, paidDate: input.date, method, bankAccountId: bank, notes: noteFor('rent'), applyTo: 'CURRENT' });
      refs.rent.push(r.id);
      words.push(`${usd(rent)} rent for ${monthName(p.rent!.month)}`);
    }
    if (back > 0) {
      const r = await recordRentPayment({ leaseId: lease.id, periodDate: periodOf(p.backRent!.month), amount: back, paidDate: input.date, method, bankAccountId: bank, notes: ['back rent', noteFor('back')].filter(Boolean).join(' · '), applyTo: 'ARREARS' });
      refs.rent.push(r.id);
      words.push(`${usd(back)} back rent`);
    }
    if (next > 0) {
      const m = nextMonthOf(p.nextMonth!.month);
      const r = await recordRentPayment({ leaseId: lease.id, periodDate: periodOf(m), amount: next, paidDate: input.date, method, bankAccountId: bank, notes: noteFor('next'), applyTo: 'CURRENT' });
      refs.rent.push(r.id);
      words.push(`${usd(next)} rent for ${monthName(m)}`);
    }
    if (fee > 0) {
      const period = periodOf(p.lateFee!.month);
      // No late fee charged for the month yet: charge it at what was paid, so the payment pays a fee, not more rent.
      const charged = await db.rentCharge.findFirst({ where: { leaseId: lease.id, periodDate: period, kind: 'LATE_FEE' } });
      if (!charged) {
        const c = await db.rentCharge.create({ data: { leaseId: lease.id, periodDate: period, kind: 'LATE_FEE', amount: fee } });
        refs.charges!.push(c.id);
        // A month already rolled into back rent was rolled without this fee.
        if (lease.arrearsCaughtUpThrough && period.getTime() <= lease.arrearsCaughtUpThrough.getTime()) {
          await db.lease.update({ where: { id: lease.id }, data: { arrearsBalance: { increment: fee } } });
        }
      }
      const r = await recordRentPayment({ leaseId: lease.id, periodDate: period, amount: fee, paidDate: input.date, method, bankAccountId: bank, notes: ['late fee', noteFor('fee')].filter(Boolean).join(' · '), applyTo: 'CURRENT' });
      refs.rent.push(r.id);
      words.push(`${usd(fee)} late fee for ${monthName(p.lateFee!.month)}`);
    }
    // Something else the tenant paid for: charged to the month at what was paid, and paid — income, back rent as it was.
    for (const [i, o] of others.entries()) {
      const period = periodOf(o.month);
      const c = await db.rentCharge.create({ data: { leaseId: lease.id, periodDate: period, kind: o.kind, amount: o.amount, note: o.note?.trim() || null, chargedOn: input.date } });
      refs.charges!.push(c.id);
      if (lease.arrearsCaughtUpThrough && period.getTime() <= lease.arrearsCaughtUpThrough.getTime()) {
        await db.lease.update({ where: { id: lease.id }, data: { arrearsBalance: { increment: o.amount } } });
      }
      const label = chargeLabel(o.kind, o.note);
      const r = await recordRentPayment({ leaseId: lease.id, periodDate: period, amount: o.amount, paidDate: input.date, method, bankAccountId: bank, notes: [label, noteFor(`other${i}`)].filter(Boolean).join(' · '), applyTo: 'CURRENT' });
      refs.rent.push(r.id);
      words.push(`${usd(o.amount)} ${label.toLowerCase()}`);
    }
    if (dep > 0) {
      const d = await db.leaseDeposit.create({ data: { leaseId: lease.id, amount: dep, paidDate: input.date, method, bankAccountId: input.bankAccountId ?? null, notes: ['security deposit', noteFor('deposit')].filter(Boolean).join(' · ') } });
      refs.deposits.push(d.id);
      words.push(`${usd(dep)} security deposit`);
    }
    if (util > 0) {
      if (!invoiceId) invoiceId = (await utilityInvoiceFor(lease.id, input.userId, util))?.invoiceId ?? null;
      const paidDate = input.date.toISOString().slice(0, 10);
      const u = invoiceId
        ? await (await import('./reimbursement')).payInvoice(invoiceId, input.userId, { amount: util, paidAt: paidDate, method: String(method), bankAccountId: input.bankAccountId ?? null, notes: noteFor('utilities') })
        : await recordReimbursementPayment(lease.id, input.userId, { amount: util, paidDate, method: String(method), bankAccountId: input.bankAccountId ?? null, notes: noteFor('utilities'), allocations: [], invoiceId: null });
      refs.utilities.push(u.id);
      words.push(`${usd(util)} utilities`);
    }
  } catch (err) {
    await takeBack(input.userId, refs).catch(() => {});
    if (err instanceof SplitError) throw err;
    if (err instanceof ReimbursementError) throw new SplitError(`Utilities: ${err.message}`);
    throw err;
  }
  return { refs, note: `${words.join(' · ')}.`, firstRentPaymentId: refs.rent[0] ?? null };
}

/** Remove what a split recorded (a part failed after others were saved). */
async function takeBack(userId: string, refs: AppliedRefs) {
  const { deleteRentPayment } = await import('./rentPaymentService');
  const { deleteReimbursementPayment } = await import('./reimbursement');
  const { waiveCharge } = await import('./rentCharges');
  for (const id of refs.rent) await deleteRentPayment(userId, id);
  for (const id of refs.utilities) await deleteReimbursementPayment(id, userId).catch(() => {});
  if (refs.deposits.length) await db.leaseDeposit.deleteMany({ where: { id: { in: refs.deposits } } });
  for (const id of refs.charges ?? []) await waiveCharge(id);
}
