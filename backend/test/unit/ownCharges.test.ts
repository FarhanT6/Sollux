/** A bill's own charges, apart from the balance it carried in, the payments and the totals it prints beside them. Made-up bills. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { grossCharge, isFromBefore, ownCharges, type BillLine } from '../../src/lib/ownCharges';

const names = (lines: readonly BillLine[]) => lines.map(([l]) => l);
const total = (lines: readonly BillLine[]) => Math.round(lines.reduce((t, [, v]) => t + v, 0) * 100) / 100;

// An electric bill: $900.00 charged after a credit on the energy cost, $1,400.00 carried in.
const CHARGES: BillLine[] = [['Customer Charge', 10], ['Usage (6,000 kWh @ $0.20/kWh)', 1200], ['Energy Cost Adjustment', -340], ['Public Benefits Charge', 28], ['Energy Surcharge', 2]];

test('the balance carried in is not a charge of the bill, however it is worded', () => {
  const before: BillLine[] = [['Previous Balance', 2600], ['Payments Received by 08/30', -1200]];
  for (const label of ['Past Balance Due', 'Past Due', 'Balance Forward', 'Prior Balance', 'Amount of Last Bill', 'Unpaid Amount', 'Arrears', 'Previous charges', 'Brought forward']) {
    const own = ownCharges([...before, [label, 1400], ...CHARGES], 900);
    assert.deepEqual(own, CHARGES, label);
    assert.equal(total(own), 900);
  }
});

test('by the bill’s own arithmetic when the name says nothing', () => {
  assert.deepEqual(ownCharges([['Acct 30 days', 1400], ...CHARGES], 900), CHARGES);
  assert.deepEqual(ownCharges([['30 days', 900], ['60 days', 500], ...CHARGES], 900), CHARGES, 'carried in as two lines');
  assert.deepEqual(names(ownCharges([['Water', 50], ['Sewer', 30], ['Current charges', 80]], 80)), ['Water', 'Sewer'], 'a subtotal beside its parts');
  assert.deepEqual(names(ownCharges([['Water', 80], ['Total Water Charge', 80]], 80)), ['Water']);
  // Not known which: both stay. Nor is a line taken off when the lines come to less than the bill.
  assert.equal(ownCharges([['Refuse', 80], ['Collection', 80]], 80).length, 2);
  assert.equal(ownCharges([['Water', 50]], 80).length, 1);
  assert.equal(ownCharges([['Water', 80]], 50).length, 1);
});

test('a payment the bill asks for is its charge; one it received is not', () => {
  assert.equal(ownCharges([['Monthly payment', 120]], 120).length, 1, 'a loan');
  assert.deepEqual(names(ownCharges([['Gas service', 60], ['Payment arrangement installment', 25]], 85)), ['Gas service', 'Payment arrangement installment']);
  assert.deepEqual(names(ownCharges([['Gas service', 60], ['Payment arrangement installment', 25]], 60)), ['Gas service'], 'not when the charge is counted without it');
  assert.deepEqual(names(ownCharges([['Previous Balance', 100], ['Payment received', 100], ['Water', 80]], 80)), ['Water']);
});

test('a fee or interest on what was owed is a charge; a credit bill keeps its lines', () => {
  assert.deepEqual(['Interest on unpaid balance', '1.5% on past due', 'Late payment fee'].map(isFromBefore), [false, false, false]);
  const april: BillLine[] = [['Customer Charge', 5], ['Gas Transportation', 50], ['Climate Credit', -250]];
  assert.deepEqual(ownCharges(april, -195), april);
  assert.equal(grossCharge(april, -195), 55);
  assert.equal(grossCharge([['Payment received', -1200], ...CHARGES], 900), 1240, 'a payment is not a credit on the charges');
});
