import type { WalletEntryT, WalletT } from '../api/client';
import { fmtDate, todayISO } from './date';

/**
 * Cash, checks & apps looked at three ways (pages/WalletsPage.tsx): running — from the wallet's start
 * with no month or year break; a month; a year. Each period starts with the balance the period before
 * ended on, so nothing resets on the 1st — a month is a window on one running balance. A wallet counts
 * from its start date (backend services/wallets.ts): what is dated before it is history, listed but
 * not in any balance, and a period that ends before the start has no balance, only what was listed.
 */
export type WalletPeriod = { kind: 'running' } | { kind: 'month'; ym: string } | { kind: 'year'; y: string };

export interface PeriodView {
  label: string;
  from: string;
  to: string;
  /** The balance as the period began (at the count's start, when the period began before it); null before the count. */
  opening: number | null;
  /** The balance as it ended (today, for one still under way); null when it ended before the count. */
  closing: number | null;
  /** Money in and out that counted in it. Before the count: what was listed. */
  moneyIn: number;
  moneyOut: number;
  /** The period's entries, newest first, each with the balance after it (null for history). */
  entries: (WalletEntryT & { balanceAfter: number | null })[];
  /** Part or all of it is before the wallet's start. */
  beforeCount: 'none' | 'part' | 'all';
}

const r2 = (n: number) => Math.round(n * 100) / 100 || 0; // never -0 ("−-$0.00")
const lastDay = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/** The dates a period covers, and its name. */
export function periodRange(p: WalletPeriod, startedAt: string, today = todayISO()): { from: string; to: string; label: string } {
  if (p.kind === 'month') return { from: `${p.ym}-01`, to: lastDay(p.ym), label: fmtDate(`${p.ym}-01`, 'MMMM yyyy') };
  if (p.kind === 'year') return { from: `${p.y}-01-01`, to: `${p.y}-12-31`, label: p.y };
  return { from: startedAt, to: today > startedAt ? today : startedAt, label: `Since ${fmtDate(startedAt, 'MMM d, yyyy')}` };
}

/** A wallet over a period: where it began and ended, what came in and went out, each entry's balance after it. */
export function walletPeriod(w: WalletT, p: WalletPeriod, today = todayISO()): PeriodView {
  const { from, to, label } = periodRange(p, w.startedAt, today);
  // Oldest first, to run the balance forward; the server lists newest first, so the same day keeps its order reversed.
  const counted = [...w.entries].filter(e => e.counted).reverse();
  const before = (d: string) => r2(w.openingBalance + counted.filter(e => e.date < d).reduce((t, e) => t + e.amount, 0));
  const upTo = (d: string) => r2(w.openingBalance + counted.filter(e => e.date <= d).reduce((t, e) => t + e.amount, 0));
  const running = new Map<string, number>();
  let bal = w.openingBalance;
  for (const e of counted) { bal = r2(bal + e.amount); running.set(e.id, bal); }

  const inRange = (e: WalletEntryT) => p.kind === 'running' ? true : e.date >= from && e.date <= to;
  const entries = w.entries.filter(inRange).map(e => ({ ...e, balanceAfter: e.counted ? running.get(e.id) ?? null : null }));
  const beforeCount: PeriodView['beforeCount'] = p.kind === 'running' ? (w.entries.some(e => !e.counted) ? 'part' : 'none') : to < w.startedAt ? 'all' : from < w.startedAt ? 'part' : 'none';
  // What counted, or — for a period wholly before the count — what was listed.
  const sumOf = beforeCount === 'all' ? entries : entries.filter(e => e.counted);
  // Everything dated in the period counts, a day later this month too — as the balance on the card does.
  const end = p.kind === 'running' ? (w.entries[0] && w.entries[0].date > to ? w.entries[0].date : to) : to;
  return {
    label, from, to,
    opening: beforeCount === 'all' ? null : from <= w.startedAt ? w.openingBalance : before(from),
    closing: beforeCount === 'all' ? null : upTo(end),
    moneyIn: r2(sumOf.filter(e => e.amount > 0).reduce((t, e) => t + e.amount, 0)),
    moneyOut: r2(-sumOf.filter(e => e.amount < 0).reduce((t, e) => t + e.amount, 0)),
    entries,
    beforeCount,
  };
}

/** The months and years there is something to show for, newest first, through this month. */
export function periodChoices(wallets: WalletT[], today = todayISO()): { months: string[]; years: string[] } {
  const dates = wallets.flatMap(w => [w.startedAt, ...w.entries.map(e => e.date)]).filter(d => d <= today);
  const first = (dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : today).slice(0, 7);
  const months: string[] = [];
  let [y, m] = today.slice(0, 7).split('-').map(Number);
  while (`${y}-${String(m).padStart(2, '0')}` >= first && months.length < 60) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m -= 1; if (m === 0) { m = 12; y -= 1; }
  }
  const years = [...new Set(months.map(x => x.slice(0, 4)))];
  return { months, years };
}

/**
 * Each wallet's balance on a day, by what Sollux has recorded — for starting fresh from that day.
 * Counted from the wallet's present start when the day is after it; null before it (nothing to count from).
 */
export function recordedBalanceOn(w: WalletT, day: string): number | null {
  if (day < w.startedAt) return null;
  return r2(w.openingBalance + w.entries.filter(e => e.counted && e.date < day).reduce((t, e) => t + e.amount, 0));
}

/**
 * The balance a wallet must have had at the start of `day` for it to hold `now`, by everything recorded
 * from that day on (as the balance on its card counts) — for an owner who knows what they have now,
 * not what they had then.
 */
export function openingFromNow(w: WalletT, day: string, now: number): number {
  const since = w.entries.filter(e => e.countsFrom >= day).reduce((t, e) => t + e.amount, 0);
  return r2(now - since);
}
