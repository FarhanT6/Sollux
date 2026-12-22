/** A payment the provider put on the wrong charge, or never credited, found from its activity page or its next bill. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareActivity, checkBillCredits, disputeMessage, pairPayments, isFeeCharge, type ProviderActivity, type MyBill, type MyPayment } from '../../src/lib/providerActivity';

const bills: MyBill[] = [
  { id: 'b9', date: '2026-09-20', dueDate: '2026-10-10', label: 'Sep 2026', charge: 210 },
  { id: 'b10', date: '2026-10-20', dueDate: '2026-11-10', label: 'Oct 2026', charge: 245.10 },
  { id: 'b11', date: '2026-11-20', dueDate: '2026-12-10', label: 'Nov 2026', charge: 300 },
];
const pay = (id: string, date: string, amount: number, confirmation: string | null = null, inferred = false): MyPayment => ({ id, date, amount, confirmation, inferred });

// The older October charge still open in full; the December payment made for it took November down instead; then a fee.
const misapplied: ProviderActivity = {
  charges: [
    { date: '2026-09-20', description: 'Regular', amount: 210, balance: 0 },
    { date: '2026-10-20', description: 'Regular', amount: null, balance: 245.10 },
    { date: '2026-11-20', description: 'Regular', amount: null, balance: 54.90 },
    { date: '2026-12-21', description: 'Additional Service Charge', amount: null, balance: 25 },
  ],
  payments: [
    { date: '2026-10-05', amount: 210 },
    { date: '2026-12-07', amount: 245.10 },
  ],
};

test('a payment equal to an open charge, credited after it, that took a newer charge down: misapplied, and the fee after it', () => {
  const mine = [pay('p1', '2026-10-04', 210, '400000000010'), pay('p2', '2026-12-06', 245.10, '400000000011')];
  const r = compareActivity(misapplied, bills, mine, 54.90, 'Example Water');
  const wrong = r.findings.find(f => f.kind === 'misapplied');
  assert.ok(wrong, 'misapplied');
  assert.equal(wrong.charge?.date, '2026-10-20');
  assert.equal(wrong.wentTo?.date, '2026-11-20');
  assert.equal(wrong.payment?.confirmation, '400000000011');
  assert.equal(wrong.payment?.id, 'p2');
  const fee = r.findings.find(f => f.kind === 'fee_after');
  assert.equal(fee?.amount, 25);
  assert.equal(r.providerOpen, 325);
  // Sollux reads 54.90 owed (October paid); the provider 325: the gap is October's charge and the fee.
  assert.equal(r.findings.find(f => f.kind === 'gap')?.amount, 270.10);
  assert.ok(r.message?.includes('confirmation 400000000011'));
  assert.ok(r.message?.includes('applied to the Nov 20, 2026 charge instead'));
  assert.ok(r.message?.includes('Please remove it'));
  assert.ok(!r.findings.some(f => f.kind === 'not_credited' || f.kind === 'not_logged'));
});

test('a payment that went on the oldest charge: nothing to dispute', () => {
  const right: ProviderActivity = {
    charges: [
      { date: '2026-10-20', description: 'Regular', amount: 245.10, balance: 0 },
      { date: '2026-11-20', description: 'Regular', amount: null, balance: 300 },
    ],
    payments: [{ date: '2026-12-07', amount: 245.10 }],
  };
  const r = compareActivity(right, bills, [pay('p2', '2026-12-06', 245.10, '400000000011')], 300, 'Example Water');
  assert.deepEqual(r.findings, []);
  assert.equal(r.message, null);
});

test('an open charge partly paid is not read as one the payment missed', () => {
  const part: ProviderActivity = {
    charges: [{ date: '2026-10-20', description: 'Regular', amount: 300, balance: 245.10 }, { date: '2026-11-20', description: 'Regular', amount: null, balance: 300 }],
    payments: [{ date: '2026-11-01', amount: 54.90 }, { date: '2026-12-07', amount: 245.10 }],
  };
  const r = compareActivity(part, bills, [], null, 'Example Water');
  assert.ok(!r.findings.some(f => f.kind === 'misapplied'));
});

test('a logged payment the provider does not list, though its list runs past it: not credited; one only read off a bill is not asked about', () => {
  const act: ProviderActivity = {
    charges: [{ date: '2026-11-20', description: 'Regular', amount: null, balance: 300 }],
    payments: [{ date: '2026-10-05', amount: 210 }, { date: '2026-12-07', amount: 245.10 }],
  };
  const mine = [pay('p1', '2026-10-04', 210), pay('p2', '2026-12-06', 245.10), pay('p3', '2026-11-12', 300, '400000000012'), pay('p4', '2026-11-01', 80, null, true)];
  const r = compareActivity(act, bills, mine, 0, 'Example Water');
  const missing = r.findings.filter(f => f.kind === 'not_credited');
  assert.equal(missing.length, 1);
  assert.equal(missing[0].payment?.id, 'p3');
  assert.ok(r.message?.includes('please credit it'));
});

test('a payment the provider lists that Sollux has not got: log it; a credit it gave is not a payment', () => {
  const act: ProviderActivity = { charges: [], payments: [{ date: '2026-12-07', amount: 245.10 }, { date: '2026-12-15', amount: 19.99 }, { date: '2026-12-16', amount: 25, credit: true, description: 'Fee waived' }] };
  const r = compareActivity(act, bills, [pay('p2', '2026-12-06', 245.10)], null, 'Example Water');
  assert.deepEqual(r.findings.map(f => [f.kind, f.amount]), [['not_logged', 19.99]]);
});

test('payments pair by amount within a week, the confirmation deciding between two', () => {
  const { pairs, unmatched } = pairPayments(
    [{ date: '2026-10-26', amount: 35, reference: '0000000883' }],
    [pay('a', '2026-10-25', 35, '400000000777'), pay('b', '2026-10-26', 35, '400000000883')],
  );
  assert.equal(pairs[0].mine?.id, 'b');
  assert.deepEqual(unmatched.map(m => m.id), ['a']);
  assert.equal(pairPayments([{ date: '2026-11-20', amount: 35 }], [pay('a', '2026-10-26', 35)]).pairs[0].mine, null);
});

test('fees read as fees, service as service', () => {
  for (const d of ['Additional Service Charge', 'Late Fee', 'Penalty', 'Reconnect fee', 'Returned payment']) assert.ok(isFeeCharge({ description: d }), d);
  for (const d of ['Regular', 'Water service', 'Sewer']) assert.ok(!isFeeCharge({ description: d }), d);
});

// ── From the next bill alone ──

// The November bill as it printed: October's $245.10 unpaid, carried, and November's own $300.
const novPrinted = { date: '2026-11-20', total: 545.10, pastDue: 245.10 };

test('the bill\'s aging still counts two months back that the payment since was enough to clear: misapplied', () => {
  const r = checkBillCredits({
    provider: 'Example Water',
    bill: { date: '2026-12-20', pastDue: 300, aging: { days30: 54.90, days60: 245.10 }, printedPayments: [245.10], fee: 25 },
    prior: novPrinted,
    payments: [pay('p1', '2026-10-04', 210), pay('p2', '2026-12-06', 245.10, '400000000011')],
  });
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, 'misapplied');
  assert.equal(r[0].amount, 245.10);
  assert.equal(r[0].payment?.id, 'p2');
  assert.ok(r[0].text.includes('$25.00 fee'));
  const words = disputeMessage(r, 'Example Water');
  assert.ok(words?.includes('confirmation 400000000011'));
  assert.ok(words?.includes('Please apply it to the oldest charge'));
  assert.ok(words?.includes('the $25.00 fee on the Dec 20, 2026 bill'));
});

test('aging that the payments since account for: nothing', () => {
  const r = checkBillCredits({
    provider: 'Example Water',
    bill: { date: '2026-12-20', pastDue: 300, aging: { days30: 300, days60: 0 }, printedPayments: [245.10], fee: 0 },
    prior: novPrinted,
    payments: [pay('p2', '2026-12-06', 245.10, '400000000011')],
  });
  assert.deepEqual(r, []);
});

test('a confirmed payment the bill does not list: not credited; one made days before the bill, or a check still in the mail, is not asked about', () => {
  const r = checkBillCredits({
    provider: 'Example Water',
    bill: { date: '2026-12-20', pastDue: null, aging: null, printedPayments: [], fee: 0 },
    prior: novPrinted,
    payments: [
      pay('p2', '2026-12-06', 245.10, '400000000011'),
      pay('p3', '2026-12-18', 300, '400000000012'),
      { ...pay('p4', '2026-12-10', 80, '1042'), method: 'CHECK' },
    ],
  });
  assert.deepEqual(r.map(f => [f.kind, f.payment?.id]), [['not_credited', 'p2']]);
});

test('past due higher than the bill before less the payments since, by exactly one payment: not credited', () => {
  const payments = [pay('p2', '2026-11-28', 245.10), pay('p3', '2026-12-10', 300, '400000000012')];
  const r = checkBillCredits({
    provider: 'Example Water',
    bill: { date: '2026-12-20', pastDue: 300, aging: null, printedPayments: null, fee: 0 },
    prior: novPrinted, payments,
  });
  assert.deepEqual(r.map(f => [f.kind, f.amount, f.payment?.id]), [['not_credited', 300, 'p3']]);
  // Both credited: nothing carried, nothing found.
  assert.deepEqual(checkBillCredits({ provider: 'Example Water', bill: { date: '2026-12-20', pastDue: 0, aging: null, printedPayments: null, fee: 0 }, prior: novPrinted, payments }), []);
  // No bill before on file: nothing to go by.
  assert.deepEqual(checkBillCredits({ provider: 'Example Water', bill: { date: '2026-12-20', pastDue: 300, aging: null, printedPayments: null, fee: 0 }, prior: null, payments }), []);
});
