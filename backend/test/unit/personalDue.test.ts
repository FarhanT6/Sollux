/** What Personal's Overview lists as late, due next, on autopay or to check, and utilization over the cards whose limit is known. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { billDue, cardDue as cardLines, cardPastDue, dueLines, loanDue, type DueBill, type DueCard, type DueLoan } from '../../src/lib/personalDue';
import { cardPosition, portfolio, utilizationOf } from '../../src/services/creditCards';

const today = '2026-12-26';
const card = (over: Partial<DueCard> = {}): DueCard => ({
  id: 'c1', memberId: null, name: 'Travel Visa', last4: '3140', autopay: 'NONE', autopayAmount: null, fromBankAccountId: null, payUrl: null,
  minimumRemaining: 412, statementRemaining: 14206.18, minimumUnknown: false, due: '2026-12-28', lastStatement: '2026-12-03', pastDue: null, ...over,
});
const cardDue = (c: DueCard, t: string) => cardLines(c, t)[0] ?? null;
const loan = (over: Partial<DueLoan> = {}): DueLoan => ({
  id: 'l1', memberId: 'm1', lender: 'Desert Auto Finance', last4: null, loanType: 'AUTO', month: '2026-12', dueDate: '2026-12-20', graceEnds: '2026-12-20',
  remaining: 484.53, autopay: false, everPaid: true, fromBankAccountId: null, payUrl: null, ...over,
});
const bill = (over: Partial<DueBill> = {}): DueBill => ({
  accountId: 'a1', propertyId: 'p1', memberId: null, provider: 'T-Mobile', last4: '0042', category: 'PHONE', amount: 186.4, pastDue: 0,
  due: '2027-01-06', statementId: 's1', autopay: false, fromBankAccountId: null, payUrl: null, ...over,
});

test('a card: its minimum is due next; past its day it is late, and one long past with no statement since may have been paid', () => {
  const next = cardDue(card(), today)!;
  assert.deepEqual([next.state, next.amount, next.what, next.statementBalance, next.daysLate], ['next', 412, 'MINIMUM', 14206.18, 0]);
  // Due today is not late yet.
  assert.equal(cardDue(card({ due: today }), today)!.state, 'next');
  const late = cardDue(card({ due: '2026-12-20', lastStatement: '2026-11-25' }), today)!;
  assert.deepEqual([late.state, late.daysLate, late.reportedFrom, late.unsure], ['late', 6, null, null]);
  assert.equal(cardDue(card({ due: '2026-12-18' }), today)!.reportedFrom, null, '8 days late: not worth saying yet');
  // Over 30 days with no statement since: it may have been paid, and the page says so.
  const old = cardDue(card({ due: '2026-11-12', lastStatement: '2026-10-17' }), today)!;
  assert.deepEqual([old.daysLate, old.reportedFrom, old.unsure], [44, null, { lastStatement: '2026-10-17' }]);
});

test('a payment missed on the statement before is late now, though the new statement has its own due date', () => {
  const bills = [{ closing: '2026-12-03', due: '2026-12-28', pastDue: 206 }, { closing: '2026-11-03', due: '2026-11-28', pastDue: 0 }];
  const pastDue = cardPastDue(bills, [], 0);
  assert.deepEqual(pastDue, { amount: 206, since: '2026-11-28' });
  const [late, next] = cardLines(card({ pastDue }), today);
  assert.deepEqual([late.key, late.state, late.amount, late.daysLate, late.reportedFrom, late.unsure], ['card:c1:late', 'late', 206, 28, '2026-12-28', null]);
  assert.deepEqual([next.key, next.state, next.amount, next.due, next.what, next.statementBalance], ['card:c1', 'next', 206, '2026-12-28', 'MINIMUM', 14000.18]);
  // Autopay does not make up for what the issuer says was missed.
  assert.deepEqual(cardLines(card({ pastDue, autopay: 'STATEMENT_BALANCE' }), today).map(l => [l.state, l.amount]), [['late', 206], ['autopay', 14000.18]]);
  // Once the new due date has gone too, it is one late payment since the first missed one.
  assert.deepEqual(cardLines(card({ pastDue, due: '2026-12-24' }), today).map(l => [l.state, l.amount, l.daysLate]), [['late', 412, 28]]);
  // Paid since the statement closed; in part; two months running; the month before not on file.
  assert.equal(cardPastDue(bills, [], 206), null);
  assert.equal(cardPastDue(bills, [], 100)!.amount, 106);
  assert.equal(cardPastDue([bills[0], { ...bills[1], pastDue: 100 }, { closing: '2026-10-03', due: '2026-10-28', pastDue: 0 }], [], 0)!.since, '2026-10-28');
  assert.equal(cardPastDue([bills[0], { ...bills[1], pastDue: 100 }, { closing: '2026-10-03', due: '2026-10-28', pastDue: 0 }], [{ date: '2026-11-10', amount: 100 }], 0)!.since, '2026-11-28');
  assert.equal(cardPastDue([bills[0]], [], 0)!.since, '2026-11-28');
  // The statement before is not due yet itself: what was missed is the one before that, never a day still ahead.
  assert.equal(cardPastDue([{ closing: '2026-12-03', due: '2027-01-28', pastDue: 35 }, { closing: '2026-11-03', due: '2026-12-28', pastDue: 0 }, { closing: '2026-10-03', due: '2026-11-28', pastDue: 0 }], [], 0)!.since, '2026-11-28');
  assert.equal(cardPastDue([{ closing: '2026-03-05', due: '2026-03-31', pastDue: 50 }], [], 0)!.since, '2026-02-28');
});

test('a card with nothing to pay, or no statement, is not a line; one whose statement gave no minimum asks for its balance', () => {
  assert.equal(cardDue(card({ minimumRemaining: 0 }), today), null);
  assert.equal(cardDue(card({ lastStatement: null }), today), null);
  const none = cardDue(card({ minimumRemaining: 0, minimumUnknown: true, statementRemaining: 90 }), today)!;
  assert.deepEqual([none.amount, none.what], [90, 'STATEMENT']);
});

test('autopay: what it takes, by the kind of autopay; past its day with nothing on file it is to check, not late', () => {
  assert.deepEqual([cardDue(card({ autopay: 'STATEMENT_BALANCE' }), today)!.amount, cardDue(card({ autopay: 'STATEMENT_BALANCE' }), today)!.state], [14206.18, 'autopay']);
  assert.equal(cardDue(card({ autopay: 'MINIMUM' }), today)!.amount, 412);
  assert.equal(cardDue(card({ autopay: 'FIXED', autopayAmount: 1000 }), today)!.amount, 1000);
  assert.equal(cardDue(card({ autopay: 'FIXED', autopayAmount: 100 }), today)!.amount, 412, 'never less than the minimum');
  const past = cardDue(card({ autopay: 'STATEMENT_BALANCE', due: '2026-12-06' }), today)!;
  assert.deepEqual([past.state, past.amount], ['check', 412]);
  // Paid down past the minimum, the rest of the statement is not late.
  assert.equal(cardDue(card({ autopay: 'STATEMENT_BALANCE', due: '2026-12-06', minimumRemaining: 0 }), today), null);
});

test('a loan: late only after its grace days, one never logged says so, autopay is to check', () => {
  assert.deepEqual([loanDue(loan(), today)!.state, loanDue(loan(), today)!.daysLate], ['late', 6]);
  const grace = loanDue(loan({ graceEnds: '2026-12-30' }), today)!;
  assert.deepEqual([grace.state, grace.graceEnds, grace.daysLate], ['next', '2026-12-30', 0]);
  assert.equal(loanDue(loan({ everPaid: false }), today)!.unsure, 'no-payments');
  assert.equal(loanDue(loan({ autopay: true }), today)!.state, 'check');
  assert.equal(loanDue(loan({ autopay: true, dueDate: '2027-01-20', graceEnds: '2027-01-20', month: '2027-01' }), today)!.state, 'autopay');
  assert.equal(loanDue(loan({ remaining: 0 }), today), null);
});

test('a bill carrying a past due is late before its own due date', () => {
  assert.equal(billDue(bill(), today)!.state, 'next');
  const carried = billDue(bill({ pastDue: 60 }), today)!;
  assert.deepEqual([carried.state, carried.pastDue, carried.daysLate], ['late', 60, 0]);
  assert.equal(billDue(bill({ amount: 0 }), today), null);
  assert.equal(billDue(bill({ autopay: true }), today)!.state, 'autopay');
});

test('the lines: late and to check always, the rest up to the day given, oldest due first', () => {
  const lines = dueLines([
    billDue(bill({ due: '2027-02-10' }), today), billDue(bill({ accountId: 'a2', due: null }), today), loanDue(loan(), today), null,
    ...cardLines(card({ due: '2026-11-12' }), today), ...cardLines(card({ id: 'c2' }), today),
  ], '2027-01-25');
  assert.deepEqual(lines.map(l => l.key), ['card:c1', 'loan:l1:2026-12', 'card:c2', 'bill:a2']);
});

test('utilization counts only cards whose limit is on file, on both sides', () => {
  const u = utilizationOf([{ balance: 4500, limit: 10_000 }, { balance: 40_000, limit: null }, { balance: 0, limit: null }]);
  assert.deepEqual(u, { used: 4500, limits: 10_000, utilization: 45, withoutLimit: 1 });
  assert.equal(utilizationOf([{ balance: 40_000, limit: null }]).utilization, null);
  const cards = [{ creditLimit: 10_000, currentBalance: 4500 }, { currentBalance: 40_000 }].map(c => ({ status: 'ACTIVE', position: cardPosition(c) }));
  const p = portfolio(cards);
  assert.deepEqual([p.debt, p.utilization, p.available, p.withoutLimit], [44_500, 45, 5500, 1]);
});

test('a statement with no minimum on file is not "minimum paid" until something is paid', () => {
  const st = { id: 's', closingDate: '2026-12-01', dueDate: '2999-12-28', newBalance: 300, minimumPayment: null };
  assert.equal(cardPosition({ statements: [st] }).statementStatus, 'DUE');
  assert.equal(cardPosition({ statements: [st], payments: [{ date: '2026-12-10', amount: 50 }] }).statementStatus, 'MINIMUM_MET');
});
