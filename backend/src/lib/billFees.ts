/**
 * What is in a bill's penalties and fees (`statements.penaltiesFees`): every fee its charge list prints — late fees, and
 * a hauler's contamination, service interrupt and extra pickup charges too — put there by the statements trigger
 * (migration 20261027120000_service_interrupt_fee), with the fees logged with a payment. So a fee line of the charge
 * list is never counted beside penaltiesFees: the P&L showed $1,100 of contamination inside "Late fees and penalties"
 * and again as its own charge, and leaving both out took it off twice. Pure.
 */

/** The charge-list lines penaltiesFees already holds: the trigger's own rule, and the fees logged with a payment. */
export const IN_BILL_FEES = /late|penalt|nsf|non[- ]?sufficient|returned (check|payment|item)|dishono|delinquen|reconnect|disconnect|interrupt|contaminat|collection fee|additional (service|pick[- ]?up)|extra (service|pick[- ]?up)|incidental|\(logged\)/i;

const r2 = (n: number) => Math.round(n * 100) / 100;
const sum = (xs: (readonly [string, number])[]) => r2(xs.reduce((t, [, v]) => t + v, 0));

/** A bill's late fees and penalties apart from the fee lines shown as charges of their own (`isLate` says which are not). */
export function lateFeesOf(penaltiesFees: number, lines: (readonly [string, number])[], isLate: (label: string) => boolean): number {
  const late = sum(lines.filter(([l]) => isLate(l)));
  const own = sum(lines.filter(([l]) => !isLate(l) && IN_BILL_FEES.test(l)));
  // Less than the other fee lines alone: it was not made from them (a late fee read on its own).
  return Math.max(0, late, penaltiesFees >= own - 0.005 ? r2(penaltiesFees - own) : penaltiesFees);
}

/** Every fee a bill charged, once: its penalties and fees, and the fee-like lines they do not hold (an overage). */
export function allFeesOf(penaltiesFees: number, lines: (readonly [string, number])[], isFee: (label: string) => boolean): number {
  return r2(Math.max(penaltiesFees, sum(lines.filter(([l]) => IN_BILL_FEES.test(l)))) + sum(lines.filter(([l]) => !IN_BILL_FEES.test(l) && isFee(l))));
}
