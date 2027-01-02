import { db } from '../config/db';
import { cancelledDeferred } from '../lib/planCheck';
import { pendingCreditTotal } from '../lib/promisedCredits';
import { downPaymentDue, planProgress } from '../lib/planDownPayment';
import { notOnBill } from '../lib/notOnBill';
import { isFeeLikeCharge } from './chargeAnalytics';
import { allFeesOf } from '../lib/billFees';

/**
 * Which bills to pay first, and what it costs to be late on each.
 *
 * Operating cost answers "what does this property cost to run". This answers a
 * different question: "I cannot pay everything today — what happens if I let
 * each of these slide?" The two must not be conflated. A late fee is not a
 * cost of running the property, but it is very much a cost of paying late, and
 * deciding what to pay first needs the second number.
 *
 * Every provider is different and none of them are configured here. What a
 * provider does is learned from its own statements: how often penalties have
 * appeared, how large they were, how many days after the due date they landed,
 * and — where the bill prints it — the penalty date and the higher amount
 * payable after it. A provider that has never charged a fee across two years of
 * bills can be deprioritised with some confidence; one that charges every time
 * cannot.
 */

export type FeeBehaviour = 'charges_every_time' | 'charges_sometimes' | 'never_charged' | 'unknown';

export interface AccountPriority {
  accountId: string;
  propertyId: string;
  propertyName: string;
  providerName: string;
  serviceLabel: string | null;
  category: string;

  /** Everything owed right now: this period's charge plus arrears, less payments since. */
  balanceToCurrent: number;
  /** This period's charge alone. */
  currentCharges: number;
  /** Carried from earlier periods. */
  pastDue: number;
  /** An arrears arrangement on the account, when one is recorded. */
  paymentPlan: { monthlyAmount: number; installmentFee: number; remainingBalance: number; endDate: string | null; description: string | null;
    /** The down payment still to pay and its due date (YYYY-MM-DD): what this month asks for instead of an installment. */
    downPaymentDue: { amount: number; due: string } | null } | null;
  /** The balance the plan defers — owed, but not overdue. */
  onPlan: number;
  /** True when the bill itself charges the installment, so it is already inside currentCharges. */
  installmentBilled: boolean;
  /** The account's total balance as the provider states it, when the bill prints one. */
  totalAccountBalance: number | null;
  /** Net metering: charges deferred to the annual true-up, and when that is. */
  trueUp: { deferredThisBill: number; balance: number | null; date: string | null } | null;
  /** What this month's payment should be: this period's charge plus the plan installment, less payments since. */
  payThisMonth: number;

  dueDate: string | null;
  /** When a penalty lands, from the bill if stated, else estimated from history. */
  penaltyDate: string | null;
  penaltyDateIsEstimate: boolean;
  daysUntilPenalty: number | null;

  /** What being late has actually cost on this account before. */
  feeBehaviour: FeeBehaviour;
  billsWithFees: number;
  billsSeen: number;
  averageFee: number;
  totalFeesPaid: number;
  /** The fee this specific bill will incur, when the statement or your rule says so. */
  knownNextFee: number | null;
  /** Where the penalty expectation came from, so the UI never overstates it. */
  feeSource: 'your_rule' | 'stated_on_bill' | 'history' | 'none';
  /** From your own rule: when service is cut, and how long that is away. */
  shutoffDate: string | null;
  daysUntilShutoff: number | null;
  /** Typical days between the due date and a fee appearing, from history. */
  typicalGraceDays: number | null;

  /**
   * What paying late costs, per dollar of balance — the ordering that answers
   * "which of these do I pay first". A big balance with no history of fees
   * ranks below a small one that is penalised every month.
   */
  urgencyScore: number;
  reasons: string[];
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isNaN(n) ? 0 : n;
};

const DAY = 24 * 60 * 60 * 1000;
const daysBetween = (a: Date, b: Date) => Math.round((a.getTime() - b.getTime()) / DAY);

/**
 * How this provider has treated late payment, judged from its own statements.
 *
 * Only bills that could have attracted a fee are counted: a statement with no
 * due date tells us nothing about lateness, and neither does one still within
 * its grace period.
 */
