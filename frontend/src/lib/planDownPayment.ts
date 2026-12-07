/**
 * A payment arrangement's down payment still to be paid (the backend's lib/planDownPayment.ts, the same rule): an
 * arrangement made before its down payment is paid (SDG&E: "$120.00 Down Payment · Due: Jan 9") asks for the down
 * payment first. A plan with a down payment and no due date was entered with it paid.
 */
export function downPaymentDue(plan: { downPayment?: unknown; downPaymentDue?: string | null; downPaymentPaidAt?: string | null } | null | undefined): { amount: number; due: string } | null {
  if (!plan) return null;
  const amount = Number(plan.downPayment ?? 0);
  if (!(amount > 0) || !plan.downPaymentDue || plan.downPaymentPaidAt) return null;
  return { amount: Math.round(amount * 100) / 100, due: String(plan.downPaymentDue).slice(0, 10) };
}
