import type { Loan } from '../types';
import type { LoanTrackerRow } from '../api/client';
import { projectLoanBalance } from './loanMath';

/**
 * What a loan stands at today. A balance entered by hand is taken as is — unless it still equals the
 * original amount on a loan that has been running for months, which is the untouched default, not a
 * fact. Then, and when no balance was entered at all, the balance is projected from the schedule (rate,
 * payment, origination), the way Auto-calc does, and marked as an estimate. A 2019 mortgage does not
 * still owe every dollar it began with. (The Loans list and the selected loans' figures both use it.)
 */
export function effectiveBalance(loan: Loan): { balance: number | null; estimated: boolean } {
  const entered = loan.currentBalance != null ? Number(loan.currentBalance) : null;
  const original = loan.originalAmount != null ? Number(loan.originalAmount) : null;
  const originated = loan.originationDate ? new Date(loan.originationDate) : null;
  const monthsRunning = originated ? (Date.now() - originated.getTime()) / (30.44 * 86400000) : 0;
  const untouchedDefault = entered != null && original != null && Math.abs(entered - original) < 0.01 && monthsRunning > 1.5;
  if (entered != null && !untouchedDefault) return { balance: entered, estimated: false };
  const projected = projectLoanBalance({
    originalAmount: loan.originalAmount, downPayment: loan.downPayment, interestRate: loan.interestRate,
    monthlyPayment: loan.monthlyPayment, originationDate: loan.originationDate,
  });
  if (projected != null) return { balance: projected, estimated: true };
  return { balance: entered, estimated: false };
}

/** A late fee as mortgages usually charge it — about 5% of the payment — when the loan has none on file. */
export const USUAL_LATE_FEE = 0.05;

const r2 = (n: number) => Math.round(n * 100) / 100 || 0;

export interface SelectionFacts {
  count: number;
  owed: number; paid: number; toPay: number;
  late: { n: number; amount: number; lenders: string[] };
  inGrace: { n: number; amount: number };
  notDue: { n: number; amount: number };
  paidCount: number;
  /** The regular payment: principal and interest, escrow, both. */
  monthly: { pi: number; escrow: number; total: number };
  balance: { total: number; estimated: number; unknown: number };
  /** Weighted by balance, over the loans with both a rate and a balance; how many were left out. */
  rate: number | null; rateLeftOut: number;
  /** This month at today's balances: interest, the rest of the P&I to principal; a year of interest at that pace. */
  interestThisMonth: number; principalThisMonth: number; interestYear: number;
  /** The next unpaid payment to turn late, and what late fees on those still unpaid usually come to (the late ones' likely charged already). */
  nextLate: { lender: string; date: string; amount: number } | null;
  lateFeeIfMissed: number;
  maturing: { lender: string; date: string; balloon: number | null }[];
  variable: string[];
  properties: number;
}

/** What the selected loans add up to, for this month's payments (the tracker's rows) and the loans themselves. */
export function selectionFacts(rows: LoanTrackerRow[], loans: Loan[], today: string): SelectionFacts {
  const byId = new Map(loans.map(l => [l.id, l]));
  const sum = (xs: number[]) => r2(xs.reduce((t, x) => t + x, 0));
  const unpaid = rows.filter(r => r.remaining > 0.005);
  const late = unpaid.filter(r => r.status === 'late');
  const grace = unpaid.filter(r => r.status === 'due');
  const notDue = unpaid.filter(r => r.status === 'upcoming' || r.status === 'partial');
  const mine = rows.map(r => byId.get(r.loanId)).filter((l): l is Loan => !!l);

  let balTotal = 0, estimated = 0, unknown = 0, wSum = 0, wRate = 0, rateLeftOut = 0, interest = 0, principal = 0;
  for (const l of mine) {
    const { balance, estimated: est } = effectiveBalance(l);
    if (balance == null) { unknown++; } else { balTotal += balance; if (est) estimated++; }
    const rate = l.interestRate != null ? Number(l.interestRate) : null;
    if (rate == null || balance == null || balance <= 0) { rateLeftOut++; continue; }
    wSum += balance; wRate += balance * rate;
    const i = (balance * rate) / 1200;
    interest += i;
    const pi = Number(l.monthlyPayment ?? 0);
    if (pi > 0) principal += Math.max(0, pi - i);
  }
  const pi = sum(mine.map(l => Number(l.monthlyPayment ?? 0)));
  const escrow = sum(mine.map(l => Number(l.escrowAmount ?? 0)));
  const upcomingLate = unpaid.filter(r => r.status !== 'late' && r.graceEnds >= today).sort((a, b) => a.graceEnds.localeCompare(b.graceEnds))[0];
  const inAYear = `${String(Number(today.slice(0, 4)) + 1)}${today.slice(4)}`;
  return {
    count: rows.length,
    owed: sum(rows.map(r => r.expected)), paid: sum(rows.map(r => r.paid)), toPay: sum(unpaid.map(r => r.remaining)),
    late: { n: late.length, amount: sum(late.map(r => r.remaining)), lenders: late.map(r => r.lender) },
    inGrace: { n: grace.length, amount: sum(grace.map(r => r.remaining)) },
    notDue: { n: notDue.length, amount: sum(notDue.map(r => r.remaining)) },
    paidCount: rows.length - unpaid.length,
    monthly: { pi, escrow, total: r2(pi + escrow) },
    balance: { total: r2(balTotal), estimated, unknown },
    rate: wSum > 0 ? Math.round((wRate / wSum) * 1000) / 1000 : null, rateLeftOut,
    interestThisMonth: r2(interest), principalThisMonth: r2(principal), interestYear: r2(interest * 12),
    nextLate: upcomingLate ? { lender: upcomingLate.lender, date: upcomingLate.graceEnds, amount: upcomingLate.remaining } : null,
    lateFeeIfMissed: r2(unpaid.reduce((t, r) => { const l = byId.get(r.loanId); return t + USUAL_LATE_FEE * Number(l?.monthlyPayment ?? r.expected); }, 0)),
    maturing: mine.filter(l => l.maturityDate && l.maturityDate.slice(0, 10) >= today && l.maturityDate.slice(0, 10) <= inAYear)
      .map(l => ({ lender: l.lender, date: l.maturityDate!.slice(0, 10), balloon: l.balloonPaymentAmount != null ? Number(l.balloonPaymentAmount) : null }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    variable: mine.filter(l => l.rateType === 'VARIABLE').map(l => l.lender),
    properties: new Set(rows.map(r => r.propertyId ?? r.property)).size,
  };
}