function analyseFees(statements: {
  statementDate: Date; dueDate: Date | null; penaltiesFees: unknown; penaltyDate: Date | null;
}[]) {
  const withFee = statements.filter(s => num(s.penaltiesFees) > 0);
  const totalFeesPaid = statements.reduce((t, s) => t + num(s.penaltiesFees), 0);
  const averageFee = withFee.length ? totalFeesPaid / withFee.length : 0;

  // Days between a bill's due date and the next statement that carried a fee —
  // a rough read of how long this provider waits.
  const graceSamples: number[] = [];
  for (let i = 0; i < statements.length - 1; i++) {
    const later = statements[i];
    const earlier = statements[i + 1];
    if (num(later.penaltiesFees) > 0 && earlier.dueDate) {
      graceSamples.push(daysBetween(later.statementDate, earlier.dueDate));
    }
  }
  const typicalGraceDays = graceSamples.length
    ? Math.round(graceSamples.reduce((a, b) => a + b, 0) / graceSamples.length)
    : null;

  let feeBehaviour: FeeBehaviour = 'unknown';
  if (statements.length >= 3) {
    const rate = withFee.length / statements.length;
    feeBehaviour = rate === 0 ? 'never_charged'
      : rate >= 0.75 ? 'charges_every_time'
      : 'charges_sometimes';
  } else if (withFee.length > 0) {
    feeBehaviour = 'charges_sometimes';
  }

  return {
    feeBehaviour,
    billsWithFees: withFee.length,
    billsSeen: statements.length,
    averageFee,
    totalFeesPaid,
    typicalGraceDays,
  };
}

