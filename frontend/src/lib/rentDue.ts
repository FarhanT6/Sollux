/**
 * What a lease owes in rent for one month (mirrors backend lib/rentDue.ts).
 * A lease starting partway through a month owes only part of it: the
 * first-month rent set on the lease, else the rent for the days from the
 * start date to month end. Before its start month it owes nothing. With
 * `proratedNextMonth` the move-in month owes the full rent and the month
 * after it owes the part month.
 */
import type { Lease } from '../types';

type LeaseRent = Pick<Lease, 'rentAmount' | 'startDate'> & { firstMonthRent?: number | string | null; proratedNextMonth?: boolean | null };

const ym = (iso: string) => iso.slice(0, 7);

/** The part month's rent (the start month's, or the month after's with `proratedNextMonth`), or null when there is none. */
export function proratedFirstMonth(lease: LeaseRent): number | null {
  if (!lease.startDate) return null;
  if (lease.firstMonthRent != null && lease.firstMonthRent !== '') return Number(lease.firstMonthRent);
  return autoProrated(Number(lease.rentAmount), lease.startDate);
}

/** Rent for the days from the start date to the end of its month; null when it starts on the 1st. */
export function autoProrated(rent: number, startDate: string): number | null {
  const [y, m, d] = startDate.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d || d === 1) return null;
  const dim = new Date(y, m, 0).getDate();
  return Math.round(rent * (dim - d + 1) / dim * 100) / 100;
}

/** Rent owed for the month `monthKey` (YYYY-MM). */
export function monthRentDue(lease: LeaseRent, monthKey: string): number {
  const rent = Number(lease.rentAmount);
  if (!lease.startDate) return rent;
  const start = ym(lease.startDate);
  if (monthKey < start) return 0;
  if (lease.proratedNextMonth) return monthKey === nextMonthKey(start) ? proratedFirstMonth(lease) ?? rent : rent;
  if (monthKey === start) return proratedFirstMonth(lease) ?? rent;
  return rent;
}

const nextMonthKey = (m: string) => { const [y, mo] = m.split('-').map(Number); return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };

/** The month (YYYY-MM) that owes the part month's rent, or null when the lease has none. */
export function partMonthOf(lease: LeaseRent): string | null {
  if (!lease.startDate || proratedFirstMonth(lease) == null) return null;
  const start = ym(lease.startDate);
  return lease.proratedNextMonth ? nextMonthKey(start) : start;
}
