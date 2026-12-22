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

/**
 * The down payment to log as a payment: one still due, or one marked paid by hand on the plan (Already paid) that no
 * payment stands for yet — logged, it is linked to that mark and not taken off the plan again. Null otherwise.
 */
export function downPaymentToLog(plan: { downPayment?: unknown; downPaymentDue?: string | null; downPaymentPaidAt?: string | null; downPaymentPaymentId?: string | null } | null | undefined): { amount: number; due: string; markedOn: string | null } | null {
  const due = downPaymentDue(plan);
  if (due) return { ...due, markedOn: null };
  const amount = Number(plan?.downPayment ?? 0);
  if (!plan || !(amount > 0) || !plan.downPaymentDue || !plan.downPaymentPaidAt || plan.downPaymentPaymentId) return null;
  return { amount: Math.round(amount * 100) / 100, due: String(plan.downPaymentDue).slice(0, 10), markedOn: String(plan.downPaymentPaidAt).slice(0, 10) };
}

/**
 * What a cancelled arrangement puts back that no bill shows yet (the same rule as backend lib/planCheck.ts
 * cancelledDeferred): where the bills charged the installment, the deferred balance was kept out of their past due, so
 * until the provider's next bill adds it back it is owed beside the bills. Nothing once a bill dated after the
 * cancellation that charges no installment is on file, nor where the plan was an agreement on the side of a past due that already held it.
 */
export function cancelledDeferred(
  plan: { status?: string; remainingBalance?: unknown; startDate?: string | null; cancelledAt?: string | null } | null | undefined,
  bills: { statementDate?: string | null; paymentPlanAmount?: unknown; isScheduled?: boolean | null }[],
): number {
  if (!plan || plan.status !== 'CANCELLED' || !plan.cancelledAt) return 0;
  const left = Number(plan.remainingBalance ?? 0);
  if (!(left > 0.005)) return 0;
  const start = String(plan.startDate ?? '').slice(0, 10), ended = String(plan.cancelledAt).slice(0, 10);
  const real = bills.filter(b => !b.isScheduled);
  if (!real.some(b => String(b.statementDate ?? '').slice(0, 10) >= start && Number(b.paymentPlanAmount ?? 0) > 0.005)) return 0;
  // A bill since that still charges the installment was printed under the plan: it carries none of it back.
  if (real.some(b => String(b.statementDate ?? '').slice(0, 10) > ended && !(Number(b.paymentPlanAmount ?? 0) > 0.005))) return 0;
  return Math.round(left * 100) / 100;
}
