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


export interface BackRentMonth {
  month: string;
  /** What of the back rent is this month's (owedByMonth: the newest months first). */
  owed: number;
  rent: number;
  /** What is logged with this month on it, and how much of that went to back rent instead. */
  logged: number;
  toBackRent: number;
}

/**
 * Which months a lease's back rent is for, and why each is short — so "paid" beside a back-rent figure is not a riddle:
 * nothing logged for the month, only part of it, or its payment put toward back rent (an older month) instead.
 * The months before this one, newest first as owedByMonth puts the back rent on them; at most two years back.
 */
export function backRentMonths(
  lease: Parameters<typeof owedByMonth>[0],
  thisMonth: string,
): BackRentMonth[] {
  const [y, m] = thisMonth.split('-').map(Number);
  const months: string[] = [];
  for (let k = 1; k <= 24; k++) { const t = y * 12 + (m - 1) - k; months.push(`${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`); }
  const owed = owedByMonth(lease, months, thisMonth);
  const logged = new Map<string, { all: number; toBack: number }>();
  for (const p of lease.rentPayments ?? []) {
    if ((p as { status?: string }).status && (p as { status?: string }).status !== 'RECEIVED') continue;
    if ((p as { applyTo?: string | null }).applyTo === 'HISTORY') continue;
    const k = p.periodDate.slice(0, 7);
    const x = logged.get(k) ?? { all: 0, toBack: 0 };
    x.all += Number(p.amount); x.toBack += Number(p.appliedToArrears || 0);
    logged.set(k, x);
  }
  return months
    .map(month => ({ month, ...owed.get(month)!, logged: Math.round((logged.get(month)?.all ?? 0) * 100) / 100, toBackRent: Math.round((logged.get(month)?.toBack ?? 0) * 100) / 100 }))
    .filter(x => x.owed > 0.005);
}
