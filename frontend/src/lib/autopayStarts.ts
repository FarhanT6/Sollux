import { addMonthsIso, billMonthLabel, fmtDate, todayISO } from './date';
import { fmtMoney } from './money';

/**
 * The choices for "Paid by autopay from" (components/utility/AutopayDialog.tsx). The list was only the
 * bills on file, so the month the owner signs up for — the next bill, not in Sollux yet — was not in it
 * (a loan due the 11th, opened on the 12th, offered Dec onward and "from today on", never Jan). The next
 * two bills are worked out from the ones on file (their cycle and usual due day) and listed above them.
 *
 * Each choice is the bills due from its value on: a bill on file is its due date; a bill to come is the
 * day after the bill before it, so it is still taken if it comes due a day or two off the usual one. A
 * start already saved takes the place of the choice whose bill is the first it covers, so it reads as
 * that bill and not as a bare date.
 */

export type AutopayBill = {
  statementDate: string;
  billingPeriodEnd?: string | null;
  dueDate?: string | null;
  amountDue?: number | string | null;
};

export type AutopayStart = { value: string; label: string; expected?: boolean };

const DAY = 86_400_000;
const ms = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
const isoOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const plusDays = (iso: string, n: number) => isoOf(ms(iso) + n * DAY);
const daysInMonth = (ym: string) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();

/** How far apart the bills come: whole months (1, 2, 3, 6, 12) or a number of days. One bill or none: monthly. */
export function billCycle(dues: string[]): { months: number } | { days: number } {
  const sorted = [...dues].sort().reverse();
  const gaps: number[] = [];
  for (let i = 0; i + 1 < sorted.length && gaps.length < 6; i++) {
    const g = (ms(sorted[i]) - ms(sorted[i + 1])) / DAY;
    if (g > 0) gaps.push(g);
  }
  if (!gaps.length) return { months: 1 };
  gaps.sort((a, b) => a - b);
  const mid = gaps[Math.floor(gaps.length / 2)];
  for (const m of [1, 2, 3, 6, 12]) if (Math.abs(mid - m * 30.44) <= Math.max(4, m * 3)) return { months: m };
  return { days: Math.round(mid) };
}

/** The day of the month the bills are usually due: the most common among the last six, the newest's on a tie. */
function usualDay(dues: string[]): number {
  const recent = [...dues].sort().reverse().slice(0, 6);
  const count = new Map<number, number>();
  for (const d of recent) { const n = Number(d.slice(8, 10)); count.set(n, (count.get(n) ?? 0) + 1); }
  let best = Number(recent[0].slice(8, 10));
  for (const [n, c] of count) if (c > (count.get(best) ?? 0)) best = n;
  return best;
}

/**
 * The due dates of the bills still to come after the newest on file: through the first two due from
 * today on (with any the schedule says are due already but are not in Sollux yet), at most four. None
 * when there is no bill on file or the newest is long past — an account that stopped billing.
 */
export function expectedDues(dues: string[], today: string): string[] {
  if (!dues.length) return [];
  const cycle = billCycle(dues);
  const span = 'months' in cycle ? cycle.months * 30.44 : cycle.days;
  const newest = [...dues].sort().reverse()[0];
  if (ms(newest) < ms(today) - 2.5 * span * DAY) return [];
  const day = 'months' in cycle ? usualDay(dues) : 0;
  const out: string[] = [];
  let prev = newest;
  while (out.length < 4 && out.filter(d => d >= today).length < 2) {
    let next: string;
    if ('months' in cycle) {
      const ym = addMonthsIso(prev, cycle.months).slice(0, 7);
      next = `${ym}-${String(Math.min(day, daysInMonth(ym))).padStart(2, '0')}`;
    } else next = plusDays(prev, cycle.days);
    out.push(next);
    prev = next;
  }
  return out;
}

/** The choices, newest first: the bills to come, the bills on file (the last twelve), and the saved start if no bill holds it. */
export function autopayStarts(statements: AutopayBill[], since: string, today: string = todayISO()): AutopayStart[] {
  const onFile: { due: string; s: AutopayBill }[] = [];
  const seen = new Set<string>();
  for (const s of statements.slice(0, 12)) {
    const due = s.dueDate ? String(s.dueDate).slice(0, 10) : null;
    if (!due || seen.has(due)) continue;
    seen.add(due);
    onFile.push({ due, s });
  }
  onFile.sort((a, b) => (a.due < b.due ? 1 : -1));
  const dues = onFile.map(b => b.due);
  const coming = expectedDues(dues, today);
  // A bill to come is named by when it will be billed: its due date less the account's usual days from bill to due.
  const gaps = statements.slice(0, 12).filter(s => s.dueDate && s.statementDate)
    .map(s => Math.round((Date.parse(String(s.dueDate).slice(0, 10)) - Date.parse(String(s.statementDate).slice(0, 10))) / 86_400_000))
    .filter(g => g >= 0 && g <= 60).sort((a, b) => a - b);
  const gap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0;
  const cycle = billCycle(dues);
  const span = Math.round('months' in cycle ? cycle.months * 30.44 : cycle.days);

  // Each choice, newest first, with the bills it starts at: (after, due].
  type Row = { value: string; after: string; due: string; label: string; expected?: boolean };
  const rows: Row[] = [];
  for (let i = coming.length - 1; i >= 0; i--) {
    const due = coming[i];
    const after = i > 0 ? coming[i - 1] : dues[0];
    rows.push({
      value: plusDays(after, 1), after, due, expected: true,
      label: `The ${billMonthLabel({ statementDate: plusDays(due, -gap) })} bill onward (due around ${fmtDate(due, 'MMM d')}, not in Sollux yet)`,
    });
  }
  onFile.forEach(({ due, s }, i) => {
    const amount = s.amountDue != null && s.amountDue !== '' ? `, ${fmtMoney(Number(s.amountDue))}` : '';
    rows.push({
      value: due, due, after: onFile[i + 1]?.due ?? plusDays(due, -span),
      label: `The ${billMonthLabel(s)} bill onward (due ${fmtDate(due, 'MMM d')}${amount})`,
    });
  });

  const out: AutopayStart[] = rows.map(r => ({ value: r.value, label: r.label, ...(r.expected ? { expected: true } : {}) }));
  // The saved start reads as the bill it starts at.
  const at = rows.findIndex(r => since > r.after && since <= r.due);
  if (at >= 0) out[at] = { ...out[at], value: since };
  // No bills to work from: only the bills due from today on.
  if (!coming.length && !seen.has(today)) out.unshift({ value: today, label: 'Only bills due from today on' });
  if (!out.some(o => o.value === since)) out.push({ value: since, label: `Bills due from ${fmtDate(since, 'MMM d, yyyy')}` });
  return out;
}
