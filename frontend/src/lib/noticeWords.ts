/**
 * A notice said the way its kind of debt works (the server says which kind: routes/serviceNotices.ts
 * `accountKind`). A utility is shut off on a date; a loan or a card has no shut-off — what matters is how late
 * it is and what that leads to next: a late fee, credit reporting, default, foreclosure. "Past due · no cut-off
 * date stated" on a mortgage said nothing useful.
 *
 * The thresholds are the general rules, said as such: mortgage servicers may not start foreclosure until a
 * loan is more than 120 days late (CFPB Regulation X); federal student loans are reported at 90 days late and
 * default at 270; card issuers report at 30 days, may apply a penalty rate at 60 and usually charge off at 180.
 */
import type { ServiceNotice } from '../api/client';
import { fmtDate, todayISO } from './date';
import { fmtMoney } from './money';

const daysBetween = (from: string, to: string) => Math.round((Date.parse(to.slice(0, 10)) - Date.parse(from.slice(0, 10))) / 86400000);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export const KIND_LABEL: Record<string, string> = { DISCONNECTION: 'Disconnection', CANCELLATION: 'Cancellation', PAST_DUE: 'Past due' };

/** What the notice is, by its kind of debt: "Missed mortgage payment", "Disconnection". */
export function noticeLabel(n: Pick<ServiceNotice, 'kind' | 'accountKind'>): string {
  switch (n.accountKind) {
    case 'MORTGAGE': return 'Missed mortgage payment';
    case 'STUDENT_LOAN': return 'Missed student loan payment';
    case 'LOAN': return 'Missed loan payment';
    case 'CREDIT_CARD': return 'Missed card payment';
    case 'HOA': return 'Past-due HOA dues';
    case 'TAXES': return 'Delinquent property tax';
    case 'INSURANCE': return n.kind === 'CANCELLATION' ? 'Policy cancellation' : 'Past-due premium';
    default: return KIND_LABEL[n.kind] ?? 'Notice';
  }
}

const isDebt = (k?: string | null) => k === 'MORTGAGE' || k === 'STUDENT_LOAN' || k === 'LOAN' || k === 'CREDIT_CARD' || k === 'HOA' || k === 'TAXES';

/** How late, and what comes next at that lateness. */
function lateNext(kind: string, days: number): { next: string; urgent: boolean } {
  switch (kind) {
    case 'MORTGAGE':
      if (days < 15) return { next: 'a late fee after the grace period (usually 15 days)', urgent: false };
      if (days < 30) return { next: 'reported to the credit bureaus once 30 days late', urgent: true };
      if (days <= 120) return { next: `foreclosure can't start until it is over 120 days late (${plural(121 - days, 'day')} left)`, urgent: true };
      return { next: 'over 120 days late — the servicer may start foreclosure', urgent: true };
    case 'STUDENT_LOAN':
      if (days < 90) return { next: 'federal loans are reported to the credit bureaus at 90 days late', urgent: days >= 60 };
      if (days < 270) return { next: `federal loans default at 270 days late (${plural(270 - days, 'day')} left)`, urgent: true };
      return { next: 'past 270 days — a federal loan is in default (collections, wage garnishment, tax refunds taken)', urgent: true };
    case 'CREDIT_CARD':
      if (days < 30) return { next: 'a late fee now; reported to the credit bureaus once 30 days late', urgent: days >= 20 };
      if (days < 60) return { next: 'reported late; a penalty interest rate can apply at 60 days late', urgent: true };
      if (days < 180) return { next: `cards are usually charged off at 180 days late (${plural(180 - days, 'day')} left)`, urgent: true };
      return { next: 'past 180 days — the card is usually charged off and sent to collections', urgent: true };
    case 'HOA':
      return { next: 'late fees and interest; left unpaid, the association can record a lien on the property', urgent: days >= 30 };
    case 'TAXES':
      return { next: 'a penalty on each missed installment; left unpaid, the year goes into tax default', urgent: true };
    default:
      if (days < 30) return { next: 'a late fee; reported to the credit bureaus once 30 days late', urgent: days >= 20 };
      return { next: 'reported late; the lender can declare the loan in default', urgent: true };
  }
}

