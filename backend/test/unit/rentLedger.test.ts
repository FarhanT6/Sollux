/**
 * A tenant's rent ledger: charges and payments in date order with the balance after each, walked back from today's
 * balance so it agrees with the payment history. Made-up lease, names and amounts (the shape of an owner's own
 * spreadsheet ledger: a 3-day notice, rent on the 1st, a late fee on the 6th, several payments a month).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRentLedger, rentLedgerCsv, recordsBegin, type LedgerPaymentIn, type LedgerChargeIn } from '../../src/lib/rentLedger';
import { pastDueAfterPayments, type LedgerLease } from '../../src/lib/pastDueLedger';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
let n = 0;
const pay = (paid: string, amount: number, extra: Partial<LedgerPaymentIn> = {}): LedgerPaymentIn => ({
  id: `p${++n}`, amount, appliedToArrears: 0, periodDate: d(`${paid.slice(0, 7)}-01`), paidDate: d(paid), status: 'RECEIVED',
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)), method: 'ZELLE', ...extra,
});
const fee = (month: string): LedgerChargeIn => ({ id: `fee-${month}`, amount: 95, periodDate: d(`${month}-01`), kind: 'LATE_FEE' });

// $1,900 due the 1st, a $95 late fee the 6th; back rent rolled in through November.
const lease: LedgerLease & { status: string } = {
  rentAmount: 1900, startDate: d('2026-01-01'), rentDueDay: 1, lateFeeGraceDays: 4,
  arrearsBalance: 1095, arrearsCaughtUpThrough: d('2026-11-01'), status: 'ACTIVE',
};
const payments: LedgerPaymentIn[] = [
  pay('2026-08-01', 500, { notes: 'from J. Rivera' }), pay('2026-08-01', 400), pay('2026-08-02', 75), pay('2026-08-04', 150),
  pay('2026-08-26', 180), pay('2026-08-28', 1950, { method: 'CHECK', notes: 'from a community fund' }),
  pay('2026-09-03', 450), pay('2026-09-03', 300, { method: 'CASH_APP' }), pay('2026-09-08', 480), pay('2026-09-14', 350), pay('2026-09-26', 420),
  pay('2026-10-06', 1100), pay('2026-10-17', 90), pay('2026-10-21', 380), pay('2026-10-27', 260), pay('2026-10-28', 240), pay('2026-10-31', 560),
  pay('2026-11-09', 700), pay('2026-11-13', 250),
  pay('2026-12-03', 750), pay('2026-12-11', 220), pay('2026-12-13', 90),
];
const charges = ['2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map(fee);
const notices = [{ id: 'n1', noticeDate: d('2026-07-29'), totalDue: 1950 }];
const base = { lease, payments, charges, changes: [], notices, today: '2026-12-16' };

test('starts where the records do, with what was owed before as the balance forward', () => {
  const l = buildRentLedger(base);
  assert.equal(l.recordsFrom, '2026-07-29'); // the notice, not the January move-in
  assert.equal(l.from, '2026-07-29');
  assert.equal(l.balanceForward, 1950); // what the notice demanded: June's $50 and July's rent
  const july = buildRentLedger({ ...base, from: '2026-07-01' });
  assert.equal(july.balanceForward, 50);
  assert.equal(july.rows.find(r => r.id === 'rent:2026-07')?.balance, 1950);
  const notice = l.rows.find(r => r.kind === 'NOTICE');
  assert.equal(notice?.balance, null);
  assert.match(notice?.note ?? '', /\$1,950\.00 demanded/);
});

test('reads as the owner’s spreadsheet: each line’s running total, ending at today’s balance', () => {
  const l = buildRentLedger({ ...base, from: '2026-07-29' });
  assert.equal(l.balanceForward, 1950);
  const bal = l.rows.filter(r => r.balance != null).map(r => r.balance);
  assert.deepEqual(bal.slice(0, 8), [3850, 3350, 2950, 2875, 2725, 2820, 2640, 690]);
  // A running total added up forward, as a spreadsheet does, is the ledger's balance on every line.
  let running = l.balanceForward;
  for (const r of l.rows) {
    if (r.balance == null) continue;
    running = Math.round((running + (r.charge ?? 0) - (r.payment ?? 0)) * 100) / 100;
    assert.equal(r.balance, running, `${r.date} ${r.description}`);
  }
  // On the 6th of October the late fee comes before the payment that day.
  const oct6 = l.rows.filter(r => r.date === '2026-10-06').map(r => [r.kind, r.balance]);
  assert.deepEqual(oct6, [['LATE_FEE', 2680], ['PAYMENT', 1580]]);
  assert.equal(l.closing, 2030);
  assert.equal(l.now, 2030);
  assert.equal(l.rows[l.rows.length - 1].balance, 2030);
});

test('a payment’s balance is the payment history’s “past due after”', () => {
  const l = buildRentLedger(base);
  const walk = pastDueAfterPayments({ lease, payments, charges, changes: [], today: '2026-12-16' });
  for (const p of payments) assert.equal(l.rows.find(r => r.id === `payment:${p.id}`)?.balance, walk.byPayment.get(p.id), p.id);
});

test('a range: the balance forward into it, its totals and the balance at its end', () => {
  const dec = buildRentLedger({ ...base, from: '2026-12-01' });
  assert.equal(dec.balanceForward, 1095);
  assert.deepEqual(dec.totals, { charges: 1995, payments: 1060 });
  assert.equal(dec.closing, 2030);
  const sep = buildRentLedger({ ...base, from: '2026-09-01', to: '2026-09-30' });
  assert.equal(sep.balanceForward, 690);
  assert.equal(sep.closing, 685);
  assert.equal(sep.rows.every(r => r.date >= '2026-09-01' && r.date <= '2026-09-30'), true);
});

test('what moves nothing is listed without a balance; credits, pending payments, deposits and fixes by hand', () => {
  const extra = [
    pay('2026-12-14', 400, { status: 'PENDING', expectedDate: d('2026-12-20') }),
    pay('2026-12-15', 75, { method: 'CREDIT', creditFor: 'REPAIR' }),
  ];
  const l = buildRentLedger({
    // Setting the past due by hand moved the back-rent balance by its amount.
    ...base, lease: { ...lease, arrearsBalance: 1195 }, payments: [...payments, ...extra], from: '2026-12-01',
    deposits: [{ id: 'dep', amount: 1900, paidDate: d('2026-12-02'), method: 'CHECK' }],
    adjustments: [{ id: 'a1', amount: 100, setTo: 2220, onDate: d('2026-12-11'), afterCreatedAt: payments.find(p => p.paidDate.toISOString().startsWith('2026-12-11'))!.createdAt!, note: 'per the tenant’s receipts' }],
  });
  const pending = l.rows.find(r => r.kind === 'PENDING');
  assert.equal(pending?.balance, null);
  assert.match(pending?.note ?? '', /expected Dec 20, 2026/);
  assert.equal(l.rows.find(r => r.kind === 'DEPOSIT')?.balance, null);
  const credit = l.rows.find(r => r.kind === 'CREDIT');
  assert.equal(credit?.description, 'Credit — Repair the tenant paid for');
  // The fix by hand sits just before the payment it was set on, and that payment reads the owner's figure.
  const i = l.rows.findIndex(r => r.kind === 'ADJUSTMENT');
  assert.equal(l.rows[i + 1].id, `payment:${payments.find(p => p.paidDate.toISOString().startsWith('2026-12-11'))!.id}`);
  assert.equal(l.rows[i + 1].balance, 2220);
  assert.equal(l.rows[i].charge, 100);
});

test('payments say which month they were for, or back rent', () => {
  const l = buildRentLedger({
    ...base, payments: [...payments, pay('2026-12-15', 500, { appliedToArrears: 300, periodDate: d('2026-12-01') })], from: '2026-12-15',
  });
  assert.match(l.rows[0].note ?? '', /\$300\.00 toward back rent, \$200\.00 for December 2026/);
});

test('the CSV has the spreadsheet’s columns, the balance forward and the totals', () => {
  const csv = rentLedgerCsv(buildRentLedger({ ...base, from: '2026-12-01' }));
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], 'Date,Description,Charge,Payment,Balance,Comments');
  assert.equal(lines[1], '2026-12-01,Balance forward,,,1095.00,');
  assert.match(lines[lines.length - 1], /^2026-12-16,Totals and ending balance,1995\.00,1060\.00,2030\.00,$/);
  assert.equal(rentLedgerCsv(buildRentLedger(base), { notes: false }).split('\n')[0], 'Date,Description,Charge,Payment,Balance');
});

test('records begin with the first rent record, no earlier than move-in; with none, this month', () => {
  assert.equal(recordsBegin({ lease: { ...lease, startDate: d('2026-11-10') }, payments: [pay('2026-10-30', 100)], charges: [], today: '2026-12-16' }), '2026-11-10');
  // Paid on Dec 31 for January: the records start that day, not with a December nothing was logged for.
  assert.equal(recordsBegin({ lease: { ...lease, startDate: d('2025-01-01') }, payments: [pay('2025-12-31', 100, { periodDate: d('2026-01-01') })], charges: [], today: '2026-12-16' }), '2025-12-31');
  // Paid on Jan 3 for January: the month's rent is in.
  assert.equal(recordsBegin({ lease, payments: [pay('2026-01-03', 100)], charges: [], today: '2026-12-16' }), '2026-01-01');
  assert.equal(recordsBegin({ lease: { ...lease, startDate: null }, payments: [], charges: [], today: '2026-12-16' }), '2026-12-01');
});
