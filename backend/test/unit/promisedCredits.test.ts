/** A credit the provider promised: on the bill as a credit line or in its carried balance, missing from the bill it was due on. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { creditLines, decideCredits, pendingCreditTotal, missingCreditMessage, type CreditIn } from '../../src/lib/promisedCredits';

const credit = (over: Partial<CreditIn> = {}): CreditIn => ({ id: 'c1', amount: 75, reason: 'Contamination charge', promisedOn: '2026-12-24', expectedBy: '2027-01-01', status: 'PENDING', ...over });
const bill = (over: Partial<Parameters<typeof decideCredits>[1]> = {}) => ({ id: 'b1', date: '2027-01-01', label: 'Jan 2027', chargeBreakdown: { 'Trash service': 98.5 } as Record<string, number>, carried: 0, ...over });

test('credit lines: negative lines and lines named as credits, never payments', () => {
  assert.deepEqual(creditLines({ 'Trash service': 98.5, 'Contamination credit': 75, 'Adjustment': -20, 'Payment - Thank You': -369.37, 'Recycling': 12 }),
    [{ label: 'Contamination credit', amount: 75 }, { label: 'Adjustment', amount: 20 }]);
  assert.deepEqual(creditLines(null), []);
});

test('a credit line of its amount: applied, named', () => {
  const [d] = decideCredits([credit()], bill({ chargeBreakdown: { 'Trash service': 98.5, 'Courtesy credit': -75 } }), null, 0);
  assert.equal(d.status, 'APPLIED');
  assert.match(d.note!, /Jan 2027 bill: “Courtesy credit” −\$75\.00/);
});

test('two credits on one line, or on two lines', () => {
  const two = [credit(), credit({ id: 'c2', amount: 62.04, reason: 'Overage charge' })];
  const one = decideCredits(two, bill({ chargeBreakdown: { 'Trash service': 98.5, 'Account adjustment': -137.04 } }), null, 0);
  assert.deepEqual(one.map(d => d.status), ['APPLIED', 'APPLIED']);
  const each = decideCredits(two, bill({ chargeBreakdown: { 'Trash service': 98.5, 'Contamination waived': -75, 'Overage waived': -62.04 } }), null, 0);
  assert.deepEqual(each.map(d => d.status), ['APPLIED', 'APPLIED']);
});

test('in the carried balance: the bill before less the payments since, less the credit', () => {
  // The bill before asked $568.01; $369.37 and $61.60 were paid since; $137.04 was waived: nothing carried.
  const [d] = decideCredits([credit({ amount: 137.04 })], bill({ chargeBreakdown: { 'Trash service': 98.5 }, carried: 0 }), { total: 568.01 }, 430.97);
  assert.equal(d.status, 'APPLIED');
  assert.match(d.note!, /carried in \$0\.00/);
});

test('not on the bill it was due on: missing, with what the bill shows', () => {
  const [d] = decideCredits([credit({ amount: 137.04 })], bill({ carried: 137.04 }), { total: 568.01 }, 430.97);
  assert.equal(d.status, 'MISSING');
  assert.match(d.note!, /does not show the \$137\.04 credit: it lists no credit and carried in \$137\.04/);
});

test('a bill printed before it was due, without it: still pending; a bill before it was promised: not read', () => {
  assert.equal(decideCredits([credit({ expectedBy: '2027-02-01' })], bill(), null, 0)[0].status, 'PENDING');
  assert.deepEqual(decideCredits([credit()], bill({ date: '2026-12-20' }), null, 0), []);
  // No day given: a week after it was promised decides.
  assert.equal(decideCredits([credit({ expectedBy: null })], bill({ date: '2026-12-28' }), null, 0)[0].status, 'PENDING');
  assert.equal(decideCredits([credit({ expectedBy: null })], bill({ date: '2027-01-02' }), null, 0)[0].status, 'MISSING');
});

test('only pending credits come off what is owed', () => {
  assert.equal(pendingCreditTotal([{ amount: 75, status: 'PENDING' }, { amount: '62.04', status: 'PENDING' }, { amount: 10, status: 'APPLIED' }, { amount: 5, status: 'MISSING' }]), 137.04);
});

test('the words to send name the amount, what it was for, the day and the reference', () => {
  const m = missingCreditMessage('Sample Hauler', { amount: 75, reason: 'a contamination charge', promisedOn: '2026-12-24', reference: 'TK-1001' }, 'Jan 2027');
  assert.match(m, /On December 24, 2026 you agreed to credit my account \$75\.00 for a contamination charge \(reference TK-1001\)\. My Jan 2027 bill does not show that credit/);
});
