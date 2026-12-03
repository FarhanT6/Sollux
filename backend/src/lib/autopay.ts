/**
 * Accounts on the provider's autopay — the pure part (services/autopay.ts records the payments): which
 * bills autopay has paid by today and for how much.
 */
const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
export const autopayMarker = (statementId: string) => `[autopay:${statementId}]`;
export const AUTOPAY_MARKED = /\[autopay:([^\]]+)\]/;

/** The day autopay takes a bill: its due date less the days before it is drawn. */
export function autopayDate(due: Date, daysBefore: number): Date {
  return new Date(due.getTime() - Math.max(0, daysBefore) * DAY);
}

export interface AutopayBill {
  id: string; statementDate: Date; dueDate: Date | null; amountDue: number | null; trueUpDeferred: number | null;
  paidOverride: string | null; isDownPayment: boolean;
}
export interface AutopayPayment { statementId: string | null; amount: number; paymentDate: Date; status: string; notes: string | null }
export interface AutopayLine { statementId: string; dueDate: string; date: string; amount: number }

/**
 * What autopay paid on each bill that is due and not covered (pure, for tests): bills due on or after
 * `since` whose autopay date has come, not marked paid or unpaid by the owner, never recorded before.
 * The amount is the bill's own charge less what is filed against it and what was paid against no bill
 * from the day it was printed to a few days after autopay took it.
 */
export function autopayPlan(input: { bills: AutopayBill[]; payments: AutopayPayment[]; since: Date; daysBefore: number; today: Date; removed: Set<string> }): AutopayLine[] {
  const { bills, payments, since, daysBefore, today, removed } = input;
  const counts = (p: AutopayPayment) => p.status !== 'FAILED';
  const recorded = new Set(payments.map(p => AUTOPAY_MARKED.exec(p.notes ?? '')?.[1]).filter((x): x is string => !!x));
  const out: AutopayLine[] = [];
  for (const b of bills) {
    if (!b.dueDate || b.isDownPayment || b.paidOverride || b.amountDue == null) continue;
    if (b.dueDate.getTime() < since.getTime() || recorded.has(b.id) || removed.has(b.id)) continue;
    const at = autopayDate(b.dueDate, daysBefore);
    if (at.getTime() > today.getTime()) continue;
    const own = b.amountDue - (b.trueUpDeferred ?? 0);
    const filed = payments.filter(p => p.statementId === b.id && counts(p)).reduce((t, p) => t + p.amount, 0);
    const from = b.statementDate.getTime() - DAY, to = at.getTime() + 3 * DAY;
    const loose = payments.filter(p => !p.statementId && counts(p) && p.paymentDate.getTime() >= from && p.paymentDate.getTime() <= to).reduce((t, p) => t + p.amount, 0);
    const amount = r2(own - filed - loose);
    if (amount <= 0.01) continue;
    out.push({ statementId: b.id, dueDate: b.dueDate.toISOString().slice(0, 10), date: at.toISOString().slice(0, 10), amount });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

