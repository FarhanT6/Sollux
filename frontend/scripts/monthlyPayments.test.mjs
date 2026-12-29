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

import {calendar} from '../src/lib/personalCalendar.ts';
const labels = new Map([['x','First'],['y','Second']]);
const cycle = {id:'s',closingDate:'2026-11-22',dueDate:'2026-12-28',minimumPayment:100,fromEmail:false,interestCharged:21};
const plan = {cards:[
  {id:'x',statements:[cycle],payments:[payment(200,'2026-11-30'),payment(-10)]},
  {id:'y',statements:[cycle],payments:[payment(20),{...payment(50),pending:true},payment(40,'2026-12-29')]}
],loans:[],bills:[]};
test('early payments apply per card without shifting recorded cash flow',()=>{
  const r=calendar(plan,labels,'2026-12',today,false);
  assert.equal(r.cardLeft,8000);
  assert.equal(r.now.paid,1000);
  assert.equal(r.previous.paid,20000);
  assert.equal(r.previous.interest,4200);
  assert.deepEqual(r.cash,[8000,8000,8000]);
});
test('upcoming loan period, linked bill, installment and cross-year forecasts',()=>{
  const loan={lender:'Lender',monthlyPayment:120,dueDay:5,loanPayments:[{periodDate:'2027-01-01',date:today,status:'PAID',amount:20}]};
  const bill={id:'b',providerName:'Phone',payments:[],statements:[{dueDate:'2026-12-30',amountDue:60,amountPaid:10}]};
  const r=calendar({cards:[],loans:[loan,{...loan,utilityAccountId:'b'}],bills:[bill]},labels,'2026-12',today,true);
  assert.deepEqual(r.cash,[5000,15000,15000]);
  assert.equal(r.otherPaid,2000);
  assert.equal(r.left,17000);
});
test('one payment cannot cover successive cycles or a missed prior deadline',()=>{
  const z={...cycle,id:'next',closingDate:'2026-12-29',dueDate:'2027-01-20'};
  const r=calendar({...plan,cards:[{id:'x',statements:[cycle,z],payments:[payment(100,'2026-12-30')]}]},labels,'2026-12','2026-12-31',false);
  assert.equal(r.cardLeft,10000);
  assert.equal(r.cash[2],0);
});

test('stale statement links do not hide payments within a cycle',()=>{
  const c={id:'x',statements:[cycle,{...cycle,id:'later',closingDate:'2026-12-29',dueDate:'2027-01-22'}],
    payments:[{...payment(100,'2026-12-07'),statementId:'later',postedStatementId:'later'},payment(25,'2026-12-31')]};
  const r=calendar({...plan,cards:[c]},labels,'2026-12',today,false);
  assert.equal(r.cardLeft,0);
  assert.equal(r.scheduled.length,1);
  assert.equal(r.upcoming.length,1);
  assert.equal(r.cash[2],10000);
});
