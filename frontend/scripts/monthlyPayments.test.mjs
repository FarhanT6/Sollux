// Run from frontend with Node 22.18+ : node --test scripts/monthlyPayments.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, shiftMonth } from '../src/lib/monthlyPayments.ts';

const today = '2026-12-28';
const payment = (amount, date = today) => ({ date, amount });
const cards = [
  { id: 'a', statements: [{ minimumPayment: '35.10', dueDate: '2026-12-15' }],
    payments: [payment('20.10'), payment('40.20'), payment(-10), payment(100, '2026-12-29')] },
  { id: 'b', statements: [{ minimumPayment: 0, dueDate: '2026-12-03' }], payments: [] },
  { id: 'c', statements: [], payments: [payment(5)] },
  { id: 'd', statements: [{ minimumPayment: null }, { minimumPayment: '45.01' }], payments: [] },
];
test('calendar navigation crosses December and leap February', () => {
  assert.equal(shiftMonth('2026-12', 1), '2027-01');
  assert.equal(shiftMonth('2024-03', -1), '2024-02');
});
test('recorded payments, reversals and future entries stay separate', () => {
  const s = summarize(cards, null, today);
  assert.deepEqual([s.minimum, s.gross, s.reversed, s.net, s.count, s.future], [8011, 6530, 1000, 5530, 3, 1]);
  assert.equal(s.unknown, 2);
});
test('custom selection includes a real zero and excludes other cards', () => {
  const s = summarize(cards, ['a','b'], today);
  assert.equal(s.rows[0].due, 0);
  assert.deepEqual([s.minimum, s.net, s.unknown], [3510, 5030, 0]);
  assert.equal(summarize(cards, [], today).rows.length, 0);
});
test('a missing statement does not discard payments or imply a zero minimum', () => {
  const s = summarize(cards, ['c'], today);
  assert.equal(s.rows[0].due, null);
  assert.equal(s.net, 500);
});

test('one minimum per due date, prefer full statement and exclude pending', () => {
  const email = {dueDate: '2026-12-01', minimumPayment: 45, fromEmail: true};
  const card = { id:'x', statements:[email, email, {...email, fromEmail:false, minimumPayment:35}], payments:[{...payment(25),pending:true}] };
  const s = summarize([card], null, today);
  assert.deepEqual([s.minimum,s.net,s.pending],[3500,0,1]);
  assert.equal(summarize([{...card, statements:[email,email]}],null,today).minimum,4500);
  assert.equal(summarize([{...card, statements:[email,{...email,minimumPayment:50}]}],null,today).unknown,1);
});
