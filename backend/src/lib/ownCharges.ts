/**
 * Which of a bill's printed lines are that bill's own charges. A bill also prints what it carried in, the payments it
 * received and its totals, and a reader can list them beside the charges ("Past Balance Due" between the payments and
 * the customer charge on an electric bill). Counted as a charge, the balance carried in showed in the P&L's kinds of
 * charge, and leaving it out took last month's bill off this month's: a $1,100 bill read as a $500 credit.
 *
 * First by name, then by the bill's own arithmetic, whatever a provider calls it: when the lines come to more than the
 * bill charged, the line (or two) that is exactly the difference is not one of its charges. Pure.
 */

export type BillLine = readonly [label: string, amount: number];

const r2 = (n: number) => Math.round(n * 100) / 100;
const sum = (xs: readonly BillLine[]) => r2(xs.reduce((t, [, v]) => t + v, 0));
const same = (a: number, b: number) => Math.abs(a - b) < 0.011;

/** What was owed before this bill. */
const CARRIED = /\bbalance\b|past[- ]?due|\boverdue\b|\barrears\b|\bunpaid\b|\boutstanding\b|\b(?:last|prior|previous) (?:bill|statement|invoice|month|charges?|amount)\b|(?:brought|carried) (?:forward|over)/i;
const PAYMENT = /\bpayments?\b/i;
/** A fee or interest charged on it is a charge ("Interest on unpaid balance", "1.5% on past due"). */
const CHARGED_ON_IT = /\b(?:fees?|penalt\w*|interest|surcharge|late)\b|%|\bpercent\b/i;

/** Whether a line is what the bill carried in or was paid, by its name. */
export function isFromBefore(label: string): boolean {
  return (CARRIED.test(label) || PAYMENT.test(label)) && !CHARGED_ON_IT.test(label);
}

/** The most a bill's charges can come to: what it charged, and the credits it took off to get there. */
export function grossCharge(lines: readonly BillLine[], charge: number): number {
  return r2(charge + lines.reduce((t, [l, v]) => t + (v < 0 && !isFromBefore(l) ? -v : 0), 0));
}

/** The bill's own charges and credits, `charge` being what it charged for its own period. */
export function ownCharges(lines: readonly BillLine[], charge: number): BillLine[] {
  let own = lines.filter(([l]) => !isFromBefore(l));
  // A loan's "Monthly payment", an arrangement's installment: what the bill asks, when it only adds up with it.
  const asked = lines.filter(([l, v]) => !isFromBefore(l) || (v > 0 && !CARRIED.test(l)));
  if (asked.length > own.length && !same(sum(own), charge) && same(sum(asked), charge)) own = asked;
  const plus = own.filter(([, v]) => v > 0);
  // A credit may be printed apart from the charge (one put on the account): the lines are tried with and without them.
  const over = [sum(own), sum(plus)].map(t => r2(t - charge));
  if (over.some(d => same(d, 0))) return own;
  for (const d of over) {
    if (d <= 0) continue;
    const at = plus.filter(([, v]) => same(v, d)), totals = at.filter(([l]) => /\btotal\b/i.test(l));
    const one = at.length > 1 && totals.length === 1 ? totals : at;
    if (one.length === 1 && plus.length > 1) return own.filter(x => x !== one[0]);
    if (one.length) continue; // two lines of that amount: which is the charge is not known
    const pairs = plus.flatMap((a, i) => plus.slice(i + 1).filter(b => same(a[1] + b[1], d)).map(b => [a, b]));
    if (pairs.length === 1 && plus.length > 2) return own.filter(x => !pairs[0].includes(x));
  }
  return own;
}
