/** Which account a bill payment came from (lib/paidFrom.ts), and the weeks, months and years it is looked at by (frontend lib/paidFrom.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findAccounts, joinSplits, mergeSources, type PaidRow } from '../../src/lib/paidFrom';
import type { BankLineIn } from '../../src/lib/bankTrail';

const row = (id: string, o: Partial<PaidRow> = {}): PaidRow => ({ id, splitGroupId: null, date: '2026-12-10', amount: 84.13, fee: 0, method: 'ONLINE', confirmation: null, company: 'City of Oceanside', group: 'Utilities', utilityAccountId: 'u1', accountId: null, accountBy: null, ...o });
const line = (id: string, accountId: string, date: string, amount: number, name: string, o: Partial<BankLineIn> = {}): BankLineIn => ({ id, accountId, date, amount, out: true, name, merchant: null, category: null, detailed: null, check: null, ownerKind: null, ownerNote: null, notRefs: [], ...o });
const known = { bills: [{ name: 'City of Oceanside', group: 'Utilities', kind: 'regular' as const, what: 'City of Oceanside' }, { name: 'SDG&E', group: 'Utilities', kind: 'regular' as const, what: 'SDG&E' }], lenders: [], places: ['Oceanside'] };
const find = (rows: PaidRow[], lines: BankLineIn[]) => Object.fromEntries([...findAccounts(joinSplits(rows), lines, known)].map(([k, l]) => [k, l.accountId]));

test('a payment is the line of its amount that names the company, days after it', () => {
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-12', 84.13, 'CITY OF OCEANSIDE UTILITY PMT')]), { 'payment:a': 'chk' });
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-12', 84.13, 'SDGE PAYMENT')]), {}, 'another company of the owner’s');
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-30', 84.13, 'CITY OF OCEANSIDE UTILITY PMT')]), {}, 'weeks after');
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-12', 84.12, 'CITY OF OCEANSIDE UTILITY PMT')]), {}, 'a cent off');
});

test('a card charge with its fee in it, or the fee charged apart', () => {
  assert.deepEqual(find([row('a', { fee: 2.95, method: 'Card' })], [line('l1', 'visa', '2026-12-10', 87.08, 'CITY OF OCEANSIDE OCEANSIDE CA')]), { 'payment:a': 'visa' });
  assert.deepEqual(find([row('a', { fee: 2.95, method: 'Card' })], [line('l1', 'visa', '2026-12-10', 84.13, 'CITY OF OCEANSIDE OCEANSIDE CA'), line('l2', 'visa', '2026-12-10', 2.95, 'PAYMENT PROCESSOR FEE')]), { 'payment:a': 'visa' });
});

test('one payment split over bills left the account as one', () => {
  const parts = [row('a', { splitGroupId: 'g', amount: 50 }), row('b', { splitGroupId: 'g', amount: 34.13 })];
  assert.deepEqual(find(parts, [line('l1', 'chk', '2026-12-11', 84.13, 'CITY OF OCEANSIDE UTILITY PMT')]), { 'paysplit:g': 'chk' });
});

test('a line that does not name the company: only a telling amount, near it, and nothing said of it', () => {
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-12', 84.13, 'WEB PMT 8841 PPD ID: 99')]), { 'payment:a': 'chk' });
  assert.deepEqual(find([row('a', { amount: 100 })], [line('l1', 'chk', '2026-12-12', 100, 'WEB PMT 8841 PPD ID: 99')]), {}, 'a round amount');
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-12', 84.13, 'SHELL OIL 5744', { merchant: 'Shell' })]), {}, 'gas is gas');
  assert.deepEqual(find([row('a')], [line('l1', 'chk', '2026-12-12', 84.13, 'WEB PMT 8841 PPD ID: 99', { ownerKind: 'Groceries' })]), {}, 'the owner said what it was');
});

test('on either of two accounts: left for the owner; a payment whose account is known takes its own line first', () => {
  const two = [line('l1', 'chk', '2026-12-12', 84.13, 'CITY OF OCEANSIDE'), line('l2', 'sav', '2026-12-11', 84.13, 'CITY OF OCEANSIDE')];
  assert.deepEqual(find([row('a')], two), {});
  assert.deepEqual(find([row('a'), row('b', { accountId: 'chk', date: '2026-12-11' })], two), { 'payment:a': 'sav', 'payment:b': 'chk' });
});

test('a check is found by its number, weeks later', () => {
  const p = row('a', { amount: 200, method: 'Check', confirmation: '#1042' });
  assert.deepEqual(find([p], [line('l1', 'chk', '2027-01-04', 200, 'CHECK 1042', { check: '1042' }), line('l2', 'sav', '2026-12-20', 200, 'CHECK 88', { check: '88' })]), { 'payment:a': 'chk' });
});

test('an account typed in by hand and then connected is one', () => {
  const s = (id: string, o = {}) => ({ id, name: 'Everyday Checking', nickname: null, last4: '1234', bank: 'Chase', type: 'CHECKING', connected: false, used: 0, ...o });
  const m = mergeSources([s('hand', { used: 9 }), s('bank', { connected: true, name: 'TOTAL CHECKING' }), s('card', { type: 'CREDIT_CARD' }), s('other', { bank: 'Capital One', name: '360 Checking' }), s('none', { last4: null })]);
  assert.deepEqual(Object.fromEntries(m), { hand: 'bank', bank: 'bank', card: 'card', other: 'other', none: 'none' });
});

test('a week, a month and a year, stepped back and on, and how each is said', async () => {
  const { spanAt, stepSpan, spanLabel, spanFrom, spanParams, grouped } = await import('../../../frontend/src/lib/paidFrom');
  const today = '2026-12-29';
  const week = spanAt('week', today);
  assert.deepEqual(week, { kind: 'week', from: '2026-12-27', to: '2027-01-02' });
  assert.deepEqual([spanLabel(week, today), spanLabel(stepSpan(week, -1), today), spanLabel(stepSpan(stepSpan(week, -1), -1), today)], ['This week', 'Last week', 'Dec 13 – 19']);
  const month = spanAt('month', today);
  assert.deepEqual(stepSpan(month, 1), { kind: 'month', from: '2027-01-01', to: '2027-01-31' });
  assert.deepEqual(stepSpan(spanAt('month', '2026-03-31'), -1), { kind: 'month', from: '2026-02-01', to: '2026-02-28' });
  assert.equal(spanLabel(month, today), 'December 2026');
  assert.equal(spanLabel(stepSpan(spanAt('year', today), -1), today), '2025');
  assert.deepEqual(spanAt('recent', today), { kind: 'recent', from: '2026-11-30', to: '2026-12-29' });
  for (const s of [week, stepSpan(month, -1), spanAt('year', '2025-06-01'), { kind: 'dates' as const, from: '2026-01-05', to: '2026-02-03' }]) {
    const q = spanParams(s, today);
    assert.deepEqual(spanFrom(k => q[k] ?? null, today), s, 'the address brings the same days back');
  }
  const rows = [{ date: '2026-12-01' }, { date: '2026-12-08' }, { date: '2026-12-12' }];
  assert.deepEqual(grouped(rows, month, today).map(g => [g.label, g.rows.length]), [['Dec 6 – 12', 2], ['Dec 1 – 5', 1]]);
  assert.deepEqual(grouped(rows, spanAt('year', today), today).map(g => g.label), ['December 2026']);
  assert.deepEqual(grouped([{ date: '2026-12-28' }], week, today).map(g => g.label), ['Monday, Dec 28']);
});
