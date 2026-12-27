/**
 * What a household has to pay, one line per card, personal loan and personal
 * bill: how much, by when, and whether it is late, coming up, on autopay, or
 * an autopay payment nothing on file shows was taken. Personal's Overview is
 * built from these lines. Pure; services/personalOverview.ts gathers them.
 */

/**
 * late    past its due date (and a loan's grace days) with money still owed
 * next    still ahead, or no due date known
 * autopay the issuer or lender takes it on its day
 * check   autopay was due to take it and nothing on file shows it did
 */
export type DueState = 'late' | 'next' | 'autopay' | 'check';

export interface DueItem {
  /** card:<id> (card:<id>:late, missed on an earlier statement), loan:<id>:<YYYY-MM>, bill:<account id>. */
  key: string;
  kind: 'card' | 'loan' | 'bill';
  /** The card, the loan, or the bill's account. */
  id: string;
  memberId: string | null;
  name: string;
  last4: string | null;
  /** A card's: what the amount is. A loan's type or a bill's category, as stored. */
  what: string;
  /** YYYY-MM-DD. */
  due: string | null;
  amount: number;
  /** A card's whole statement balance still open, when it is more than the amount. */
  statementBalance: number | null;
  state: DueState;
  daysLate: number;
  /** The day it reaches 30 days late, when it can be reported to the credit bureaus; null once passed or not near. */
  reportedFrom: string | null;
  /** Nothing newer on file to say whether it was paid: a card's newest statement closed this long ago, or no payment was ever logged on a loan. */
  unsure: { lastStatement: string } | 'no-payments' | null;
  /** Inside a loan's grace days: late after this day. */
  graceEnds: string | null;
  /** The part of a bill carried from earlier ones. */
  pastDue: number;
  /** The account that pays it. */
  fromBankAccountId: string | null;
  /** A loan payment's month (YYYY-MM), a bill's statement: what a logged payment is for. */
  month: string | null;
  statementId: string | null;
  /** Its page in Sollux, and the website it is paid on. */
  href: string;
  payUrl: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const DAY = 86_400_000;
const at = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
export const daysFrom = (from: string, to: string) => Math.round((at(to) - at(from)) / DAY);
export const plusDays = (iso: string, days: number) => new Date(at(iso) + days * DAY).toISOString().slice(0, 10);

/** A new statement comes every month; one this old means at least one since is missing. */
export const STALE_STATEMENT_DAYS = 40;
/** From this many days late the 30-day mark is worth saying. */
const NEAR_30 = 15;

const reported = (due: string, daysLate: number) => (daysLate >= NEAR_30 && daysLate < 30 ? plusDays(due, 30) : null);

export interface DueCard {
  id: string; memberId: string | null; name: string; last4: string | null;
  autopay: string; autopayAmount: number | null; fromBankAccountId: string | null; payUrl: string | null;
  minimumRemaining: number; statementRemaining: number;
  /** The statement gave no minimum and nothing has been paid since: the whole balance is what there is to go by. */
  minimumUnknown: boolean;
  due: string | null; lastStatement: string | null;
  /** Missed on an earlier statement and still owed (cardPastDue). */
  pastDue: { amount: number; since: string } | null;
}

export interface CardBill { closing: string; due: string | null; pastDue: number }
const monthBefore = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return new Date(Date.UTC(y, m - 2, Math.min(d, new Date(Date.UTC(y, m - 1, 0)).getUTCDate()))).toISOString().slice(0, 10); };

/**
 * What the newest statement says is past due and still is, and the due date it was missed on: a new statement comes with
 * a new due date and folds the missed payment into its minimum, so by its due date alone a card a month behind read as
 * due next month. Statements newest first.
 */
export function cardPastDue(statements: CardBill[], payments: { date: string; amount: number }[], paidSinceClose: number): { amount: number; since: string } | null {
  const newest = statements[0];
  const amount = r2((newest?.pastDue ?? 0) - paidSinceClose);
  if (!newest?.due || amount <= 0.01) return null;
  // Each statement's past due is a payment an earlier one asked for by a day before it closed; back to the first not made up since.
  let i = 0;
  const missedAt = (k: number) => statements.findIndex((s, j) => j > k && !!s.due && s.due <= statements[k].closing && daysFrom(s.due, statements[k].closing) <= STALE_STATEMENT_DAYS);
  for (let j = missedAt(i); j > 0 && statements[j].pastDue > 0.01; j = missedAt(i)) {
    const paid = payments.filter(p => p.date > statements[j].closing && p.date <= statements[i].closing).reduce((t, p) => t + p.amount, 0);
    if (paid >= statements[j].pastDue - 0.01) break;
    i = j;
  }
  const missed = missedAt(i);
  const guess = monthBefore(statements[i].due ?? newest.due);
  return { amount, since: missed > 0 ? statements[missed].due! : guess <= statements[i].closing ? guess : statements[i].closing };
}