export async function getPaymentPriorities(userId: string, propertyId?: string): Promise<AccountPriority[]> {
  const accounts = await db.utilityAccount.findMany({
    where: {
      isActive: true,
      // Paid by the lender from escrow: nothing to pay here, the mortgage carries it.
      escrowLoanId: null,
      property: propertyId ? { id: propertyId, userId } : { userId },
    },
    include: {
      property: { select: { id: true, address: true, nickname: true } },
      statements: {
        // A scheduled installment still in the future is not a bill yet.
        where: { OR: [{ isScheduled: false }, { dueDate: { lte: new Date() } }] },
        orderBy: { statementDate: 'desc' },
        take: 36,
        select: {
          id: true, statementDate: true, dueDate: true, amountDue: true,
          pastDueCarried: true, penaltiesFees: true, amountPaid: true, paymentPlanAmount: true, paidOverride: true,
          penaltyDate: true, amountAfterDueDate: true, isDownPayment: true,
          trueUpDeferred: true, trueUpBalance: true, trueUpDate: true, carriedFee: true,
        },
      },
      payments: {
        orderBy: { paymentDate: 'desc' }, take: 24,
        select: { amount: true, paymentDate: true, statementId: true, status: true, lateFeeAdded: true, feesAddedJson: true },
      },
      paymentPlan: { select: { monthlyAmount: true, installmentFee: true, remainingBalance: true, endDate: true, description: true, status: true, downPayment: true, downPaymentDue: true, downPaymentPaidAt: true, startDate: true, cancelledAt: true, totalAmount: true, remainderOn: true } },
      promisedCredits: { where: { status: 'PENDING' }, select: { amount: true, status: true, reason: true } },
    },
  });

  const now = new Date();
  const results: AccountPriority[] = [];

  for (const account of accounts) {
    const statements = account.statements.filter(s => !s.isDownPayment);
    const latest = statements[0];
    if (!latest) continue;

    // On a net-metering account part of the charge is deferred to the annual
    // true-up; only the rest is payable now.
    const trueUpDeferred = num(latest.trueUpDeferred);
    const currentCharges = num(latest.amountDue) - trueUpDeferred;
    const pastDue = num(latest.pastDueCarried);

    // Payments recorded after the statement reduce what is actually owed. The
    // statement is a snapshot; payments since are the correction.
    // …and so do payments made before it printed that it did not count (lib/notOnBill.ts): the owner paid the
    // past due the day before the bill printed, and this month still asked for it.
    // One dated the day the bill is dated counts when the bill did not count it (the same rule), or when it was filed
    // on this bill; it used to count under neither, so the past due it paid stayed past due. A failed one paid nothing.
    const dayOf = (d: Date) => d.toISOString().slice(0, 10);
    const billDay = dayOf(latest.statementDate);
    const onThisBill = account.payments.filter(p => p.statementId === latest.id && p.status !== 'FAILED' && dayOf(p.paymentDate) >= billDay);
    const paidSince = account.payments
      .filter(p => p.status !== 'FAILED' && (dayOf(p.paymentDate) > billDay || onThisBill.includes(p)))
      .reduce((t, p) => t + num(p.amount), 0)
      + notOnBill(latest, statements[1] ?? null, account.payments);
    // The bill's amount paid is kept in step with the payments filed on it (routes/payments.ts syncStatementPaid), so
    // only what it holds beyond those counted above comes off: $50.00 toward a $120.00 bill left $20.00 to pay.
    const statementPaid = Math.max(0, num(latest.amountPaid) - onThisBill.filter(p => p.status !== 'PENDING').reduce((t, p) => t + num(p.amount), 0));

    let balanceToCurrent = Math.max(0, currentCharges + pastDue - paidSince - statementPaid);
    // The owner's mark beats the arithmetic, as on the account page: the
    // newest bill marked paid leaves nothing to pay; marked unpaid it owes
    // at least its charge, less what was logged against it.
    if (latest.paidOverride === 'PAID') balanceToCurrent = 0;
    else if (latest.paidOverride === 'UNPAID') {
      const linked = account.payments.filter(p => p.statementId === latest.id).reduce((t, p) => t + num(p.amount), 0);
      balanceToCurrent = Math.max(balanceToCurrent, currentCharges - linked);
    }
    // A cancelled arrangement whose installments were on the bills: what it still deferred is owed beside them, past
    // due, until the provider's next bill adds it to the carried balance (lib/planCheck.ts cancelledDeferred).
    const deferredBack = cancelledDeferred(account.paymentPlan, statements);
    if (deferredBack > 0) balanceToCurrent = Math.round((balanceToCurrent + deferredBack) * 100) / 100;
    // A credit the provider promised and has not billed yet: it will not be collected, so it is not owed (services/promisedCredits.ts).
    const credited = pendingCreditTotal(account.promisedCredits);
    if (credited > 0) balanceToCurrent = Math.max(0, Math.round((balanceToCurrent - credited) * 100) / 100);

    // An arrears arrangement changes the question. The carried balance is
    // still owed, but it is not overdue: the provider has agreed to take it
    // in instalments, so what this month asks for is the period's charge
    // plus one instalment — not the whole balance, and not a penalty risk
    // on the part that is on the plan.
    const plan = account.paymentPlan && account.paymentPlan.status === 'ACTIVE' ? account.paymentPlan : null;
    // Two shapes of arrangement. SDG&E bills the installment inside the
    // charges and keeps the deferred balance out of the carried figure, so
    // the bill's total is already what to pay. An HOA ledger carries the
    // whole balance and the plan is an agreement on the side, so the
    // deferred part must be taken out of "past due" and one installment
    // added back to this month's payment.
    const installmentBilled = num(latest.paymentPlanAmount) > 0;
    const onPlan = plan
      ? (installmentBilled ? num(plan.remainingBalance) : Math.min(Math.max(pastDue, 0), num(plan.remainingBalance)))
      : 0;
    const pastDueOffPlan = plan && !installmentBilled ? Math.max(0, pastDue - onPlan) : pastDue;
    // What of it is still owed: money paid since the bill goes to the oldest charges first. "$960.00 past due" stayed
    // beside "$310.00 to pay" once the past due was paid.
    // A promised credit takes off the oldest charges first, as a payment does (the charges it waives are past due).
    // The newest bill marked paid by the owner leaves nothing past due either, as it leaves nothing to pay (above).
    const pastDueStill = latest.paidOverride === 'PAID' ? Math.min(0, pastDueOffPlan) : pastDueOffPlan > 0 ? Math.max(0, Math.round((pastDueOffPlan - paidSince - credited) * 100) / 100) : pastDueOffPlan;
    // The plan's per-installment fee is paid each month with the
    // installment; it never comes off the balance.
    const planFee = plan && !installmentBilled && onPlan > 0 ? num(plan.installmentFee) : 0;
    // A down payment still due is what the arrangement asks for first (no installment, no fee, until it is paid).
    const down = plan ? downPaymentDue(plan) : null;
    // Installments start with the first bill after the plan began (SDG&E's go on the bills that follow it): one made
    // after the newest bill asks for no installment yet — it added $50 to "this month" for a plan made days before.
    const installmentsStarted = !!plan && latest.statementDate >= plan.startDate;
    // The next installment as the schedule has it: the one carrying the leftover ($490.40 as the 12th) asks for it all.
    const nextInstallment = plan ? (planProgress(plan).next ?? num(plan.monthlyAmount)) : 0;
    const planPart = down ? Math.min(down.amount, onPlan) : installmentsStarted ? Math.min(nextInstallment, onPlan) + planFee : 0;
    const payThisMonth = latest.paidOverride === 'PAID' ? 0 : plan && !installmentBilled
      ? Math.max(0, currentCharges + pastDueOffPlan + planPart - paidSince - statementPaid - credited)
      : balanceToCurrent;
    // Urgency is judged on what is actually late: the charge and any arrears
    // outside the plan.
    const balanceAtRisk = plan && !installmentBilled ? Math.max(0, balanceToCurrent - onPlan) : balanceToCurrent;

    const fees = analyseFees(statements);

    // Precedence: your own rule, then what the bill states, then history. You
    // know the policy; the bill reports this instance of it; history is only
    // evidence. Nothing inferred should ever override something known.
    let penaltyDate: Date | null = null;
    let penaltyDateIsEstimate = false;

    if (account.graceDays != null && latest.dueDate) {
      penaltyDate = new Date(latest.dueDate.getTime() + account.graceDays * DAY);
    } else if (latest.penaltyDate) {
      penaltyDate = latest.penaltyDate;
    }

    if (!penaltyDate && latest.dueDate) {
      // No stated penalty date. If this provider has charged fees before, the
      // due date is the best available proxy; the grace observed in history
      // shifts it. Marked as an estimate so the UI never presents it as fact.
      const grace = fees.typicalGraceDays != null && fees.typicalGraceDays > 0
        ? Math.min(fees.typicalGraceDays, 45)
        : 0;
      penaltyDate = new Date(latest.dueDate.getTime() + grace * DAY);
      penaltyDateIsEstimate = true;
    }

    // Your rule first: a fixed fee, a percentage of the balance, or both.
    let knownNextFee: number | null = null;
    let feeSource: AccountPriority['feeSource'] = 'none';
    if (account.lateFeeFixed != null || account.lateFeePercent != null) {
      knownNextFee = num(account.lateFeeFixed)
        + (num(account.lateFeePercent) / 100) * (currentCharges + pastDue);
      feeSource = 'your_rule';
    } else if (latest.amountAfterDueDate != null) {
      knownNextFee = Math.max(0, num(latest.amountAfterDueDate) - currentCharges - pastDue);
      feeSource = 'stated_on_bill';
    } else if (fees.feeBehaviour !== 'never_charged' && fees.feeBehaviour !== 'unknown') {
      feeSource = 'history';
    }

    // Shutoff is never inferred: it appears on a disconnection notice, not a
    // bill, so it is reported only when you have recorded the threshold.
    let shutoffDate: Date | null = null;
    if (account.shutoffAfterDays != null && latest.dueDate && balanceAtRisk > 0) {
      shutoffDate = new Date(latest.dueDate.getTime() + account.shutoffAfterDays * DAY);
    }
    const daysUntilShutoff = shutoffDate ? daysBetween(shutoffDate, now) : null;

    const daysUntilPenalty = penaltyDate ? daysBetween(penaltyDate, now) : null;

    // Ordering. The question is not "which is biggest" but "which costs most
    // to delay", so the score is the expected fee weighted by how soon it
    // lands. An account with nothing owed cannot be urgent whatever its
    // history.
    const expectedFee = knownNextFee ?? (
      fees.feeBehaviour === 'charges_every_time' ? fees.averageFee
        : fees.feeBehaviour === 'charges_sometimes' ? fees.averageFee * (fees.billsWithFees / Math.max(fees.billsSeen, 1))
        : 0
    );
    let urgencyScore = 0;
    const reasons: string[] = [];

    if (balanceAtRisk > 0) {
      const proximity = daysUntilPenalty == null ? 0.5
        : daysUntilPenalty < 0 ? 2      // already past the penalty date
        : daysUntilPenalty <= 7 ? 1.5
        : daysUntilPenalty <= 21 ? 1
        : 0.4;
      urgencyScore = expectedFee * proximity;

      // Losing service is categorically worse than a fee, so an account
      // approaching shutoff sorts above every fee-driven one regardless of
      // amounts. Scaled by nearness rather than made a flat override, so two
      // accounts facing shutoff still order sensibly between themselves.
      if (daysUntilShutoff != null) {
        urgencyScore += daysUntilShutoff < 0 ? 100000
          : daysUntilShutoff <= 7 ? 50000
          : daysUntilShutoff <= 30 ? 10000
          : 1000;
        reasons.unshift(daysUntilShutoff < 0
          ? `Past your recorded shutoff threshold by ${Math.abs(daysUntilShutoff)} day(s)`
          : `Service is cut in ${daysUntilShutoff} day(s) by your recorded rule`);
      }

      if (daysUntilPenalty != null && daysUntilPenalty < 0) {
        reasons.push(`Past the penalty date by ${Math.abs(daysUntilPenalty)} day(s)`);
      } else if (daysUntilPenalty != null) {
        reasons.push(`${daysUntilPenalty} day(s) until a penalty applies${penaltyDateIsEstimate ? ' (estimated)' : ''}`);
      }
      if (knownNextFee != null && knownNextFee > 0) {
        reasons.push(feeSource === 'your_rule'
          ? `Your rule for this account: a late fee of ${knownNextFee.toFixed(2)}`
          : `The bill states a late amount ${knownNextFee.toFixed(2)} higher`);
      } else if (fees.feeBehaviour === 'charges_every_time') {
        reasons.push(`Charged a fee on ${fees.billsWithFees} of ${fees.billsSeen} bills, averaging ${fees.averageFee.toFixed(2)}`);
      } else if (fees.feeBehaviour === 'never_charged') {
        reasons.push(`No fee on any of the last ${fees.billsSeen} bills — this one can wait if something else cannot`);
      } else if (fees.feeBehaviour === 'charges_sometimes') {
        reasons.push(`Charged a fee on ${fees.billsWithFees} of ${fees.billsSeen} bills`);
      } else {
        reasons.push('Not enough billing history to know whether this provider charges late fees');
      }
      if (pastDueStill > 0) reasons.push(`Already carrying ${pastDueStill.toFixed(2)} from earlier periods`);
      if (pastDue < -0.005) reasons.push(`A ${Math.abs(pastDue).toFixed(2)} credit is applied to this bill`);
    } else if (balanceToCurrent > 0 && plan) {
      reasons.push('Current, as long as the plan instalment is paid with this month\'s bill');
    } else {
      reasons.push('Nothing owed');
    }
    if (deferredBack > 0) reasons.push(`${deferredBack.toFixed(2)} the cancelled payment arrangement still deferred is due again`);
    if (credited > 0) reasons.push(`${credited.toFixed(2)} credit promised (${account.promisedCredits.map(c => c.reason).join(', ')}) is left out until the next bill shows it`);
    if (plan && onPlan > 0) {
      reasons.push(`${onPlan.toFixed(2)} is deferred on a payment plan: ${num(plan.monthlyAmount).toFixed(2)}/month${installmentBilled ? ', billed inside each statement' : ''}${plan.endDate ? ` until ${plan.endDate.toISOString().slice(0, 10)}` : ''}`);
    }

    results.push({
      accountId: account.id,
      propertyId: account.property.id,
      propertyName: account.property.nickname || account.property.address,
      providerName: account.providerName,
      serviceLabel: account.serviceLabel,
      category: account.category,
      balanceToCurrent,
      currentCharges,
      pastDue: Math.round((pastDueStill + deferredBack) * 100) / 100,
      paymentPlan: plan ? { monthlyAmount: num(plan.monthlyAmount), installmentFee: num(plan.installmentFee), remainingBalance: num(plan.remainingBalance), endDate: plan.endDate?.toISOString() ?? null, description: plan.description, downPaymentDue: down } : null,
      onPlan,
      installmentBilled,
      totalAccountBalance: plan ? Math.round((balanceToCurrent + (installmentBilled ? onPlan : 0)) * 100) / 100 : null,
      payThisMonth,
      trueUp: trueUpDeferred !== 0 || latest.trueUpBalance != null
        ? { deferredThisBill: trueUpDeferred, balance: latest.trueUpBalance != null ? num(latest.trueUpBalance) : null, date: latest.trueUpDate?.toISOString() ?? null }
        : null,
      dueDate: latest.dueDate?.toISOString() ?? null,
      penaltyDate: penaltyDate?.toISOString() ?? null,
      penaltyDateIsEstimate,
      daysUntilPenalty,
      ...fees,
      knownNextFee,
      feeSource,
      shutoffDate: shutoffDate?.toISOString() ?? null,
      daysUntilShutoff,
      urgencyScore,
      reasons,
    });
  }

  return results.sort((a, b) => b.urgencyScore - a.urgencyScore || b.balanceToCurrent - a.balanceToCurrent);
}

