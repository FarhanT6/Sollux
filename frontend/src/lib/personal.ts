/**
 * What Personal's Overview says: its headline, the words on each payment, and
 * each person's part. Pure; pages/PersonalPage.tsx and its components draw it.
 */
import type { PersonalCardT, PersonalDueT, PersonalLoanT, PersonalOverviewT } from '../api/client';
import { CATEGORY_LABELS, LOAN_TYPE_LABELS } from '../types';
import { fmtDate } from './date';
import { fmtMoney } from './money';

const WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
/** "Four" at the start of a sentence; figures from ten. */
export const countWord = (n: number) => WORDS[n] ?? String(n);
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const sum = (xs: { amount: number }[]) => Math.round(xs.reduce((t, x) => t + x.amount, 0) * 100) / 100;
const day = (iso: string) => fmtDate(iso, 'MMM d');

/** Whose: 'me' is the owner's own (no member), else a member's id; undefined is everyone's. */
export const isTheirs = (x: { memberId: string | null }, person?: string) => !person || (person === 'me' ? !x.memberId : x.memberId === person);

/** One person's part of the overview; the home the owner lives in is with the owner's own. */
export function partOf(o: PersonalOverviewT, person?: string): PersonalOverviewT {
  const mine = <T extends { memberId: string | null }>(xs: T[]) => xs.filter(x => isTheirs(x, person));
  return { ...o, due: mine(o.due), cards: mine(o.cards), loans: mine(o.loans), bills: mine(o.bills), banks: mine(o.banks), homes: !person || person === 'me' ? o.homes : [] };
}

/**
 * The payments in the order they are dealt with: late for certain; to check (it may be paid: autopay was due to take it, or
 * nothing newer is on file to say); and still ahead.
 */
export function groupDue(due: PersonalDueT[]) {
  const check = due.filter(d => d.state === 'check' || (d.state === 'late' && d.unsure));
  return { late: due.filter(d => d.state === 'late' && !d.unsure), check, next: due.filter(d => d.state === 'next' || d.state === 'autopay') };
}

/** "Four payments are late. $812.00 brings them current. $974.34 more is due by Jan 28, and autopay takes $5,644.37." */
export function headline(due: PersonalDueT[], through: string): string {
  const { late, check, next } = groupDue(due);
  const out: string[] = [];
  if (late.length) out.push(`${countWord(late.length)} payment${late.length === 1 ? ' is' : 's are'} late. ${fmtMoney(sum(late))} brings ${late.length === 1 ? 'it' : 'them'} current.`);
  else if (!check.length) out.push('Nothing is late.');
  if (check.length) out.push(`${countWord(check.length)}${late.length ? ' more' : ''} may already be paid: check ${check.length === 1 ? 'it' : 'them'}.`);
  const yours = next.filter(d => d.state === 'next'), auto = next.filter(d => d.state === 'autopay');
  const by = day(through);
  if (yours.length && auto.length) out.push(`${fmtMoney(sum(yours))}${late.length ? ' more' : ''} is due by ${by}, and autopay takes ${fmtMoney(sum(auto))}.`);
  else if (yours.length) out.push(`${fmtMoney(sum(yours))}${late.length ? ' more' : ''} is due by ${by}.`);
  else if (auto.length) out.push(`Autopay takes ${fmtMoney(sum(auto))} by ${by}.`);
  else out.push(`Nothing ${late.length || check.length ? 'else ' : ''}is due by ${by}.`);
  return out.join(' ');
}

export const nameOf = (d: { name: string; last4: string | null }) => `${d.name}${d.last4 && !d.name.includes(d.last4) ? ` ••${d.last4}` : ''}`;

/** "Auto loan", "Mortgage", "Installment Plan". */
export function loanKind(type: string): string {
  const t = LOAN_TYPE_LABELS[type] ?? 'Loan';
  return /loan|plan|heloc|mortgage/i.test(t) ? t : `${t} loan`;
}

