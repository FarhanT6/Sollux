/**
 * What the rent money of one month was for (Tenants & rent → This month): the month's own rent, the late fees and other
 * charges on it, and rent past due from earlier months — each payment counted once, so they add up to what was collected.
 *
 * "Rent collected" was every payment logged for the month, whole: a tenant who paid $1,000 of rent and $500 toward what
 * they owed from before read as $1,500 of the month's $1,000, and what was still owed (expected less collected) read
 * lower by every dollar paid toward past due. Pure.
 *
 *  - the month's rent is what was paid for it whenever it was paid (rent due the 1st paid the 30th before is `early`);
 *  - past due is money that came in during the month for rent from before it: the part of a payment that paid down back
 *    rent, and a payment logged for an earlier month;
 *  - money for a later month (`ahead`) and money still on its way (`pending`) are told apart, not counted.
 */
export interface ReceivedPayment {
  amount: unknown;
  /** The part of it that paid down back rent. */
  appliedToArrears?: unknown;
  /** The month it was logged for, and the day it was paid. */
  periodDate: Date | string;
  paidDate: Date | string;
  status: string;
  method?: string | null;
  /** HISTORY: a past month marked paid to date, no money seen. */
  applyTo?: string | null;
}

export interface RentReceived {
  /** Paid toward the month's rent, never more than it asks. */
  rent: number;
  /** Late fees and other charges on the month (a pet fee, parking, damage). */
  fees: number;
  /** Paid for the month over its rent and charges, with no back rent to go to. */
  over: number;
  /** Came in during the month for rent owed from before it. */
  pastDue: number;
  /** The four together. */
  total: number;
  /** Came in during the month for a later one: not in the total. */
  ahead: number;
  /** Not received yet: not in the total. */
  pending: number;
  /** Of the total, credits given in place of money (a repair the tenant did). */
  credits: number;
  /** Of the month's own money, what came in before the month began. */
  early: number;
}

const n = (v: unknown) => (v == null ? 0 : Number(v));
const r2 = (v: number) => Math.round(v * 100) / 100;
const ym = (d: Date | string) => (typeof d === 'string' ? d : d.toISOString()).slice(0, 7);

export const NONE_RECEIVED: RentReceived = { rent: 0, fees: 0, over: 0, pastDue: 0, total: 0, ahead: 0, pending: 0, credits: 0, early: 0 };

/**
 * One lease's money for `month` (YYYY-MM). `expected` is the month's rent; `lateFee` and `other` the charges put on it —
 * the other ones are charged at what was paid for them, so they come first; then rent, then the late fee.
 */
export function rentReceived(input: { month: string; expected: number; lateFee?: number; other?: number; payments: ReceivedPayment[] }): RentReceived {
  const { month } = input;
  const out = { ...NONE_RECEIVED };
  let toMonth = 0;
  for (const p of input.payments) {
    const amount = n(p.amount), back = Math.min(amount, n(p.appliedToArrears));
    const period = ym(p.periodDate), paid = ym(p.paidDate);
    if (p.status !== 'RECEIVED') { if (period === month || (paid === month && period < month)) out.pending += amount; continue; }
    const history = p.applyTo === 'HISTORY';
    let counted = 0;
    if (period === month) {
      toMonth += amount - back; counted += amount - back;
      if (paid < month) out.early += amount - back;
    }
    if (paid === month && !history) {
      const late = period < month ? amount : back;
      out.pastDue += late; counted += late;
      if (period > month) out.ahead += amount - back;
    }
    if (p.method === 'CREDIT') out.credits += counted;
  }
  const other = Math.min(toMonth, n(input.other));
  out.rent = Math.min(toMonth - other, Math.max(0, input.expected));
  const late = Math.min(toMonth - other - out.rent, n(input.lateFee));
  out.fees = other + late;
  out.over = toMonth - other - out.rent - late;
  out.total = toMonth + out.pastDue;
  return each(out, r2);
}

const each = (a: RentReceived, f: (v: number) => number) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, f(v)])) as unknown as RentReceived;

export function sumReceived(xs: RentReceived[]): RentReceived {
  const t = { ...NONE_RECEIVED };
  for (const x of xs) for (const k of Object.keys(t) as (keyof RentReceived)[]) t[k] += x[k];
  return each(t, r2);
}
