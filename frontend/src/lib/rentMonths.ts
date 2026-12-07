/**
 * What each month of a lease's rent still owes, for the Log payment form's month list (components/payments/MonthPicker):
 * pure, so it can be checked on its own.
 */
import type { Lease } from '../types';
import { monthRentDue } from './rentDue';

/** The rent in effect in a month: the last change on or before it, else the rent before the first change, else today's (backend lib/rentCatchUp.ts rentInMonth). */
function rentInMonth(lease: Lease, month: string): number {
  const changes = [...(lease.rentChanges ?? [])].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate));
  const before = changes.filter(c => c.effectiveDate.slice(0, 7) <= month);
  if (before.length) return Number(before[before.length - 1].newAmount);
  if (changes.length && changes[0].previousAmount != null) return Number(changes[0].previousAmount);
  return Number(lease.rentAmount);
}

/**
 * Each month's rent, and what is still owed on it: less what is logged toward it (back rent paid with it left out).
 * The months before this one owe no more between them than the lease's back rent — the figure the owner sees at the
 * top of the form: it is put on the newest of them first (the oldest in part), as the 3-day notice does. Counted from
 * payments alone, a month whose rent was paid before Sollux had it, or logged to another month, read as owed in full
 * ("$1,100.00 of $1,500.00 left" on a month with $300 of back rent).
 */
export function owedByMonth(lease: Pick<Lease, 'rentAmount' | 'rentPayments' | 'rentChanges' | 'startDate' | 'endDate' | 'firstMonthRent' | 'proratedNextMonth' | 'rentDueDay'> & { arrearsBalance?: number | string | null }, months: string[], thisMonth: string): Map<string, { rent: number; owed: number }> {
  const logged = new Map<string, number>();
  for (const p of lease.rentPayments ?? []) {
    const m = p.periodDate.slice(0, 7);
    logged.set(m, (logged.get(m) ?? 0) + Number(p.amount) - Number(p.appliedToArrears || 0));
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const out = new Map(months.map(m => {
    const rent = monthRentDue({ ...lease, rentAmount: rentInMonth(lease as Lease, m) } as Lease, m);
    return [m, { rent, owed: Math.max(0, r2(rent - (logged.get(m) ?? 0))) }] as const;
  }));
  let backRent = Math.max(0, Number(lease.arrearsBalance ?? 0));
  for (const m of [...months].filter(x => x < thisMonth).sort().reverse()) {
    const f = out.get(m)!;
    const owed = r2(Math.min(f.owed, backRent));
    backRent = r2(backRent - owed);
    out.set(m, { rent: f.rent, owed });
  }
  return out;
}

