/**
 * A balance-forward invoice read from its own table (applyBalanceLedgerFromText): BALANCE FORWARD, the
 * payments printed under it, this period's service lines, CURRENT CHARGES with the running balance.
 * Page-ordered text as layoutText gives it; a made-up hauler and figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBalanceLedgerFromText, type ExtractedBillData } from '../../src/services/pdfImportService';

const head = ['SAMPLE HAULING & RECYCLING', '105.25', 'CALL (555) 010-2000  12-34 567890  09/01/26  105.25', 'PAYMENT IS DUE BY OCT.  20, 2026.'];
const read = (lines: string[], start: Partial<ExtractedBillData> = {}) => {
  const ex = { ...start } as ExtractedBillData;
  applyBalanceLedgerFromText(lines.join('\n'), ex);
  return { carried: ex.previousBalance ?? null, paid: ex.paymentsReceived ?? null, charge: ex.amountDue ?? null, total: ex.statedTotalDue ?? null };
};

test('a payment printed under the balance forward cleared it: nothing carried, the charge is what is due', () => {
  const r = read([...head, 'BALANCE FORWARD  210.50', '07 09  INTERNET C/C PAYMENT  210.50', 'TRASH   SERVICE  SEP-OCT  105.25', 'CURRENT CHARGES:  105.25  105.25']);
  assert.deepEqual(r, { carried: null, paid: 210.5, charge: 105.25, total: 105.25 });
});

test("the model's misreading is replaced: the balance forward is not what was carried when a payment is under it", () => {
  // Read as a whole: 105.25 carried and 210.50 due, though the invoice asks 105.25.
  const r = read([...head, 'BALANCE FORWARD  210.50', '07 09  INTERNET C/C PAYMENT  210.50', 'TRASH   SERVICE  SEP-OCT  105.25', 'CURRENT CHARGES:  105.25  105.25'],
    { previousBalance: 105.25, amountDue: 105.25, currentCharges: 105.25, statedTotalDue: 210.5 });
  assert.equal(r.carried, null);
  assert.equal(r.total, 105.25);
});

test('no payment since: the balance forward is carried, and the running balance is the total', () => {
  const r = read(['PAST DUE', 'BALANCE FORWARD  105.25', 'TRASH   SERVICE  NOV-DEC  111.25', 'CURRENT CHARGES:  111.25  216.50']);
  assert.deepEqual(r, { carried: 105.25, paid: null, charge: 111.25, total: 216.5 });
});

test('a part payment and two service lines; the total confirmed by a printed amount due', () => {
  const r = read([
    'TOTAL AMOUNT DUE', '12-34 567890  05/01/26  150.00',
    'PREVIOUS BALANCE  200.00', '04 19  PAYMENT - THANK YOU  120.00', 'WATER SERVICE  50.00', 'SEWER  20.00', 'CURRENT CHARGES  70.00',
  ]);
  assert.deepEqual(r, { carried: 80, paid: 120, charge: 70, total: 150 });
});

test('left alone: lines that are not this period\'s charges, or a total the bill does not print', () => {
  // A pay agreement's balance between the lines (a summary box): the charge lines do not add up to the current charges.
  const agreement = read(['Previous Balance  1,936.25', 'Payment Received  .00', 'Remaining Pay Agreement Balance  -1,849.03', 'Current Charges  +281.01', 'Total Amount Due  368.23', 'Total Account Balance  2,217.26']);
  assert.deepEqual(agreement, { carried: null, paid: null, charge: null, total: null });
  // Forward − payments + charges is printed nowhere.
  const unprinted = read(['BALANCE FORWARD  210.50', 'TRASH SERVICE  105.25', 'CURRENT CHARGES:  105.25']);
  assert.deepEqual(unprinted, { carried: null, paid: null, charge: null, total: null });
  // "Payment is due" and a late payment charge are not payments.
  const fee = read(['BALANCE FORWARD  100.00', 'LATE PAYMENT CHARGE  10.00', 'TRASH SERVICE  105.25', 'CURRENT CHARGES:  115.25  215.25']);
  assert.deepEqual(fee, { carried: 100, paid: null, charge: 115.25, total: 215.25 });
});
