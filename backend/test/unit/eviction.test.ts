/**
 * An eviction's steps: done in order, a trial set ahead, what comes next, the case's status from the furthest step,
 * and the lockout meaning the tenant is evicted. Made-up dates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evictionProgress, statusForStep, isEvictionType, withSteps, EVICTION_STEPS } from '../../src/lib/eviction';

test('which matters are evictions', () => {
  assert.equal(isEvictionType('Eviction'), true);
  assert.equal(isEvictionType('Unlawful detainer'), true);
  assert.equal(isEvictionType('EVICTION'), true);
  assert.equal(isEvictionType('Small claims'), false);
});

test('steps done, a trial set ahead, and the next step', () => {
  const p = evictionProgress([
    { step: 'NOTICE', date: '2026-11-02', isCompleted: true },
    { step: 'FILED', date: '2026-11-12', isCompleted: true },
    { step: 'HEARING', date: '2027-01-08', isCompleted: false },
  ], '2026-12-20');
  assert.equal(p.lastDone, 'FILED');
  assert.equal(p.next, 'SERVED');
  assert.equal(p.steps.find(s => s.key === 'HEARING')!.scheduled, true);
  assert.equal(p.evicted, false);
  assert.equal(statusForStep(p.lastDone, true, 0), 'AWAITING_HEARING');
  assert.equal(p.steps.length, EVICTION_STEPS.length);
});

test('the lockout is the eviction; money still owed keeps it in collections', () => {
  const p = evictionProgress([
    { step: 'NOTICE', date: '2026-09-02', isCompleted: true }, { step: 'JUDGMENT', date: '2026-10-20', isCompleted: true },
    { step: 'LOCKOUT', date: '2026-11-05', isCompleted: true },
  ], '2026-12-20');
  assert.equal(p.evicted, true);
  assert.equal(p.next, 'COLLECTED');
  assert.equal(statusForStep('LOCKOUT', false, 4200), 'COLLECTIONS');
  assert.equal(statusForStep('LOCKOUT', false, 0), 'CLOSED');
  // No judgment yet: collecting is not the next step.
  const q = evictionProgress([{ step: 'NOTICE', date: '2026-12-01', isCompleted: true }], '2026-12-20');
  assert.equal(q.next, 'NOTICE_EXPIRED');
});

test('a case kept on the Legal page reads as steps by its events\' kinds and its own dates', () => {
  const events = [
    { step: null, eventType: 'NOTICE', date: '2026-03-02', isCompleted: true },
    { step: null, eventType: 'NOTICE', date: '2026-03-20', isCompleted: true },
    { step: null, eventType: 'HEARING', date: '2026-04-10', isCompleted: true },
    { step: null, eventType: 'HEARING', date: '2026-04-24', isCompleted: false },
    { step: null, eventType: 'CORRESPONDENCE', date: '2026-03-25', isCompleted: true },
    { step: 'SERVED', eventType: 'OTHER', date: '2026-03-28', isCompleted: true },
    { step: null, eventType: 'SERVICE', date: '2026-03-29', isCompleted: true },
  ];
  const out = withSteps(events, { filedDate: '2026-03-26', nextHearingDate: '2026-04-24' });
  const stepOf = (key: string) => out.filter(e => e.step === key);
  assert.equal(stepOf('NOTICE').length, 1);
  assert.equal(stepOf('NOTICE')[0].date, '2026-03-02', 'the first notice');
  assert.equal(stepOf('HEARING').length, 1);
  assert.equal(stepOf('HEARING')[0].date, '2026-04-24', 'the latest hearing: the trial put off');
  assert.equal(stepOf('SERVED').length, 1, 'a step already set is kept; the other service event is left alone');
  assert.equal(stepOf('SERVED')[0].date, '2026-03-28');
  assert.deepEqual(stepOf('FILED').map(e => e.date), ['2026-03-26'], 'the filed date stands for the filing');
  const p = evictionProgress(out, '2026-04-15');
  assert.equal(p.lastDone, 'SERVED');
  assert.equal(p.next, 'ANSWER');
  assert.equal(p.steps.find(s => s.key === 'HEARING')!.scheduled, true);
});
