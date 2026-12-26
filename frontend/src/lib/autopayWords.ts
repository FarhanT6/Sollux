import type { AutopaySkip } from '../api/client';
import { fmtDate } from './date';
import { fmtMoney } from './money';

/**
 * Why autopay left a bill unrecorded (backend lib/autopay.ts `autopayReview`), in words — one rule for the Autopay…
 * dialog and the account page, which said "Autopay takes it Dec 24" two days after with nothing recorded and no
 * word why.
 */
export function autopaySkipWords(k: AutopaySkip, providerName: string): string {
  switch (k.reason) {
    case 'carried': return k.carriedBy
      ? `${providerName}'s bill of ${fmtDate(k.carriedBy.statementDate, 'MMM d')} still carries it as past due (${fmtMoney(k.carriedBy.pastDue)}), so autopay did not take it — it stays owed until a payment is logged.`
      : `${providerName}'s next bill still carries it as past due, so autopay did not take it — it stays owed until a payment is logged.`;
    case 'marked-unpaid': return 'You marked it unpaid.';
    case 'marked-paid': return 'You marked it paid.';
    case 'removed': return 'The payment autopay recorded for it was deleted.';
    case 'replaced': return 'Sollux set its autopay payment aside for another payment of the same amount, which no longer pays it (deleted, pending or came back since).';
    case 'returned': return 'The payment autopay recorded for it is marked as came back. If it went through, change it to Paid under Payments.';
    case 'no-amount': return 'Sollux has no amount for this bill, so there is nothing to record. Add the amount (Edit on the bill).';
    default: return 'Payments already logged pay it.';
  }
}

/** The reasons "Autopay paid it" can set aside: the owner's own mark, a deleted record, a record set aside. */
export const autopayCanForce = (k: AutopaySkip) => k.reason === 'marked-unpaid' || k.reason === 'removed' || k.reason === 'replaced';