/** What the amount is: "Minimum of a $14,206.18 statement", "Full statement", "Auto loan", "Phone bill". */
export function whatFor(d: PersonalDueT): string {
  if (d.kind === 'loan') return loanKind(d.what);
  if (d.kind === 'bill') return `${(CATEGORY_LABELS as Record<string, string>)[d.what] ?? 'Bill'}${d.what === 'OTHER' ? '' : ' bill'}`;
  if (d.what === 'STATEMENT') return 'Full statement';
  if (d.what === 'PAST_DUE') return 'Missed on the statement before';
  return `${d.what === 'MINIMUM' ? 'Minimum' : 'Set amount'}${d.statementBalance != null ? ` of a ${fmtMoney(d.statementBalance)} statement` : ''}`;
}

/** When it was or is due: "28 days late", "Past due", "Jan 6", "No due date". */
export function whenWords(d: PersonalDueT): string {
  if (d.state === 'late' && !d.unsure) return d.daysLate > 0 ? `${plural(d.daysLate, 'day')} late` : 'Past due';
  return d.due ? day(d.due) : 'No due date';
}

/** What else to know about it, or null. */
export function noteOf(d: PersonalDueT, today: string): string | null {
  const lastStatement = d.unsure && d.unsure !== 'no-payments' ? day(d.unsure.lastStatement) : null;
  if (d.state === 'check') return `Autopay was due to take it. ${lastStatement ? `No statement since ${lastStatement} to show it did.` : 'Nothing on file shows it did.'}`;
  if (lastStatement) return `No statement since ${lastStatement}, so it may be paid.`;
  if (d.unsure === 'no-payments') return 'No payment has been logged on this loan, so it may be paid.';
  if (d.reportedFrom) {
    const left = Math.round((Date.parse(d.reportedFrom) - Date.parse(today)) / 86_400_000);
    return `Reaches 30 days ${left <= 1 ? 'tomorrow' : left < 7 ? `on ${fmtDate(d.reportedFrom, 'EEEE')}` : `on ${day(d.reportedFrom)}`}, then it can go on a credit report.`;
  }
  if (d.state === 'late' && d.kind !== 'bill' && d.daysLate >= 30) return 'Past 30 days, so it can already be on a credit report.';
  if (d.pastDue > 0) return `${d.pastDue >= d.amount - 0.01 ? 'All' : fmtMoney(d.pastDue)} of it is from an earlier bill.`;
  if (d.graceEnds) return `Late after ${day(d.graceEnds)}.`;
  return null;
}

/** Autopay pays these off each month, so what they show is not debt being carried. */
export const clearsMonthly = (autopay: string) => autopay === 'STATEMENT_BALANCE' || autopay === 'FULL_BALANCE';

/** Where extra money saves the most: the balance carried at the highest rate, and whether that is the highest of several. */
export function costliest(cards: PersonalCardT[], loans: PersonalLoanT[]): { kind: 'card' | 'loan'; id: string; name: string; rate: number; monthly: number; ofSeveral: boolean } | null {
  const all = [
    ...cards.filter(c => c.balance > 0 && (c.apr ?? 0) > 0 && !clearsMonthly(c.autopay)).map(c => ({ kind: 'card' as const, id: c.id, name: nameOf(c), rate: c.apr!, balance: c.balance })),
    ...loans.filter(l => (l.balance ?? 0) > 0 && (l.rate ?? 0) > 0).map(l => ({ kind: 'loan' as const, id: l.id, name: l.lender, rate: l.rate!, balance: l.balance! })),
  ].sort((a, b) => b.rate - a.rate || b.balance - a.balance);
  const top = all[0];
  return top ? { kind: top.kind, id: top.id, name: top.name, rate: top.rate, monthly: Math.round(top.balance * top.rate / 12) / 100, ofSeveral: all.length > 1 } : null;
}

/** What is missing from the cards: a limit (how much of it is used can't be said), a first statement (nor what is due). */
export function gapsOf(cards: PersonalCardT[]) {
  const noLimit = cards.filter(c => c.limit == null), noStatement = cards.filter(c => !c.hasStatement);
  return { noLimit, noStatement, count: noLimit.length + noStatement.length };
}

export const owedBy = (o: Pick<PersonalOverviewT, 'cards' | 'loans'>) =>
  Math.round((o.cards.reduce((t, c) => t + Math.max(0, c.balance), 0) + o.loans.reduce((t, l) => t + Math.max(0, l.balance ?? 0), 0)) * 100) / 100;
