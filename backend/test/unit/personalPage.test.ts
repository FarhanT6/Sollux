/** What Personal's Overview says about the payments, whose they are, and where extra money goes first (frontend lib/personal). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costliest, gapsOf, groupDue, headline, noteOf, owedBy, partOf, whatFor, whenWords } from '../../../frontend/src/lib/personal';

const today = '2026-12-26', through = '2027-01-25';
const d = (over: object = {}): any => ({
  key: 'card:1', kind: 'card', id: '1', memberId: null, name: 'Travel Visa', last4: '3140', what: 'MINIMUM', due: '2026-11-28', amount: 412, statementBalance: 14206.18,
  state: 'late', daysLate: 28, reportedFrom: '2026-12-28', unsure: null, graceEnds: null, pastDue: 0, fromBankAccountId: null, month: null, statementId: null, href: '', payUrl: null, ...over,
});

test('the headline counts what is late for certain, what may be paid, and what is still ahead', () => {
  const next = d({ state: 'next', due: '2027-01-06', amount: 100, daysLate: 0 }), auto = d({ state: 'autopay', due: '2027-01-17', amount: 900.5, daysLate: 0 });
  assert.equal(headline([d(), d({ amount: 100 }), next, auto], through), 'Two payments are late. $512.00 brings them current. $100.00 more is due by Jan 25, and autopay takes $900.50.');
  assert.equal(headline([d(), d({ unsure: { lastStatement: '2026-10-17' } })], through), 'One payment is late. $412.00 brings it current. One more may already be paid: check it. Nothing else is due by Jan 25.');
  assert.equal(headline([auto], through), 'Nothing is late. Autopay takes $900.50 by Jan 25.');
  assert.equal(headline([], through), 'Nothing is late. Nothing is due by Jan 25.');
  assert.equal(headline([d({ state: 'check' })], through), 'One may already be paid: check it. Nothing else is due by Jan 25.');
});

test('one nothing newer is on file for is to check, never late for certain', () => {
  const g = groupDue([d(), d({ unsure: 'no-payments' }), d({ state: 'check' }), d({ state: 'next' })]);
  assert.deepEqual([g.late.length, g.check.length, g.next.length], [1, 2, 1]);
});

test('the words on a payment', () => {
  assert.equal(whenWords(d()), '28 days late');
  assert.equal(whenWords(d({ daysLate: 1 })), '1 day late');
  assert.equal(whenWords(d({ daysLate: 0 })), 'Past due');
  assert.equal(whenWords(d({ unsure: 'no-payments' })), 'Nov 28');
  assert.equal(whatFor(d()), 'Minimum of a $14,206.18 statement');
  assert.equal(whatFor(d({ kind: 'loan', what: 'AUTO' })), 'Auto loan');
  assert.equal(whatFor(d({ kind: 'bill', what: 'PHONE' })), 'Phone bill');
  assert.equal(noteOf(d(), today), 'Reaches 30 days on Monday, then it can go on a credit report.');
  assert.equal(noteOf(d({ reportedFrom: '2026-12-27' }), today), 'Reaches 30 days tomorrow, then it can go on a credit report.');
  assert.equal(noteOf(d({ daysLate: 34, reportedFrom: null }), today), 'Past 30 days, so it can already be on a credit report.');
  assert.equal(noteOf(d({ unsure: { lastStatement: '2026-10-17' }, reportedFrom: null }), today), 'No statement since Oct 17, so it may be paid.');
  assert.equal(noteOf(d({ kind: 'bill', pastDue: 60, daysLate: 0, reportedFrom: null }), today), '$60.00 of it is from an earlier bill.');
});

const card = (over: object = {}): any => ({ id: 'c', memberId: null, name: 'Card', last4: null, status: 'ACTIVE', autopay: 'NONE', balance: 100, limit: 1000, utilization: 10, apr: 20, monthlyInterest: 1, hasStatement: true, ...over });
const loan = (over: object = {}): any => ({ id: 'l', memberId: null, lender: 'Auto Finance', last4: null, loanType: 'AUTO', balance: 5000, rate: 7, monthly: 200, href: '', ...over });

test('extra money goes to the highest rate carried, not a card autopay clears', () => {
  const c = costliest([card({ id: 'a', apr: 24 }), card({ id: 'b', apr: 29.99, balance: 1200 }), card({ id: 'z', apr: 35, autopay: 'STATEMENT_BALANCE' })], [loan()])!;
  assert.deepEqual([c.id, c.rate, c.monthly, c.ofSeveral], ['b', 29.99, 29.99, true]);
  assert.equal(costliest([], [loan()])!.ofSeveral, false);
  assert.equal(costliest([card({ apr: null })], []), null);
});

test('each person has their own part; the owner has the home; gaps and what is owed', () => {
  const o: any = { today, through, due: [d(), d({ memberId: 'm' })], cards: [card(), card({ memberId: 'm', limit: null, hasStatement: false })], loans: [loan({ memberId: 'm' })], bills: [], banks: [], accounts: [], banksNotMarked: 0, homes: [{ id: 'h' }] };
  assert.deepEqual([partOf(o, 'me').cards.length, partOf(o, 'me').homes.length, partOf(o, 'm').due.length, partOf(o, 'm').homes.length, partOf(o).cards.length], [1, 1, 1, 0, 2]);
  assert.deepEqual([gapsOf(o.cards).count, gapsOf([card()]).count], [2, 0]);
  assert.equal(owedBy(partOf(o, 'm')), 5100);
});
