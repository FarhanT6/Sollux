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
  /** The past due this bill printed (what it carried in unpaid): the next bill carrying this one says autopay did not take it. */
  pastDueCarried?: number | null;
}
export interface AutopayPayment { statementId: string | null; amount: number; paymentDate: Date; status: string; notes: string | null }
export interface AutopayLine { statementId: string; dueDate: string; date: string; amount: number }

/**
 * A bill from the start that autopay does not record, and why:
 * - marked-paid / marked-unpaid: the owner marked it, and their mark wins;
 * - removed: the owner deleted the payment autopay recorded for it;
 * - replaced: Sollux set its record aside for another payment of the same amount logged within days of it, and
 *   that payment no longer pays it (deleted since, or marked pending or came back);
 * - returned: the payment autopay recorded for it is marked as came back;
 * - no-amount: Sollux has no amount for the bill, so nothing to record;
 * - carried: the provider's next bill still carries it as past due — autopay did not take it (it failed, or
 *   autopay began after it); it is still owed until a payment is logged;
 * - covered: payments already logged pay it.
 * Bills whose autopay day has not come are not listed. Every other bill from the start is either recorded or
 * listed here with its reason: the page says why a bill on autopay reads unpaid (it said "Autopay takes it
 * Dec 24" two days after, with nothing recorded and no word why).
 */
export interface AutopaySkip {
  statementId: string; dueDate: string; amount: number;
  reason: 'marked-paid' | 'marked-unpaid' | 'removed' | 'replaced' | 'returned' | 'no-amount' | 'carried' | 'covered';
  /** carried: the bill that carries it, its date and the past due it printed. */
  carriedBy?: { statementId: string; statementDate: string; pastDue: number };
}

/**
 * What autopay paid on each bill that is due and not covered (pure, for tests): bills due on or after
 * `since` whose autopay date has come, not marked paid or unpaid by the owner, never recorded before,
 * and not carried as past due by the provider's next bill. The amount is the bill's own charge less what
 * is filed against it and what was paid against no bill from the day it was printed to a few days after
 * autopay took it. `skipped` says why each other bill from the start is left.
 */
export function autopayReview(input: { bills: AutopayBill[]; payments: AutopayPayment[]; since: Date; daysBefore: number; today: Date; removed: Set<string>; replaced?: Set<string> }): { lines: AutopayLine[]; skipped: AutopaySkip[] } {
  const { bills, payments, since, daysBefore, today, removed } = input;
  const replaced = input.replaced ?? new Set<string>();
  // Money that pays a bill: not a payment that came back, nor one still pending (the paid state leaves both out).
  const counts = (p: AutopayPayment) => p.status !== 'FAILED' && p.status !== 'PENDING';
  const recordsOf = new Map<string, AutopayPayment[]>();
  for (const p of payments) {
    const id = AUTOPAY_MARKED.exec(p.notes ?? '')?.[1];
    if (id) recordsOf.set(id, [...(recordsOf.get(id) ?? []), p]);
  }
  const byDate = [...bills].sort((a, b) => a.statementDate.getTime() - b.statementDate.getTime());
  const lines: AutopayLine[] = [];
  const skipped: AutopaySkip[] = [];
  for (const b of bills) {
    if (!b.dueDate || b.isDownPayment) continue;
    if (b.dueDate.getTime() < since.getTime()) continue;
    const at = autopayDate(b.dueDate, daysBefore);
    if (at.getTime() > today.getTime()) continue;
    const records = recordsOf.get(b.id) ?? [];
    // Recorded already: it pays the bill, unless it is marked as came back (then it is left, and said).
    if (records.some(p => p.status !== 'FAILED')) continue;
    const own = (b.amountDue ?? 0) - (b.trueUpDeferred ?? 0);
    const dueDate = b.dueDate.toISOString().slice(0, 10);
    const skip = (reason: AutopaySkip['reason'], extra: Partial<AutopaySkip> = {}) => skipped.push({ statementId: b.id, dueDate, amount: r2(own), reason, ...extra });
    if (records.length) { skip('returned'); continue; }
    if (b.paidOverride) { skip(b.paidOverride === 'PAID' ? 'marked-paid' : 'marked-unpaid'); continue; }
    if (b.amountDue == null) { skip('no-amount'); continue; }
    const filed = payments.filter(p => p.statementId === b.id && counts(p)).reduce((t, p) => t + p.amount, 0);
    const from = b.statementDate.getTime() - DAY, to = at.getTime() + 3 * DAY;
    const loose = payments.filter(p => !p.statementId && counts(p) && p.paymentDate.getTime() >= from && p.paymentDate.getTime() <= to).reduce((t, p) => t + p.amount, 0);
    const amount = r2(own - filed - loose);
    if (amount <= 0.01) { skip('covered'); continue; }
    if (removed.has(b.id)) { skip('removed'); continue; }
    if (replaced.has(b.id)) { skip('replaced'); continue; }
    // The provider's next bill, printed after autopay's day, still carrying this one: it was not taken.
    const next = byDate.find(n => n.statementDate.getTime() > b.statementDate.getTime());
    if (next && next.statementDate.getTime() > at.getTime() + DAY && (next.pastDueCarried ?? 0) >= amount - 1) {
      skip('carried', { carriedBy: { statementId: next.id, statementDate: next.statementDate.toISOString().slice(0, 10), pastDue: r2(next.pastDueCarried ?? 0) } });
      continue;
    }
    lines.push({ statementId: b.id, dueDate, date: at.toISOString().slice(0, 10), amount });
  }
  const order = (x: { dueDate: string }, y: { dueDate: string }) => x.dueDate.localeCompare(y.dueDate);
  return { lines: lines.sort((a, b) => a.date.localeCompare(b.date)), skipped: skipped.sort(order) };
}

/** What autopay records now (see autopayReview). */
export function autopayPlan(input: Parameters<typeof autopayReview>[0]): AutopayLine[] {
  return autopayReview(input).lines;
}
