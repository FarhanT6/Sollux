/**
 * How a price moved, from its history: the figure a price-change chart leads with (services/priceChanges.ts,
 * Money → Price changes). Pure: points in, change out.
 *
 * Each kind has its own fair comparison:
 *  - a bill swings with the seasons, so its average over the last 12 months is set against the 12 before;
 *  - rent is a step, so what it is now is set against what it was a year ago (or when the lease began);
 *  - insurance and property tax are yearly, so the latest year is set against the one before.
 */

/** One point of a series: a month (YYYY-MM) or a year (YYYY, or a tax year such as 2026-27), and its value. */
export interface PricePoint { at: string; value: number }

export interface PriceChange {
  /** Percent, one decimal; null when the earlier figure is zero. */
  pct: number | null;
  from: number;
  to: number;
  /** What was compared, in words ("average bill, last 12 months vs the 12 before"). */
  basis: string;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const pctOf = (to: number, from: number) => (from > 0 ? Math.round(((to - from) / from) * 1000) / 10 : null);
const monthsBetween = (a: string, b: string) => {
  const [ay, am] = a.split('-').map(Number), [by, bm] = b.split('-').map(Number);
  return (by - ay) * 12 + (bm - am);
};

/** A bill: the average of the last 12 months' bills against the 12 before, each with at least two bills. */
export function billChange(points: PricePoint[], thisMonth: string): PriceChange | null {
  const ago = (p: PricePoint) => monthsBetween(p.at, thisMonth);
  const recent = points.filter(p => ago(p) >= 0 && ago(p) < 12);
  const before = points.filter(p => ago(p) >= 12 && ago(p) < 24);
  if (recent.length < 2 || before.length < 2) return null;
  const avg = (ps: PricePoint[]) => r2(ps.reduce((t, p) => t + p.value, 0) / ps.length);
  const to = avg(recent), from = avg(before);
  return { pct: pctOf(to, from), from, to, basis: 'average bill, last 12 months vs the 12 before' };
}

/** Rent: now against a year ago, else against the first month on the chart. */
export function stepChange(points: PricePoint[], thisMonth: string): PriceChange | null {
  if (points.length < 2) return null;
  const sorted = [...points].sort((a, b) => a.at.localeCompare(b.at));
  const now = sorted[sorted.length - 1];
  const yearAgo = sorted.filter(p => monthsBetween(p.at, thisMonth) >= 12).pop();
  const then = yearAgo ?? sorted[0];
  return { pct: pctOf(now.value, then.value), from: then.value, to: now.value, basis: yearAgo ? 'now vs a year ago' : `now vs ${then.at}` };
}

/** Yearly (insurance, property tax): the latest year against the one before it. */
export function yearChange(points: PricePoint[]): PriceChange | null {
  if (points.length < 2) return null;
  const sorted = [...points].sort((a, b) => a.at.localeCompare(b.at));
  const last = sorted[sorted.length - 1], prev = sorted[sorted.length - 2];
  return { pct: pctOf(last.value, prev.value), from: prev.value, to: last.value, basis: `${last.at} vs ${prev.at}` };
}

/** The months from `from` to `to` (YYYY-MM), both included. */
export function monthsFrom(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
