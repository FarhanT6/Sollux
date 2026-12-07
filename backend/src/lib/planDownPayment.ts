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
