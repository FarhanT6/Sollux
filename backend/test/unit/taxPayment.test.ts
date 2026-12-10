/**
 * Property tax payments: what a part does to the year or the unpaid year it paid, how Undo puts back
 * only what nothing changed since, and a county receipt's lines matched to the parcels. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { payInstallment, payDefault, undoFields, unpayPlan, spreadFee, nextYearDay, partLabel } from '../../src/lib/taxPayment';
import { cleanReceipt, matchReceipt, sameApn, type OnFile } from '../../src/lib/taxReceipt';

test('an installment paid marks it, and the year paid once both are', () => {
  const y = { status: 'UNPAID' as const, installment1Paid: null, installment2Paid: null, hasSecond: true };
  assert.deepEqual(payInstallment(y, 1, '2026-12-08'), { installment1Paid: '2026-12-08', installment2Paid: null, status: 'PARTIALLY_PAID' });
  assert.equal(payInstallment({ ...y, installment1Paid: '2026-11-20' }, 2, '2027-04-01').status, 'PAID');
  // A one-installment year (Florida's annual bill) is paid with its one.
  assert.equal(payInstallment({ ...y, hasSecond: false }, 1, '2026-11-25').status, 'PAID');
});

test('a plan installment brings the plan down a year; the last one redeems the year', () => {
  const d = { status: 'PLAN', redeemedOn: null, payPlan: { started: '2025-03-01', installment: 812.5, nextDue: '2026-04-10', remaining: 4, balance: 3250 } };
  const once = payDefault(d, 'PLAN', 812.5, '2026-03-20');
  assert.equal(once.status, 'PLAN');
  assert.deepEqual(once.payPlan, { started: '2025-03-01', installment: 812.5, nextDue: '2027-04-10', remaining: 3, balance: 2437.5 });
  const last = payDefault({ ...d, payPlan: { ...d.payPlan, remaining: 1, balance: 812.5 } }, 'PLAN', 812.5, '2029-04-01');
  assert.equal(last.status, 'REDEEMED');
  assert.equal(last.redeemedOn, '2029-04-01');
  assert.equal(last.payPlan?.balance, 0);
  // On an open year, a plan installment starts the plan.
  const start = payDefault({ status: 'OPEN', redeemedOn: null, payPlan: null }, 'PLAN', 600, '2026-12-08');
  assert.equal(start.status, 'PLAN');
  assert.equal(start.payPlan?.started, '2026-12-08');
  assert.equal(start.payPlan?.installment, 600);
  // Redeeming pays it off, plan or not.
  const r = payDefault(d, 'REDEEM', 3300, '2026-12-08');
  assert.equal(r.status, 'REDEEMED');
  assert.equal(r.payPlan?.balance, 0);
  assert.equal(r.payPlan?.remaining, 0);
});

test('a year later keeps the day, Feb 29 to Feb 28', () => {
  assert.equal(nextYearDay('2026-04-10'), '2027-04-10');
  assert.equal(nextYearDay('2028-02-29'), '2029-02-28');
});

test('undo puts back only the fields that still hold what the payment wrote', () => {
  const before = { installment1Paid: null, status: 'UNPAID' };
  const after = { installment1Paid: '2026-12-08', status: 'PARTIALLY_PAID' };
  assert.deepEqual(undoFields({ installment1Paid: '2026-12-08', installment2Paid: null, status: 'PARTIALLY_PAID' }, before, after),
    { restore: { installment1Paid: null, status: 'UNPAID' }, left: [] });
  // The 2nd paid since: the status is the later payment's, so it stays; the 1st installment's date comes off.
  assert.deepEqual(undoFields({ installment1Paid: '2026-12-08', installment2Paid: '2027-04-01', status: 'PAID' }, before, after),
    { restore: { installment1Paid: null }, left: ['status'] });
  // A plan a later installment moved: this one's amount and installment go back on it.
  assert.deepEqual(unpayPlan({ installment: 500, remaining: 2, balance: 1000, nextDue: '2028-04-10' }, 500), { installment: 500, remaining: 3, balance: 1500, nextDue: '2028-04-10' });
});

test('a fee spreads over the parts by amount, to the cent', () => {
  assert.deepEqual(spreadFee([1000, 500, 500], 40), [20, 10, 10]);
  const odd = spreadFee([333.33, 333.33, 333.34], 10);
  assert.equal(Math.round(odd.reduce((t, x) => t + x, 0) * 100) / 100, 10);
  assert.deepEqual(spreadFee([100], 0), [0]);
});

test('parts are named for what they paid', () => {
  assert.equal(partLabel({ kind: 'INSTALLMENT', taxYear: '2026-27', installment: 2 }), '2026-27 · 2nd installment');
  assert.equal(partLabel({ kind: 'PLAN', taxYear: '2022-23' }), '2022-23 · plan installment (unpaid year)');
});

test('parcel numbers agree by their digits, trailing zeros or not', () => {
  assert.ok(sameApn('123-456-78-00', '1234567800'));
  assert.ok(sameApn('012-345-678', '012-345-678-000'));
  assert.ok(!sameApn('012-345-678', '012-345-679'));
  assert.ok(!sameApn('12345', '12345'));
});

const onFile: OnFile = {
  properties: [
    { id: 'elm', address: '1200 Elm Grove Ln', apn: '123-456-78-00' },
    { id: 'oak', address: '77 Oak Hollow Rd', apn: '012-345-678-000' },
  ],
  years: [
    { id: 'elm-26', propertyId: 'elm', taxYear: '2026-27', apn: null, installment1Amount: 1500, installment2Amount: 1500, annualTaxAmount: 3000, installment1Paid: null, installment2Paid: null, hasSecond: true },
    { id: 'oak-26', propertyId: 'oak', taxYear: '2026-2027', apn: null, installment1Amount: 900.5, installment2Amount: 900.5, annualTaxAmount: 1801, installment1Paid: null, installment2Paid: null, hasSecond: true },
  ],
  defaults: [{ id: 'oak-def', propertyId: 'oak', taxYear: '2022-23', status: 'PLAN', defaultNumber: 'D22-0001', planBalance: 2400, planInstallment: 600 }],
};

test('a county checkout over two parcels lands on each, unpaid year and all', () => {
  const read = cleanReceipt({
    date: '12/08/2026', total: '$4,001.00', confirmation: 'TX-55501', method: 'ECHECK', fee: null, paidFromLast4: 'xx1234',
    lines: [
      { apn: '1234567800', taxYear: '2026-27', installment: 1, kind: 'installment', amount: '1,500.00' },
      { apn: '012345678', taxYear: '2026-27', installment: 'both', amount: 1801 },
      { apn: '012345678', taxYear: '2022-23', kind: 'plan', amount: 600 },
      { apn: '999-999-99', taxYear: '2026-27', amount: 100 },
      { apn: '1234567800', taxYear: '2026-27', amount: 0 },
    ],
  });
  assert.equal(read.date, '2026-12-08');
  assert.equal(read.total, 4001);
  assert.equal(read.paidFromLast4, '1234');
  assert.equal(read.lines.length, 4, 'a line with no amount is dropped');
  const { parts, unmatched } = matchReceipt(read, onFile);
  assert.deepEqual(parts.map(p => [p.propertyId, p.kind, p.taxAssessmentId ?? p.taxDefaultId, p.installment, p.amount]), [
    ['elm', 'INSTALLMENT', 'elm-26', 1, 1500],
    ['oak', 'INSTALLMENT', 'oak-26', 1, 900.5],
    ['oak', 'INSTALLMENT', 'oak-26', 2, 900.5],
    ['oak', 'PLAN', 'oak-def', null, 600],
  ]);
  assert.equal(unmatched.length, 1);
  assert.match(unmatched[0].why, /999-999-99/);
});

test('a line that does not say which installment is the one its amount is, a late one with its penalty', () => {
  const late = { ...onFile, years: onFile.years.map(y => y.id === 'elm-26' ? { ...y, installment1Paid: '2026-11-30' } : y) };
  const read = cleanReceipt({ lines: [{ apn: '123-456-78-00', taxYear: '2026', amount: 1660 }] });
  const { parts } = matchReceipt(read, late);
  assert.equal(parts[0].installment, 2, '1,500 + 10% + $10 cost is the 2nd installment paid late');
  // Both installments' sum with nothing said is both.
  const both = matchReceipt(cleanReceipt({ lines: [{ apn: '123-456-78-00', taxYear: '2026-27', amount: 3000 }] }), onFile).parts;
  assert.deepEqual(both.map(p => [p.installment, p.amount]), [[1, 1500], [2, 1500]]);
});

test('a year not on file is still logged on the parcel, and a paid installment is flagged', () => {
  const { parts } = matchReceipt(cleanReceipt({ lines: [{ address: '1200 Elm Grove Lane', taxYear: '2025-26', amount: 1450 }] }), onFile);
  assert.equal(parts[0].propertyId, 'elm');
  assert.equal(parts[0].kind, 'OTHER');
  assert.match(parts[0].note ?? '', /not on file/);
  const paid = { ...onFile, years: onFile.years.map(y => y.id === 'elm-26' ? { ...y, installment1Paid: '2026-11-30' } : y) };
  const again = matchReceipt(cleanReceipt({ lines: [{ apn: '1234567800', taxYear: '2026-27', installment: 1, amount: 1500 }] }), paid).parts[0];
  assert.equal(again.alreadyPaid, true);
});

test('a default by its number, paying off the plan, is the redemption', () => {
  const { parts } = matchReceipt(cleanReceipt({ lines: [{ apn: '012-345-678', defaultNumber: 'D22 0001', amount: 2400 }] }), onFile);
  assert.equal(parts[0].taxDefaultId, 'oak-def');
  assert.equal(parts[0].kind, 'REDEEM');
});