/** The notice's line in a list: the cut-off or pay-by date, or for a debt how late it is and what comes next. */
export function noticeLine(n: ServiceNotice, today = todayISO()): { text: string; urgent: boolean } {
  // Answered by a payment arrangement whose down payment is still due: paying that is what keeps service on.
  const dp = n.arrangement?.downPayment;
  if (n.arrangement && dp) {
    const days = daysBetween(today, dp.due);
    return {
      text: `Payment arrangement made ${fmtDate(n.arrangement.madeOn, 'MMM d')}: pay the ${fmtMoney(dp.amount)} down payment by ${fmtDate(dp.due, 'MMM d')}${days < 0 ? ` — that was ${plural(-days, 'day')} ago` : ''} and service stays on`,
      urgent: days < 0,
    };
  }
  const debt = isDebt(n.accountKind);
  if (n.cutoffDate) {
    const days = daysBetween(today, n.cutoffDate);
    const what = debt ? 'Pay by' : n.kind === 'CANCELLATION' ? 'Coverage ends' : 'Shut-off';
    if (days < 0) return { text: `${debt ? 'Pay-by date' : what === 'Coverage ends' ? 'Coverage end' : 'Shut-off date'} passed ${fmtDate(n.cutoffDate, 'MMM d')} (${plural(-days, 'day')} ago)`, urgent: true };
    if (days === 0) return { text: `${what} today`, urgent: true };
    return { text: `${what} ${fmtDate(n.cutoffDate, 'MMM d')}: in ${plural(days, 'day')}`, urgent: days <= 7 };
  }
  if (debt) {
    const since = n.pastDueSince ?? null;
    if (since) {
      const days = Math.max(0, daysBetween(since, today));
      const { next, urgent } = lateNext(n.accountKind!, days);
      return { text: `${plural(days, 'day')} late · ${next}`, urgent };
    }
    return { text: `Past due as of the notice of ${fmtDate(n.noticeDate, 'MMM d')}`, urgent: false };
  }
  return { text: n.kind === 'CANCELLATION' ? 'no coverage end date stated' : 'no cut-off date stated', urgent: false };
}

/** What it means, in a sentence, for the notice's own page. */
export function noticeMeans(n: ServiceNotice): string | null {
  switch (n.accountKind) {
    case 'MORTGAGE': return 'A missed mortgage payment: a late fee after the grace period, reported to the credit bureaus once 30 days late, and foreclosure can only start after 120 days late. Call the servicer before then if you need a repayment plan or forbearance.';
    case 'STUDENT_LOAN': return 'A missed student loan payment: federal loans are reported once 90 days late and default at 270 days (collections, wage garnishment, tax refunds taken). An income-driven plan or forbearance can stop that — ask the servicer.';
    case 'LOAN': return 'A missed loan payment: a late fee after the grace period, reported to the credit bureaus once 30 days late, and the lender can declare the loan in default (and repossess what secures it).';
    case 'CREDIT_CARD': return 'A missed card payment: a late fee now, reported to the credit bureaus once 30 days late, a penalty interest rate possible at 60 days, and usually charged off at 180 days.';
    case 'HOA': return 'Past-due HOA dues: late fees and interest are added, then collections; left unpaid, the association can record a lien on the property.';
    case 'TAXES': return 'Delinquent property tax: a penalty is added on each missed installment, and a year left unpaid goes into tax default — in time the county can sell the property.';
    case 'INSURANCE': return n.kind === 'CANCELLATION' ? 'The policy ends on the date given unless what is owed is paid by then; a lapse can break a mortgage’s insurance requirement.' : null;
    default: return n.kind === 'DISCONNECTION' ? 'Service is shut off on the date given unless what is owed is paid, or an arrangement is made, before then.' : null;
  }
}
