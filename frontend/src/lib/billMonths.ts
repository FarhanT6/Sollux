/**
 * The month each of an account's bills is named and placed under: the month it was billed (its statement date). Two
 * bills billed in one month — one out Dec 4, the next Dec 29 — are told apart: when the month before has no bill (no
 * November statement), the earlier one is that month's (Dec 4 → November, Dec 29 → December); otherwise the later one
 * is the next month's (Dec 29 → January). When the months on both sides already have their own bills, both stay and
 * the month is reported for the owner to look at (`doubled`). A bill sent again for the same period (a corrected copy,
 * a reminder of the same bill) is never moved. The same rule is in backend/src/lib/billMonths.ts (the server names and places bills by it; this copy serves lists the page builds itself).
 *
 * It replaced naming a bill by the month it was due: a bill out Dec 14 and due Jan 4 read "Jan 2027".
 */

export interface BillDates {
  id: string;
  statementDate?: Date | string | null;
  billingPeriodEnd?: Date | string | null;
  dueDate?: Date | string | null;
  /** A down payment on an arrangement: named by its own month, never moved, never counted as the month's bill. */
  isDownPayment?: boolean | null;
}

export interface BillMonths {
  /** YYYY-MM for each bill. */
  month: Map<string, string>;
  /** 2 for the later of two bills left in one month. */
  nth: Map<string, number>;
  /** Bills named for a month other than the one they were billed in. */
  moved: Map<string, { from: string; to: string }>;
  /** Months left with two bills: the owner looks. */
  doubled: string[];
}

const day = (d: Date | string | null | undefined): string => (d ? (typeof d === 'string' ? d : d.toISOString()).slice(0, 10) : '');
const addMonths = (ym: string, n: number): string => {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const daysApart = (a: string, b: string) => Math.abs(new Date(`${a}T00:00:00Z`).getTime() - new Date(`${b}T00:00:00Z`).getTime()) / 86_400_000;

/** The month a bill was billed in: its statement date, else the end of its period, else when it is due. */
export function billedMonth(s: BillDates): string {
  return (day(s.statementDate) || day(s.billingPeriodEnd) || day(s.dueDate)).slice(0, 7);
}

/** Two bills for different periods (not one bill sent twice). */
function differentBills(a: BillDates, b: BillDates): boolean {
  const pa = day(a.billingPeriodEnd), pb = day(b.billingPeriodEnd);
  if (pa && pb) return daysApart(pa, pb) >= 20;
  const sa = day(a.statementDate), sb = day(b.statementDate);
  return !!sa && !!sb && daysApart(sa, sb) >= 15;
}

export function assignBillMonths(bills: BillDates[]): BillMonths {
  const month = new Map<string, string>();
  const nth = new Map<string, number>();
  const moved = new Map<string, { from: string; to: string }>();
  const doubled: string[] = [];
  const order = (a: BillDates, b: BillDates) => (day(a.statementDate) || day(a.billingPeriodEnd)).localeCompare(day(b.statementDate) || day(b.billingPeriodEnd)) || a.id.localeCompare(b.id);
  const regular = bills.filter(b => !b.isDownPayment && billedMonth(b));
  for (const b of bills) if (b.isDownPayment || !billedMonth(b)) month.set(b.id, billedMonth(b));
  // Each month's bills, as billed.
  const byMonth = new Map<string, BillDates[]>();
  for (const b of [...regular].sort(order)) {
    const m = billedMonth(b);
    byMonth.set(m, [...(byMonth.get(m) ?? []), b]);
  }
  const taken = (m: string) => (byMonth.get(m)?.length ?? 0) > 0;
  for (const m of [...byMonth.keys()].sort()) {
    const list = byMonth.get(m)!;
    while (list.length >= 2) {
      const [first, second] = [list[0], list[1]];
      const last = list[list.length - 1];
      if (!differentBills(first, second) && !differentBills(list[list.length - 2], last)) break;
      const before = addMonths(m, -1), after = addMonths(m, 1);
      if (!taken(before) && differentBills(first, second)) {
        list.shift(); byMonth.set(before, [first]);
        moved.set(first.id, { from: m, to: before });
      } else if (!taken(after) && differentBills(list[list.length - 2], last)) {
        list.pop(); byMonth.set(after, [last]);
        moved.set(last.id, { from: m, to: after });
      } else break;
    }
    if (list.length >= 2) doubled.push(m);
  }
  for (const [m, list] of byMonth) list.forEach((b, i) => { month.set(b.id, m); if (i > 0) nth.set(b.id, i + 1); });
  return { month, nth, moved, doubled: doubled.sort() };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Dec 2026", "Dec 2026 (2nd)". */
export function billMonthName(ym: string, n?: number | null): string {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return '';
  return `${MONTHS[Number(m[2]) - 1]} ${m[1]}${n && n > 1 ? ` (${n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`})` : ''}`;
}
