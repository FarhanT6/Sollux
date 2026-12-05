/**
 * What the tenant owed right after each payment: the past due the owner saw at that moment, for the
 * payment history (GET /api/leases/:id/past-due-history).
 *
 * Owed at any moment = every month's rent that had come due by then (on the lease's due day; a late fee
 * the day after the grace days) less every payment received by then. Sollux knows that figure today —
 * the back-rent balance plus the months not yet rolled into it that have come due, less what was paid
 * toward them — so it walks back from today: before a payment the tenant owed that payment more, and
 * before a due day that month's rent less. Each payment's row gets the figure right after it.
 *
 * Record-only payments (catch-up's, `applyTo` HISTORY) take no part in today's balance but were paid at
 * the time, so the walk counts them; pending payments are not money received and get no figure.
 */
import { monthRentDue, type LeaseRent } from './rentDue';
import { dueDateOf, addDaysIso } from './rentDueState';

export interface LedgerLease extends LeaseRent {
  rentDueDay: number | null;
  lateFeeGraceDays: number | null;
  arrearsBalance: unknown;
  arrearsCaughtUpThrough: Date | null;
}
export interface LedgerPayment { id: string; amount: number; appliedToArrears: number; periodDate: Date; paidDate: Date; status: string; applyTo?: string | null; createdAt?: Date }
export interface LedgerChange { effectiveDate: Date; previousAmount: number | null; newAmount: number }

const r2 = (n: number) => Math.round(n * 100) / 100;
const ym = (d: Date) => d.toISOString().slice(0, 7);
const day = (d: Date) => d.toISOString().slice(0, 10);
const nextMonth = (m: string) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };

/** The rent a month asked: the rent in effect on its due day (rent changes), prorated in the start month. */
export function rentForMonth(lease: LeaseRent, changes: LedgerChange[], month: string, dueOn: string): number {
  const period = new Date(`${month}-01T00:00:00.000Z`);
  const base = monthRentDue(lease, period);
  if (!changes.length || base === 0 || Math.abs(base - Number(lease.rentAmount)) > 0.005) return base;
  const sorted = [...changes].sort((a, b) => a.effectiveDate.getTime() - b.effectiveDate.getTime());
  const before = sorted.filter(c => day(c.effectiveDate) <= dueOn).pop();
  if (before) return Number(before.newAmount);
  const first = sorted[0];
  return first.previousAmount != null ? Number(first.previousAmount) : base;
}

export function pastDueAfterPayments(input: {
  lease: LedgerLease; payments: LedgerPayment[]; charges: { amount: number; periodDate: Date }[];
  changes: LedgerChange[]; today: string;
}): { now: number; byPayment: Map<string, number | null> } {
  const { lease, today } = input;
  const nowMonth = today.slice(0, 7);
  const lastMonth = (() => { const [y, m] = nowMonth.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; })();
  const caught = lease.arrearsCaughtUpThrough ? ym(lease.arrearsCaughtUpThrough) : lastMonth;
  const counted = input.payments.filter(p => p.status === 'RECEIVED');
  const chargeOf = (m: string) => input.charges.filter(c => ym(c.periodDate) === m).reduce((s, c) => s + c.amount, 0);

  // Today: the balance, plus each month after the last one rolled into it that has come due, less what
  // was paid toward those months (the part of a payment that went to the balance already came off it).
  let now = Number(lease.arrearsBalance ?? 0);
  for (let m = nextMonth(caught), i = 0; m <= nowMonth && i < 36; m = nextMonth(m), i++) {
    const dueOn = dueDateOf(m, lease.rentDueDay);
    if (dueOn <= today) now += monthRentDue(lease, new Date(`${m}-01T00:00:00.000Z`));
    if (addDaysIso(dueOn, (lease.lateFeeGraceDays ?? 0) + 1) <= today) now += chargeOf(m);
  }
  for (const p of counted) if (p.applyTo !== 'HISTORY' && ym(p.periodDate) > caught) now -= p.amount - p.appliedToArrears;
  now = r2(now);

  // What came due and when: each month's rent on its due day, a late fee after the grace days.
  const events: { on: string; amount: number }[] = [];
  const firstPaid = counted.reduce<string | null>((min, p) => (!min || day(p.paidDate) < min ? day(p.paidDate) : min), null);
  const start = lease.startDate ? ym(lease.startDate) : firstPaid ? firstPaid.slice(0, 7) : nowMonth;
  for (let m = start, i = 0; m <= nowMonth && i < 240; m = nextMonth(m), i++) {
    const dueOn = dueDateOf(m, lease.rentDueDay);
    if (dueOn > today) continue;
    events.push({ on: dueOn, amount: rentForMonth(lease, input.changes, m, dueOn) });
    const fee = chargeOf(m);
    const feeOn = addDaysIso(dueOn, (lease.lateFeeGraceDays ?? 0) + 1);
    if (fee > 0 && feeOn <= today) events.push({ on: feeOn, amount: fee });
  }
  // Rent that came due after `from` and by `to` (a payment on a due day is made after that day's rent is due).
  const dueBetween = (from: string, to: string) => events.filter(e => e.on > from && e.on <= to).reduce((s, e) => s + e.amount, 0);

  const order = [...counted].sort((a, b) =>
    day(a.paidDate).localeCompare(day(b.paidDate)) || (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  const byPayment = new Map<string, number | null>();
  for (const p of input.payments) if (p.status !== 'RECEIVED') byPayment.set(p.id, null);
  let after = now;
  let laterDay = today;
  let laterAmount = 0;
  for (let i = order.length - 1; i >= 0; i--) {
    const p = order[i];
    after = r2(after + laterAmount - dueBetween(day(p.paidDate), laterDay));
    byPayment.set(p.id, after);
    laterDay = day(p.paidDate);
    laterAmount = p.amount;
  }
  return { now, byPayment };
}