export interface FeeSummary {
  totalFeesPaid: number;
  billsWithFees: number;
  byProvider: {
    providerName: string;
    propertyName: string;
    accountId: string;
    total: number;
    count: number;
    behaviour: FeeBehaviour;
  }[];
  byMonth: { month: string; total: number }[];
}

/**
 * Every fee charged across the portfolio, and by whom.
 *
 * Fees are individually small and collectively not — the point of totalling
 * them in one place is that nobody notices $5 on a bill twelve times a year
 * across twenty accounts.
 */
export async function getFeeSummary(userId: string, since?: Date): Promise<FeeSummary> {
  // Not filtered to penaltiesFees > 0: fees also hide inside the charge
  // breakdown — a contamination charge on a trash bill is a penalty, printed
  // as a line item rather than in the late-fee field — so every statement is
  // read and the fee content of each is worked out below.
  const statements = await db.statement.findMany({
    where: {
      utilityAccount: { property: { userId } },
      ...(since ? { statementDate: { gte: since } } : {}),
    },
    select: {
      statementDate: true, penaltiesFees: true, rawDataJson: true,
      utilityAccount: {
        select: {
          id: true, providerName: true, serviceLabel: true,
          property: { select: { address: true, nickname: true } },
        },
      },
    },
    orderBy: { statementDate: 'desc' },
  });

  const byProviderMap = new Map<string, FeeSummary['byProvider'][number]>();
  const byMonthMap = new Map<string, number>();
  let totalFeesPaid = 0;

  for (const s of statements) {
    // penaltiesFees holds the bill's fee lines (lib/billFees.ts); a fee-like line it does not (an overage) adds on.
    const breakdown = ((s.rawDataJson as Record<string, unknown> | null)?.chargeBreakdown ?? null) as Record<string, number> | null;
    const fee = allFeesOf(num(s.penaltiesFees), Object.entries(breakdown ?? {}).map(([label, v]) => [label, num(v)] as const), isFeeLikeCharge);
    if (fee <= 0) continue;
    totalFeesPaid += fee;

    const a = s.utilityAccount;
    const key = a.id;
    const existing = byProviderMap.get(key);
    if (existing) {
      existing.total += fee;
      existing.count += 1;
    } else {
      byProviderMap.set(key, {
        accountId: a.id,
        providerName: a.serviceLabel ? `${a.providerName} — ${a.serviceLabel}` : a.providerName,
        propertyName: a.property.nickname || a.property.address,
        total: fee,
        count: 1,
        behaviour: 'unknown',
      });
    }

    const month = s.statementDate.toISOString().slice(0, 7);
    byMonthMap.set(month, (byMonthMap.get(month) ?? 0) + fee);
  }

  return {
    totalFeesPaid,
    billsWithFees: statements.length,
    byProvider: [...byProviderMap.values()].sort((a, b) => b.total - a.total),
    byMonth: [...byMonthMap.entries()]
      .map(([month, total]) => ({ month, total }))
      .sort((a, b) => b.month.localeCompare(a.month)),
  };
}
