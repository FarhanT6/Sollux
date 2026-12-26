/**
 * A credit a provider promised on an account — a charge waived (a hauler's contamination charge, a late fee taken
 * off) that the provider puts on a later bill. While it is PENDING it comes off what is owed (the provider will not
 * collect it); the first bill printed after it has had time to post decides it:
 *
 * - APPLIED: the bill lists it — a credit line of its amount (an "Adjustment", "Credit", "Waived", "Courtesy credit"
 *   line, or any line printed negative), or several credit lines adding up to it — or it is in the balance the bill
 *   carried in: the bill before's total less the payments since, less the credit.
 * - MISSING: a bill dated on or after the day it was expected (or, with no day, a week after it was promised) that
 *   shows neither. A bill printed before then without it leaves it pending: the credit may not have posted yet.
 *
 * Pure: services/promisedCredits.ts reads the bills and payments and files the answer.
 */

export interface CreditIn {
  id: string;
  amount: number;
  reason: string;
  /** YYYY-MM-DD */
  promisedOn: string;
  /** YYYY-MM-DD: the first bill dated on or after it decides; null: a week after it was promised. */
  expectedBy: string | null;
  status: string;
}

export interface BillIn {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  /** How the bill is named ("Jan 2027"). */
  label: string;
  chargeBreakdown: Record<string, number> | null;
  /** What it carried in from the bill before, as printed; null when it printed none. */
  carried: number | null;
}

export interface CreditDecision {
  id: string;
  status: 'APPLIED' | 'MISSING' | 'PENDING';
  note: string | null;
}

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const near = (a: number, b: number) => Math.abs(a - b) <= 1;
const plusDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** Words a bill uses for money taken off. */
const CREDIT_WORDS = /\b(credit|adjust|waiv|courtesy|reversal|revers|refund|forgiv|write[\s-]?off|rebate|discount)/i;
/** Lines that are payments, not credits ("Payment - Thank You"). */
const PAYMENT_WORDS = /\bpayment|\bpaid\b|thank\s*you/i;

/** The bill's credit lines: any printed negative, or named as a credit, never a payment. */
export function creditLines(breakdown: Record<string, number> | null | undefined): { label: string; amount: number }[] {
  if (!breakdown) return [];
  const out: { label: string; amount: number }[] = [];
  for (const [label, raw] of Object.entries(breakdown)) {
    const v = Number(raw);
    if (!Number.isFinite(v) || Math.abs(v) < 0.005 || PAYMENT_WORDS.test(label)) continue;
    if (v < 0 || CREDIT_WORDS.test(label)) out.push({ label, amount: r2(Math.abs(v)) });
  }
  return out;
}

/** Pending credits taken off what is owed. */
export function pendingCreditTotal(credits: { amount: number | string | { toString(): string }; status: string }[] | null | undefined): number {
  return r2((credits ?? []).filter(c => c.status === 'PENDING').reduce((t, c) => t + Number(c.amount), 0));
}

/** The day a credit is decided by: its expected day, else a week after it was promised. */
export function decidesBy(c: Pick<CreditIn, 'promisedOn' | 'expectedBy'>): string {
  return c.expectedBy ?? plusDays(c.promisedOn, 7);
}

/**
 * Decide the pending credits against one bill. `prior` is the bill before it (its printed total) and `paidSince`
 * what was paid between the two, for the carried-balance check.
 */
export function decideCredits(credits: CreditIn[], bill: BillIn, prior: { total: number } | null, paidSince: number): CreditDecision[] {
  // Only a bill printed after the credit was promised can show it.
  const open = credits.filter(c => c.status === 'PENDING' && bill.date > c.promisedOn).sort((a, b) => a.promisedOn.localeCompare(b.promisedOn));
  if (!open.length) return [];
  const lines = creditLines(bill.chargeBreakdown);
  const free = lines.map(l => ({ ...l, used: false }));
  const out = new Map<string, CreditDecision>();

  // Each credit against the line of its amount.
  for (const c of open) {
    const line = free.filter(l => !l.used && near(l.amount, c.amount)).sort((a, b) => Math.abs(a.amount - c.amount) - Math.abs(b.amount - c.amount))[0];
    if (line) { line.used = true; out.set(c.id, { id: c.id, status: 'APPLIED', note: `On the ${bill.label} bill: “${line.label}” −${usd(line.amount)}.` }); }
  }
  // The rest together: one line for all of them, or the lines left adding up to them.
  let rest = open.filter(c => !out.has(c.id));
  const restTotal = r2(rest.reduce((t, c) => t + c.amount, 0));
  const leftLines = free.filter(l => !l.used);
  const leftTotal = r2(leftLines.reduce((t, l) => t + l.amount, 0));
  if (rest.length && leftLines.length && near(leftTotal, restTotal)) {
    const words = leftLines.map(l => `“${l.label}” −${usd(l.amount)}`).join(', ');
    for (const c of rest) out.set(c.id, { id: c.id, status: 'APPLIED', note: `On the ${bill.label} bill with ${rest.length > 1 ? 'the other credits' : 'its credit lines'}: ${words}.` });
    rest = [];
  }
  // The balance it carried in: the bill before's total less the payments since, less the credit.
  if (rest.length && prior && bill.carried != null) {
    const without = r2(prior.total - paidSince);
    const remaining = r2(rest.reduce((t, c) => t + c.amount, 0));
    if (!near(bill.carried, without) && near(bill.carried, without - remaining)) {
      const how = `it carried in ${usd(bill.carried)}: the bill before's ${usd(prior.total)} less ${usd(paidSince)} paid since, less ${usd(remaining)} credited.`;
      for (const c of rest) out.set(c.id, { id: c.id, status: 'APPLIED', note: `In the ${bill.label} bill's balance — ${how}` });
      rest = [];
    }
  }
  // Not on it: missing once it was due on this bill, else still pending (it may post later).
  const shown = lines.length ? `it lists ${lines.map(l => `“${l.label}” −${usd(l.amount)}`).join(', ')}, not ${usd(restTotal)}` : 'it lists no credit';
  const balance = prior && bill.carried != null ? ` and carried in ${usd(bill.carried)} — the bill before's ${usd(prior.total)} less ${usd(paidSince)} paid since, with nothing taken off` : '';
  for (const c of rest) {
    if (bill.date >= decidesBy(c)) out.set(c.id, { id: c.id, status: 'MISSING', note: `The ${bill.label} bill (dated ${bill.date}) does not show the ${usd(c.amount)} credit: ${shown}${balance}.` });
    else out.set(c.id, { id: c.id, status: 'PENDING', note: null });
  }
  return open.map(c => out.get(c.id)!);
}

/** The words to send the provider when a promised credit is not on the bill. */
export function missingCreditMessage(provider: string, c: { amount: number; reason: string; promisedOn: string; reference: string | null }, billLabel: string): string {
  const day = new Date(`${c.promisedOn}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return [
    `Hello ${provider},`,
    '',
    `On ${day} you agreed to credit my account ${usd(c.amount)} for ${c.reason}${c.reference ? ` (reference ${c.reference})` : ''}. My ${billLabel} bill does not show that credit. Please apply it and send a corrected balance.`,
    '',
    'Thank you.',
  ].join('\n');
}
