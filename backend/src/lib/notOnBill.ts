/**
 * Money paid in a bill's cycle that the bill did not count — the server's copy of the rule the frontend's
 * `asOfNewestBill` (frontend/src/lib/paidState.ts) applies. Everything that works out what an account owes
 * takes a payment dated before the newest bill as already on it. A payment made in the days before a bill
 * prints often is not: City of Oceanside's bill carried the past due the owner had paid the day before it
 * printed, and Owed now and what to pay this month did not move. The bill says what it counted: the
 * payments received it printed, else what the bill before asked less what this one carried in. What was
 * paid in its cycle (from the bill before) beyond that is paid since it. Nothing when the bill gives
 * neither figure.
 */

export interface BillFigures {
  id?: string;
  statementDate: Date;
  amountDue: unknown;
  pastDueCarried: unknown;
  amountPaid: unknown;
  trueUpDeferred?: unknown;
  carriedFee?: unknown;
}
export interface PaidLine {
  id?: string;
  amount: unknown;
  paymentDate: Date;
  statementId: string | null;
  status?: string | null;
  lateFeeAdded?: unknown;
  feesAddedJson?: unknown;
}

const num = (v: unknown) => (v == null || v === '' ? 0 : Number(v));
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Fees logged with a payment (a late fee paid with it): not money toward the bills when it was filed against no bill. */
function feesOf(p: PaidLine): number {
  if (Array.isArray(p.feesAddedJson)) return (p.feesAddedJson as { amount?: unknown }[]).reduce((t, f) => t + Math.max(0, num(f?.amount)), 0);
  return Math.max(0, num(p.lateFeeAdded));
}
/** What a payment put toward bills (frontend `towardBills`). */
export function towardBills(p: PaidLine): number {
  return p.statementId ? num(p.amount) : Math.max(0, r2(num(p.amount) - feesOf(p)));
}

/** What a bill printed as its total: charge less what the true-up defers, plus what it carried, less fees Sollux added to it. */
export function printedTotal(s: BillFigures, payments: PaidLine[] = [], id?: string): number | null {
  if (s.amountDue == null && s.pastDueCarried == null) return null;
  const logged = id ? payments.filter(p => p.statementId === id && p.status !== 'FAILED').reduce((t, p) => t + feesOf(p), 0) : 0;
  return r2(num(s.amountDue) - num(s.trueUpDeferred) + num(s.pastDueCarried) - Math.max(0, num(s.carriedFee)) - logged);
}

/** What the newest bill counted of the money paid in its cycle; null when it says neither. */
export function countedByBill(latest: BillFigures, prior?: (BillFigures & { id?: string }) | null, payments: PaidLine[] = []): number | null {
  if (latest.amountPaid != null) return Math.max(0, num(latest.amountPaid));
  if (!prior || latest.pastDueCarried == null) return null;
  const before = printedTotal(prior, payments, prior.id);
  return before == null ? null : Math.max(0, r2(before - num(latest.pastDueCarried)));
}

const day = (d: Date) => Math.floor(d.getTime() / 86_400_000);

/**
 * Money paid from the bill before up to the newest bill — its own day included — that the newest bill did not
 * count: paid since it. One of the bill's own day filed on that bill is its own money, not the cycle's.
 */
export function notOnBill(latest: BillFigures, prior: (BillFigures & { id?: string }) | null | undefined, payments: PaidLine[]): number {
  const at = day(latest.statementDate);
  const from = prior ? day(prior.statementDate) : at - 35;
  const logged = payments
    .filter(p => p.status !== 'FAILED' && p.status !== 'PENDING')
    .filter(p => { const t = day(p.paymentDate); return t >= from && (t < at || (t === at && !(latest.id && p.statementId === latest.id))); })
    .reduce((t, p) => t + towardBills(p), 0);
  if (logged <= 0.005) return 0;
  const counted = countedByBill(latest, prior, payments);
  if (counted == null) return 0;
  return Math.max(0, r2(logged - counted));
}