export function cardDue(c: DueCard, today: string): DueItem[] {
  // Nothing is known to be due until a statement says so.
  if (!c.lastStatement) return [];
  const auto = c.autopay !== 'NONE';
  const least = c.minimumUnknown ? c.statementRemaining : c.minimumRemaining;
  const takes = !auto || c.autopay === 'MINIMUM' ? least
    : c.autopay === 'FIXED' ? Math.max(least, Math.min(c.autopayAmount ?? 0, c.statementRemaining))
    : c.statementRemaining;
  const past = !!c.due && c.due < today;
  const unsure = daysFrom(c.lastStatement, today) > STALE_STATEMENT_DAYS ? { lastStatement: c.lastStatement } : null;
  const base = { kind: 'card' as const, id: c.id, memberId: c.memberId, name: c.name, last4: c.last4, graceEnds: null, pastDue: 0, fromBankAccountId: c.fromBankAccountId, month: null, statementId: null, href: `/personal/cards/${c.id}`, payUrl: c.payUrl };
  const lateBy = (due: string) => { const daysLate = daysFrom(due, today); return { due, daysLate, reportedFrom: reported(due, daysLate) }; };
  const out: DueItem[] = [];
  // Missed on an earlier statement, the newest one's due date still ahead: late now, and the rest is due then.
  const missed = c.pastDue && !past ? Math.min(c.pastDue.amount, takes) : 0;
  if (missed > 0.01) out.push({ ...base, key: `card:${c.id}:late`, what: 'PAST_DUE', amount: r2(missed), statementBalance: null, state: 'late', ...lateBy(c.pastDue!.since), unsure });
  // Past its day only the minimum can be late; the rest of the statement is the owner's choice.
  const amount = r2(past ? least : takes - missed);
  if (amount > 0.01) {
    const state: DueState = past ? (auto && !c.pastDue ? 'check' : 'late') : auto ? 'autopay' : 'next';
    const when = past ? lateBy(c.pastDue?.since ?? c.due!) : { due: c.due, daysLate: 0, reportedFrom: null };
    out.push({
      ...base, key: `card:${c.id}`, what: amount + missed >= c.statementRemaining - 0.01 ? 'STATEMENT' : amount + missed <= least + 0.01 ? 'MINIMUM' : 'FIXED',
      amount, statementBalance: c.statementRemaining > amount + missed + 0.01 ? r2(c.statementRemaining - missed) : null,
      state, ...when, reportedFrom: state === 'late' ? when.reportedFrom : null, unsure: past ? unsure : null,
    });
  }
  return out;
}

export interface DueLoan {
  id: string; memberId: string | null; lender: string; last4: string | null; loanType: string; month: string;
  dueDate: string; graceEnds: string; remaining: number; autopay: boolean; everPaid: boolean;
  fromBankAccountId: string | null; payUrl: string | null;
}

export function loanDue(l: DueLoan, today: string): DueItem | null {
  if (l.remaining <= 0.5) return null;
  const overdue = today > l.dueDate, past = today > l.graceEnds;
  const daysLate = past ? daysFrom(l.dueDate, today) : 0;
  const state: DueState = l.autopay ? (overdue ? 'check' : 'autopay') : past ? 'late' : 'next';
  return {
    key: `loan:${l.id}:${l.month}`, kind: 'loan', id: l.id, memberId: l.memberId, name: l.lender, last4: l.last4, what: l.loanType,
    due: l.dueDate, amount: r2(l.remaining), statementBalance: null, state, daysLate,
    reportedFrom: state === 'late' ? reported(l.dueDate, daysLate) : null,
    unsure: overdue && !l.everPaid ? 'no-payments' : null,
    graceEnds: overdue && !past && !l.autopay ? l.graceEnds : null, pastDue: 0,
    fromBankAccountId: l.fromBankAccountId, month: l.month, statementId: null, href: `/loans/${l.id}`, payUrl: l.payUrl,
  };
}

export interface DueBill {
  accountId: string; propertyId: string; memberId: string | null; provider: string; last4: string | null; category: string;
  amount: number; pastDue: number; due: string | null; statementId: string | null; autopay: boolean;
  fromBankAccountId: string | null; payUrl: string | null;
}

export function billDue(b: DueBill, today: string): DueItem | null {
  if (b.amount <= 0.01) return null;
  const past = !!b.due && b.due < today;
  // Carried from an earlier bill: late already, whatever the newest one's due date.
  const carried = Math.min(b.pastDue, b.amount) > 0.01;
  const state: DueState = b.autopay ? (past ? 'check' : 'autopay') : past || carried ? 'late' : 'next';
  return {
    key: `bill:${b.accountId}`, kind: 'bill', id: b.accountId, memberId: b.memberId, name: b.provider, last4: b.last4, what: b.category,
    due: b.due, amount: r2(b.amount), statementBalance: null, state, daysLate: past ? daysFrom(b.due!, today) : 0,
    reportedFrom: null, unsure: null, graceEnds: null, pastDue: carried ? r2(Math.min(b.pastDue, b.amount)) : 0,
    fromBankAccountId: b.fromBankAccountId, month: null, statementId: b.statementId,
    href: `/properties/${b.propertyId}/utilities/${b.accountId}`, payUrl: b.payUrl,
  };
}

/** The lines Overview lists: everything late or to check, and what is due by `through`; oldest due first, no date last. */
export function dueLines(items: (DueItem | null)[], through: string): DueItem[] {
  return items.filter((i): i is DueItem => !!i && (i.state === 'late' || i.state === 'check' || !i.due || i.due <= through))
    .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || b.amount - a.amount);
}
