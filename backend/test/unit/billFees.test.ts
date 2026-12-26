/** A bill's fees counted once (lib/billFees.ts): penaltiesFees already holds the fee lines its charge list prints. Made-up bills. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allFeesOf, lateFeesOf } from '../../src/lib/billFees';
import { isFeeLikeCharge } from '../../src/services/chargeAnalytics';

const isLate = (l: string) => /\blate\b|penalt/i.test(l);

test('late fees are the penalties and fees less the contamination and interrupt charges they hold', () => {
  const lines: [string, number][] = [['Waste Container 3 Yd', 100], ['Contaminated Materials 05/12', 60], ['Service Interrupt charge', 35], ['Late Fee', 7]];
  assert.equal(lateFeesOf(102, lines, isLate), 7);
  assert.equal(lateFeesOf(95, lines.slice(0, 3), isLate), 0, 'no late fee on it');
  assert.equal(lateFeesOf(102, lines.slice(0, 3), isLate), 7, 'a late fee with no line of its own');
  assert.equal(lateFeesOf(12, lines.slice(0, 2), isLate), 12, 'a late fee read on its own, not made from the lines');
  assert.equal(lateFeesOf(0, lines, isLate), 7);
  assert.equal(lateFeesOf(0, [], isLate), 0);
});

test('every fee of a bill once: an overage is not in its penalties and fees, contamination is', () => {
  const lines: [string, number][] = [['Trash service', 100], ['Contamination charge', 60], ['Overage charge', 20], ['Late Fee', 7]];
  assert.equal(allFeesOf(67, lines, isFeeLikeCharge), 87);
  assert.equal(allFeesOf(0, lines, isFeeLikeCharge), 87);
  assert.equal(allFeesOf(15, [['Water', 80]], isFeeLikeCharge), 15);
});
