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

// The same rule as backend lib/planDownPayment.ts.
const r2 = (n: number) => Math.round(n * 100) / 100;
export interface PlanScheduleFields { totalAmount?: unknown; monthlyAmount?: unknown; remainderOn?: string | null; downPayment?: unknown; downPaymentDue?: string | null; downPaymentPaidAt?: string | null }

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
