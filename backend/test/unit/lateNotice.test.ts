/**
 * A water district's late notice (the Vista Irrigation District layout, printed by InfoSend) read as the
 * notice it is, not a bill: made-up account, address and figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyLateNoticeFromText, type ExtractedBillData } from '../../src/services/pdfImportService';
import { lateNoticeText } from '../fixtures/lateNotice';


test('a late notice is a notice: the total demanded, the penalty as a fee, the cut-off as the shut-off date', () => {
  // As the model read it: the penalty as this "bill's" charge, due on the shut-off day.
  const ex = { documentKind: 'bill', amountDue: 20, currentCharges: 20, previousBalance: 412.3, statedTotalDue: 432.3, dueDate: '2026-12-02' } as unknown as ExtractedBillData;
  applyLateNoticeFromText(ex, lateNoticeText());
  assert.equal(ex.documentKind, 'past_due_notice');
  assert.deepEqual([ex.amountDue, ex.currentCharges, ex.previousBalance, ex.statedTotalDue, ex.lateFee], [null, null, 432.3, 432.3, 20]);
  assert.deepEqual([ex.statementDate, ex.penaltyDate, ex.dueDate], ['2026-11-10', '2026-12-02', '2026-12-02']);
  assert.equal(ex.accountNumber, '1234-5678-01');
  assert.equal(ex.providerName, 'Vista Irrigation District');
  assert.match(ex.alerts[0]!, /discontinued/);
  assert.match(ex.alerts.join(' '), /\$204\.00 if service is disconnected/);
});

test('without the data tags, the printed figures and the date before the warning are enough', () => {
  const ex = {} as ExtractedBillData;
  applyLateNoticeFromText(ex, lateNoticeText({ tags: false }));
  assert.equal(ex.documentKind, 'past_due_notice');
  assert.deepEqual([ex.statedTotalDue, ex.lateFee, ex.penaltyDate], [432.3, 20, '2026-12-02']);
});

test('a regular bill, even one past due, is left as read', () => {
  const ex = {} as ExtractedBillData;
  applyLateNoticeFromText(ex, 'Current Reading Prior Reading PREVIOUS BALANCE DUE 412.30 TOTAL CURRENT CHARGES 380.10 Bills not paid by the due date are subject to a penalty. www.vidwater.org');
  assert.deepEqual(ex, {});
  // Figures that do not add up to the total are not taken.
  const bad = {} as ExtractedBillData;
  applyLateNoticeFromText(bad, lateNoticeText({ tags: false, total: '450.00' }));
  assert.equal(bad.documentKind, undefined);
});
