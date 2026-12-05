/**
 * The tiers of a month's rent: not due before its due day, due through the grace days, late after them,
 * back rent once the month has ended.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rentDueState, dueDateOf } from '../../src/lib/rentDueState';

test('due on the 15th: not due on the 4th', () => {
  const s = rentDueState({ month: '2026-12', dueDay: 15, graceDays: 0, today: '2026-12-04', owed: 3700 });
  assert.equal(s.state, 'not-due');
  assert.equal(s.dueOn, '2026-12-15');
});

test('due on the 1st with 3 grace days: due through the 4th, late on the 5th, back rent next month', () => {
  const at = (today: string) => rentDueState({ month: '2026-12', dueDay: 1, graceDays: 3, today, owed: 1500 }).state;
  assert.equal(at('2026-12-01'), 'due');
  assert.equal(at('2026-12-04'), 'due');
  assert.equal(at('2026-12-05'), 'late');
  assert.equal(at('2026-12-31'), 'late');
  assert.equal(at('2027-01-01'), 'back-rent');
});

test('no grace days: due on the day, late the day after', () => {
  const at = (today: string) => rentDueState({ month: '2026-12', dueDay: 1, graceDays: null, today, owed: 1500 }).state;
  assert.equal(at('2026-12-01'), 'due');
  assert.equal(at('2026-12-02'), 'late');
});

test('paid is paid whatever the day; a future month is not due', () => {
  assert.equal(rentDueState({ month: '2026-11', dueDay: 1, graceDays: 0, today: '2026-12-04', owed: 0 }).state, 'paid');
  assert.equal(rentDueState({ month: '2027-01', dueDay: 1, graceDays: 0, today: '2026-12-04', owed: 1500 }).state, 'not-due');
});

test('a due day past the month end falls on its last day', () => {
  assert.equal(dueDateOf('2027-02', 31), '2027-02-28');
  assert.equal(dueDateOf('2026-12', null), '2026-12-01');
});
