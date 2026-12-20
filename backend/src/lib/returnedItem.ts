/**
 * A check the owner deposited that came back unpaid, read from the bank's own words — no model:
 *  - returnedItemLine: a bank feed line for it ("DEPOSITED ITEM RETURNED", "RETURN ITEM CHARGEBACK", "RETURNED DEPOSIT
 *    ITEM") and the bank's fee line for it ("DEPOSITED ITEM RETURNED FEE");
 *  - parseReturnedDepositEmail: the bank's email saying a deposited check was returned — its amount, the account's last
 *    4, the check number, why, the fee and the day.
 * Never the owner's own payment that came back ("your payment of $91.00 was returned unpaid" — a card, a loan: those
 * name no deposit), and never a security deposit paid back.
 * The rules that tie one to a rent payment (sureBounce) are here too, so they are tested without a database.
 */

export type ReturnReason = 'NSF' | 'STOP_PAYMENT' | 'ACCOUNT_CLOSED' | 'OTHER';
export const RETURN_REASON_LABEL: Record<ReturnReason, string> = {
  NSF: 'not enough money in their account',
  STOP_PAYMENT: 'they stopped payment',
  ACCOUNT_CLOSED: 'their account is closed',
  OTHER: 'returned unpaid',
};

const RET = String.raw`ret(?:urn(?:ed)?|d)?`;
const DEP = String.raw`dep(?:osit(?:ed)?)?\.?`;
const ITEM = String.raw`(?:item|check|chk|itm)s?`;
/** Deposit words and returned words, in either order, or a chargeback of a deposit. */
const DEPOSIT_RETURNED = new RegExp([
  String.raw`\b${DEP}\s+${ITEM}\s+${RET}\b`, // DEPOSITED ITEM RETURNED, DEP ITEM RET
  String.raw`\b${RET}\s+${DEP}\s+${ITEM}\b`, // RETURNED DEPOSITED ITEM, RETURN DEP ITEM
  String.raw`\b${RET}\s+(?:item|check|chk)\s+charge\s*back\b`, // RETURN ITEM CHARGEBACK
  String.raw`\bcharge\s*back\s+(?:of\s+)?(?:a\s+)?${DEP}\s+(?:item|check)\b`, // CHARGEBACK DEPOSITED ITEM
  String.raw`\bdeposit(?:ed)?\s+(?:item\s+|check\s+)?(?:was\s+|has\s+been\s+)?returned\b`, // DEPOSIT RETURNED, deposited check was returned
  String.raw`\breturned\s+check\s+deposit(?:ed)?\b`,
].join('|'), 'i');
const FEE = /\bfee\b|\bsvc\s*chg\b|\bservice\s+charge\b/i;
/** Money the owner paid back (a security deposit returned to a tenant), a refund: not a check that bounced. */
const NOT_A_BOUNCE = /\bsecurity\b|\brefund/i;

/** A bank feed line for a deposited check that came back ('RETURN'), or the bank's fee for it ('FEE'). */
export function returnedItemLine(name: string | null | undefined): 'RETURN' | 'FEE' | null {
  const s = String(name ?? '');
  if (!DEPOSIT_RETURNED.test(s) || NOT_A_BOUNCE.test(s)) return null;
  return FEE.test(s) ? 'FEE' : 'RETURN';
}

export function returnReasonOf(text: string): ReturnReason | null {
  if (/\bNSF\b|non[-\s]?sufficient|insufficient\s+funds|not\s+sufficient\s+funds/i.test(text)) return 'NSF';
  if (/stop(?:ped)?\s+payment/i.test(text)) return 'STOP_PAYMENT';
  if (/account\s+(?:is\s+|was\s+|has\s+been\s+)?closed|closed\s+account/i.test(text)) return 'ACCOUNT_CLOSED';
  if (/refer\s+to\s+maker|uncollected|unable\s+to\s+locate|frozen|altered|stale[-\s]dated|unauthorized|forged/i.test(text)) return 'OTHER';
  return null;
}

export interface ReturnedDepositEmail {
  amount: number;
  /** The owner's account it was deposited into, when the email names it. */
  last4: string | null;
  checkNumber: string | null;
  reason: ReturnReason | null;
  /** The bank's fee for it, when the email says. */
  fee: number | null;
  /** YYYY-MM-DD */
  on: string;
  detail: string;
}

