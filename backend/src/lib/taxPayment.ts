/**
 * What a property tax payment does to what is on file, and how Undo puts it
 * back (pure; services/taxPayments.ts reads and writes).
 *
 * A payment to the county is made of parts, each on one parcel:
 * - INSTALLMENT: a tax year's 1st or 2nd installment (or a one-installment
 *   year's whole tax) — it is marked paid on the payment's date, and the
 *   year PAID once every installment is, else PARTIALLY_PAID;
 * - PLAN: an installment of a plan of redemption on a year left unpaid — the
 *   plan's balance comes down by it, one installment fewer is left, the next
 *   is due a year on; the year is redeemed once nothing is left. Paid on a
 *   year with no plan yet, it starts one;
 * - REDEEM: what redeems a year left unpaid — it is redeemed on that day;
 * - OTHER: a payment for a year not on file — recorded and counted, nothing
 *   marked.
 * Each part keeps the fields it changed, before and after, so Undo can put
 * back only what nothing else has changed since.
 */

export type TaxPaymentKind = 'INSTALLMENT' | 'PLAN' | 'REDEEM' | 'OTHER';
export type TaxStatus = 'UNPAID' | 'PAID' | 'PARTIALLY_PAID' | 'DELINQUENT';

export interface YearFacts {
  status: TaxStatus;
  installment1Paid: string | null;
  installment2Paid: string | null;
  /** The year has a second installment (its due date or amount on file, or the state's calendar has two). */
  hasSecond: boolean;
}

export interface PayPlan { started?: string | null; installment?: number | null; nextDue?: string | null; remaining?: number | null; balance?: number | null }
export interface DefaultFacts {
  status: string;
  redeemedOn: string | null;
  payPlan: PayPlan | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** The year's fields once installment n is paid on `day` (YYYY-MM-DD). */
export function payInstallment(y: YearFacts, n: 1 | 2, day: string): { installment1Paid: string | null; installment2Paid: string | null; status: TaxStatus } {
  const i1 = n === 1 ? day : y.installment1Paid;
  const i2 = n === 2 ? day : y.installment2Paid;
  const all = !!i1 && (!y.hasSecond || !!i2);
  return { installment1Paid: i1, installment2Paid: i2, status: all ? 'PAID' : 'PARTIALLY_PAID' };
}

/** A year later, same day (Feb 29 → Feb 28). */
export function nextYearDay(day: string): string {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number);
  const last = new Date(Date.UTC(y + 1, m, 0)).getUTCDate();
  return `${y + 1}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** The unpaid year's fields once a PLAN or REDEEM part of `amount` is paid on `day`. */
export function payDefault(d: DefaultFacts, kind: 'PLAN' | 'REDEEM', amount: number, day: string): DefaultFacts {
  if (kind === 'REDEEM') {
    const plan = d.payPlan ? { ...d.payPlan, balance: d.payPlan.balance != null ? 0 : d.payPlan.balance, remaining: d.payPlan.remaining != null ? 0 : d.payPlan.remaining } : null;
    return { status: 'REDEEMED', redeemedOn: day, payPlan: plan };
  }
  const was = d.payPlan ?? {};
  const balance = was.balance != null ? r2(Math.max(0, was.balance - amount)) : null;
  const remaining = was.remaining != null ? Math.max(0, was.remaining - 1) : null;
  const plan: PayPlan = {
    started: was.started ?? day,
    installment: was.installment ?? amount,
    // Plans of redemption are paid yearly: the next one a year after the one this paid.
    nextDue: was.nextDue ? nextYearDay(was.nextDue) : null,
    remaining,
    balance,
  };
  const done = (balance != null && balance <= 0.5) || (remaining != null && remaining === 0 && (balance == null || balance <= 0.5));
  return done
    ? { status: 'REDEEMED', redeemedOn: day, payPlan: { ...plan, balance: balance != null ? 0 : null, remaining: remaining != null ? 0 : null, nextDue: null } }
    : { status: 'PLAN', redeemedOn: d.redeemedOn, payPlan: plan };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Undo of one part: the fields as they were, where each still holds what the
 * payment wrote; a field changed since (edited, or a later payment) is left.
 * A plan whose figures moved since (a later installment logged) gets this
 * payment's amount and installment back instead.
 */
export function undoFields<T extends Record<string, unknown>>(current: T, before: Partial<T>, after: Partial<T>): { restore: Partial<T>; left: (keyof T)[] } {
  const restore: Partial<T> = {};
  const left: (keyof T)[] = [];
  for (const k of Object.keys(after) as (keyof T)[]) {
    if (same(current[k], after[k])) restore[k] = before[k] as T[keyof T];
    else left.push(k);
  }
  return { restore, left };
}

/** A plan changed since this payment: its amount and one installment back on it. */
export function unpayPlan(current: PayPlan | null, amount: number): PayPlan | null {
  if (!current) return current;
  return {
    ...current,
    balance: current.balance != null ? r2(current.balance + amount) : current.balance,
    remaining: current.remaining != null ? current.remaining + 1 : current.remaining,
  };
}

/** Spread a fee over the parts by their amounts, to the cent, the rounding on the largest. */
export function spreadFee(amounts: number[], fee: number): number[] {
  const total = amounts.reduce((t, a) => t + a, 0);
  if (!(fee > 0) || !(total > 0)) return amounts.map(() => 0);
  const shares = amounts.map(a => r2(fee * a / total));
  const diff = r2(fee - shares.reduce((t, s) => t + s, 0));
  if (diff) { const i = amounts.indexOf(Math.max(...amounts)); shares[i] = r2(shares[i] + diff); }
  return shares;
}

/** "2026-27 · 1st installment", "2022-23 · plan installment" … */
export function partLabel(p: { kind: string; taxYear: string; installment?: number | null }): string {
  switch (p.kind) {
    case 'INSTALLMENT': return `${p.taxYear} · ${p.installment === 2 ? '2nd installment' : p.installment === 1 ? '1st installment' : 'installment'}`;
    case 'PLAN': return `${p.taxYear} · plan installment (unpaid year)`;
    case 'REDEEM': return `${p.taxYear} · redeemed (unpaid year)`;
    default: return `${p.taxYear} · tax payment`;
  }
}
