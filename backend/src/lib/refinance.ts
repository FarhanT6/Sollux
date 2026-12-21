/**
 * A refinance's arithmetic and words, pure so it is tested without a database (services/refinance.ts records it):
 * the new loan's proceeds pay off the old loans and the rest goes somewhere — property tax paid at closing, closing
 * costs, other bills, held back by the lender, or kept as cash — and the two must add up. A lender's loans are
 * often named "Lender (street)", so the lender is the name before its parenthesis.
 */

export const USE_KINDS = ['PROPERTY_TAX', 'CLOSING_COSTS', 'EXPENSE', 'HELD_BY_LENDER', 'CASH_OUT', 'OTHER'] as const;
export type UseKind = (typeof USE_KINDS)[number];

export const USE_LABELS: Record<UseKind, string> = {
  PROPERTY_TAX: 'Property tax paid at closing',
  CLOSING_COSTS: 'Closing costs and lender fees',
  EXPENSE: 'Another bill or expense paid',
  HELD_BY_LENDER: 'Held back by the lender (interest reserve, holdback)',
  CASH_OUT: 'Kept as cash',
  OTHER: 'Something else',
};

export const END_REASONS = ['REFINANCED', 'PAID_OFF', 'SOLD'] as const;

const r2 = (n: number) => Math.round(n * 100) / 100;

/** What the payoffs and the uses account for of the new loan, and what is left (positive: not placed yet; negative: placed more than it was). */
export function proceeds(newAmount: number, payoffs: { amount: number }[], uses: { amount: number }[]) {
  const paidOff = r2(payoffs.reduce((t, p) => t + (p.amount || 0), 0));
  const used = r2(uses.reduce((t, u) => t + (u.amount || 0), 0));
  return { paidOff, used, left: r2(newAmount - paidOff - used) };
}

/** The proceeds add up: within a dollar (a payoff quoted to the cent and a rounded loan amount). */
export const addsUp = (left: number) => Math.abs(left) < 1;

/** Interest-only: a month's interest on the amount at the rate (percent a year). */
export function interestOnlyPayment(amount: number, ratePct: number): number {
  return r2((amount * ratePct) / 100 / 12);
}

/** Principal and interest over a term in months; with no interest, the amount spread evenly. */
export function amortizedPayment(amount: number, ratePct: number, months: number): number {
  if (!(months > 0)) return 0;
  const r = ratePct / 100 / 12;
  if (r === 0) return r2(amount / months);
  return r2((amount * r) / (1 - Math.pow(1 + r, -months)));
}

/** The lender a loan's name is: "Dana Whitfield (1200 Elm Grove Ln)" → "Dana Whitfield". */
export function lenderBase(lender: string): string {
  return lender.replace(/\s*\([^)]*\)\s*$/, '').trim() || lender.trim();
}

/** The short form of an address for a loan's name: its street line without the city. */
export const shortStreet = (address: string) => address.split(',')[0].trim();

/** A new loan's name under a lender who has loans already: the owner's own convention, "Lender (street)". */
export function newLoanName(base: string, othersOfLender: number, street: string | null): string {
  return othersOfLender > 0 && street ? `${base} (${street})` : base;
}

/** The properties a loan is secured by now: its own, then the collateral not released. */
export function securedBy(loan: { propertyId: string | null; collateral?: { propertyId: string; releasedAt: Date | string | null }[] }): string[] {
  const out = loan.propertyId ? [loan.propertyId] : [];
  for (const c of loan.collateral ?? []) if (!c.releasedAt && !out.includes(c.propertyId)) out.push(c.propertyId);
  return out;
}

/**
 * Whether a loan belongs in a month's tracker: an active loan, or one paid off that month or later (it shows
 * through its payoff month, the payoff settling that month). Months are YYYY-MM.
 */
export function inMonth(loan: { isActive: boolean; paidOffAt?: Date | null }, month: string): boolean {
  if (loan.isActive) return true;
  return !!loan.paidOffAt && loan.paidOffAt.toISOString().slice(0, 7) >= month;
}

/** The loan was paid off in this month: what it owed that month was settled by the payoff. */
export const paidOffIn = (loan: { paidOffAt?: Date | null }, month: string) => !!loan.paidOffAt && loan.paidOffAt.toISOString().slice(0, 7) === month;