const EMAIL_SAYS = [
  DEPOSIT_RETURNED,
  /check(?:s)?\s+(?:that\s+)?you\s+deposited[\s\S]{0,100}?\b(?:returned|not\s+(?:be\s+)?paid|unpaid|bounced)\b/i,
  /deposited\s+(?:check|item)s?[\s\S]{0,80}?\b(?:returned|unpaid|bounced)\b/i,
  /\breturned\s+(?:deposited\s+)?(?:check|item)\s+notice\b/i,
];

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');
/** The day in the home time zone (an email at 6 pm Pacific is that day, not tomorrow in UTC). */
export function homeDay(d: Date, tz = 'America/Los_Angeles'): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function dateIn(s: string): string | null {
  let m = /\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/.exec(s);
  if (m) {
    const y = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return `${y}-${pad(mo)}-${pad(d)}`;
  }
  m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(s);
  if (m) return `${m[3]}-${pad(MONTHS.indexOf(m[1].toLowerCase()) + 1)}-${pad(Number(m[2]))}`;
  return null;
}

const toNum = (s: string) => Number(s.replace(/,/g, ''));

/** The bank's email that a check the owner deposited came back. null for anything else. */
export function parseReturnedDepositEmail(from: string, subject: string, text: string, receivedAt: Date | null): ReturnedDepositEmail | null {
  const body = String(text ?? '').replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
  const all = `${subject ?? ''}\n${body}`;
  if (!EMAIL_SAYS.some(r => r.test(all))) return null;
  if (/security\s+deposit/i.test(all)) return null;
  // The amounts it gives, each with the words just before it: the fee and balances are told apart by those words.
  const amounts: { n: number; before: string; after: string }[] = [];
  for (const m of all.matchAll(/\$\s?([\d,]+\.\d{2})/g)) {
    const at = m.index ?? 0;
    amounts.push({ n: toNum(m[1]), before: all.slice(Math.max(0, at - 50), at).toLowerCase(), after: all.slice(at + m[0].length, at + m[0].length + 45).toLowerCase() });
  }
  const isFee = (a: (typeof amounts)[number]) => /fee|charge\s*(?:of|:)?\s*$/.test(a.before.slice(-25)) || /^\s*(?:[a-z]+\s+){0,4}fee\b/.test(a.after);
  const isBalance = (a: (typeof amounts)[number]) => /balance|available|limit/.test(a.before.slice(-30));
  const checkAmt = amounts.find(a => !isFee(a) && !isBalance(a) && /amount|for|of|check|item|deposit/.test(a.before.slice(-30)))
    ?? amounts.find(a => !isFee(a) && !isBalance(a));
  if (!checkAmt || !(checkAmt.n > 0)) return null;
  const fee = amounts.find(a => a !== checkAmt && isFee(a))?.n ?? null;
  const last4 = /(?:account|acct|checking|savings)[^\d\n]{0,40}?(?:ending\s+(?:in\s+)?|x{2,}|\*{1,}|…|\.{3}|#\s*|-)\s*(\d{4})\b/i.exec(all)?.[1] ?? null;
  const checkNumber = /\b(?:check|item)\s*(?:#|no\.?|number)\s*:?\s*(\d{2,8})\b/i.exec(all)?.[1] ?? null;
  const returnedPart = /returned[\s\S]{0,80}/i.exec(body)?.[0] ?? '';
  const on = dateIn(returnedPart) ?? (receivedAt ? homeDay(receivedAt) : homeDay(new Date()));
  return {
    amount: Math.round(checkAmt.n * 100) / 100, last4, checkNumber, reason: returnReasonOf(all), fee,
    on, detail: (subject || 'Deposited item returned').slice(0, 200),
  };
}

/** A rent check (or a check paid as several rent payments: this month and next) a returned item could be. */
export interface BounceCandidate {
  paymentIds: string[];
  leaseId: string;
  amount: number;
  /** YYYY-MM-DD the money came in (deposited, else paid). */
  paidDate: string;
  bankAccountId: string | null;
  /** Check numbers its notes give ("check #1205"). */
  checkNumbers: string[];
}

/** A check number in a payment's notes: "check #1205", "chk 1205", "#1205". */
export function checkNumbersIn(notes: string | null | undefined): string[] {
  const out: string[] = [];
  for (const m of String(notes ?? '').matchAll(/(?:check|chk|ck)\s*(?:#|no\.?|number)?\s*(\d{3,8})\b|#\s*(\d{3,8})\b/gi)) out.push(m[1] ?? m[2]);
  return out;
}

/**
 * The one rent check a returned item surely is, else null: the check number it names picks one, or only one check
 * of exactly that amount came into that account in the 60 days before. A check whose account was never recorded is a
 * candidate but never sure on amount alone.
 */
export function sureBounce(ret: { amount: number; bankAccountId: string | null; checkNumber: string | null }, cands: BounceCandidate[]): BounceCandidate | null {
  const same = cands.filter(c => Math.abs(c.amount - ret.amount) < 0.005);
  if (ret.checkNumber) {
    const byNumber = same.filter(c => c.checkNumbers.includes(ret.checkNumber!));
    if (byNumber.length === 1) return byNumber[0];
  }
  if (same.length !== 1) return null;
  const c = same[0];
  return ret.bankAccountId && c.bankAccountId === ret.bankAccountId ? c : null;
}
