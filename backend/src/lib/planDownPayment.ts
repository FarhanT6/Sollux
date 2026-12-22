/**
 * A payment arrangement's down payment that is still to be paid. An arrangement can be made before its down payment
 * is (SDG&E's "Need More Time To Pay": "$120.00 Down Payment · Due: Jan 9"); until then the down payment is part of
 * what is left on the plan and is what this month asks for, not an installment. A plan with a down payment but no
 * due date was entered with it paid (every plan before the due date was kept), and counts as paid.
 */
export interface PlanDownPaymentFields {
  downPayment?: unknown;
  downPaymentDue?: Date | string | null;
  downPaymentPaidAt?: Date | string | null;
}

/** The down payment still to pay — its amount and due date (YYYY-MM-DD) — or null: none, or paid. */
export function downPaymentDue(plan: PlanDownPaymentFields | null | undefined): { amount: number; due: string } | null {
  if (!plan) return null;
  const amount = Number(plan.downPayment ?? 0);
  if (!(amount > 0) || !plan.downPaymentDue || plan.downPaymentPaidAt) return null;
  const due = typeof plan.downPaymentDue === 'string' ? plan.downPaymentDue.slice(0, 10) : plan.downPaymentDue.toISOString().slice(0, 10);
  return { amount: Math.round(amount * 100) / 100, due };
}

/**
 * Whether a payment is the down payment: its amount within a dollar of it, or — logged toward the arrangement, or
 * the part beyond the bill that goes to the arrangement — at least the down payment (it is paid first).
 */
export function paysDownPayment(down: number, p: { amount: number; towardPlan?: number | null }): boolean {
  if (Math.abs(p.amount - down) <= 1) return true;
  return p.towardPlan != null && p.towardPlan >= down - 1;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
export interface PlanScheduleFields extends PlanDownPaymentFields { totalAmount?: unknown; monthlyAmount?: unknown; remainderOn?: string | null }

/**
 * The installments a plan is paid in, after its down payment. When the amount is not a whole number of installments
 * ($5,825.40 at $485.00 is 12 × $485.00 and $5.40 over), the leftover goes where the provider puts it (`remainderOn`):
 * on the last installment ($490.40 as the 12th), the first, a numbered one, or an installment of its own (13 — how
 * every plan read before, so a 12-installment plan said "~13 months").
 */
export function planInstallments(p: PlanScheduleFields): number[] {
  const monthly = Number(p.monthlyAmount ?? 0);
  const financed = Math.max(0, r2(Number(p.totalAmount ?? 0) - Number(p.downPayment ?? 0)));
  if (!(monthly > 0) || !(financed > 0.005)) return [];
  const whole = Math.floor((financed + 0.005) / monthly);
  const left = r2(financed - whole * monthly);
  const list: number[] = Array.from({ length: whole }, () => monthly);
  if (left <= 0.005) return list;
  const on = String(p.remainderOn ?? 'OWN').toUpperCase();
  if (on === 'OWN' || whole === 0) return [...list, left];
  const n = on === 'FIRST' ? 1 : on === 'LAST' ? whole : Math.min(whole, Math.max(1, parseInt(on, 10) || whole));
  list[n - 1] = r2(monthly + left);
  return list;
}

/**
 * Where a plan stands in its installments from what it still has on it (`remainingBalance`, its down payment while
 * owed left out): how many are left, the next one's amount (what is left of it when part was paid), and the whole
 * schedule's count.
 */
export function planProgress(p: PlanScheduleFields & { remainingBalance?: unknown }): { count: number; left: number; next: number | null } {
  const list = planInstallments(p);
  const down = downPaymentDue(p)?.amount ?? 0;
  const owed = Math.max(0, r2(Number(p.remainingBalance ?? 0) - down));
  const total = r2(list.reduce((t, a) => t + a, 0));
  const paid = Math.max(0, r2(total - owed));
  let acc = 0, k = 0;
  while (k < list.length && acc + list[k]! <= paid + 0.005) { acc = r2(acc + list[k]!); k++; }
  if (k >= list.length || owed <= 0.005) return { count: list.length, left: 0, next: null };
  return { count: list.length, left: list.length - k, next: r2(Math.min(list[k]! - (paid - acc), owed)) };
}
