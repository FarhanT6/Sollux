/**
 * Each account's place on the fallback list: computer, Sollux's browser, bill email, upload — and the one
 * thing only the owner can do when the website stops working. Made-up provider.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ladderFor, type LadderInput } from '../../src/lib/fetchLadder';

const at = new Date('2026-12-05T12:00:00Z');
const base: LadderInput = { provider: 'Sample Water', fetchable: true, outcomes: [], connector: { setUp: true, online: true }, email: { connected: true, billsByEmail: 0 }, uploads: 0, overdueDays: 0 };
const o = (code: any, via = 'COMPUTER') => ({ code, via, at });

test('working: the rung the last good fetch ran on', () => {
  const l = ladderFor({ ...base, outcomes: [o('GOT')] });
  assert.equal(l.rung, 'COMPUTER'); assert.equal(l.healthy, true); assert.equal(l.action, null);
  assert.equal(ladderFor({ ...base, outcomes: [o('NOTHING_DUE', 'CLOUD')] }).rung, 'CLOUD');
  assert.deepEqual(l.steps.map(s => s.state), ['works', 'not-tried', 'not-tried', 'not-tried']);
});

test('the owner’s part: a rejected login, or a site that needs their computer', () => {
  assert.equal(ladderFor({ ...base, outcomes: [o('SIGN_IN')] }).action?.kind, 'password');
  const blocked = ladderFor({ ...base, connector: { setUp: false, online: false }, outcomes: [o('BLOCKED', 'CLOUD')] });
  assert.equal(blocked.action?.kind, 'computer');
  // Blocked even on the computer: the bill email, and paperless if it is not on yet.
  const both = ladderFor({ ...base, outcomes: [o('BLOCKED', 'COMPUTER'), o('BLOCKED', 'CLOUD')] });
  assert.equal(both.rung, 'EMAIL'); assert.equal(both.action?.kind, 'paperless');
  assert.equal(ladderFor({ ...base, email: { connected: true, billsByEmail: 3 }, outcomes: [o('BLOCKED', 'COMPUTER')] }).healthy, true);
});

test('Sollux’s own failure: retried first, then the next way in so the bills keep coming', () => {
  const once = ladderFor({ ...base, outcomes: [o('PAGE_ONLY'), o('GOT')] });
  assert.equal(once.action, null, 'one miss is Sollux’s to retry, not the owner’s');
  const twice = ladderFor({ ...base, outcomes: [o('NOT_FOUND'), o('NOT_FOUND'), o('GOT')] });
  assert.equal(twice.rung, 'EMAIL'); assert.equal(twice.action?.kind, 'paperless');
  assert.equal(ladderFor({ ...base, email: { connected: false, billsByEmail: 0 }, outcomes: [o('ERROR'), o('ERROR')] }).action?.kind, 'connect-email');
  const late = ladderFor({ ...base, outcomes: [o('MISSING'), o('MISSING'), o('MISSING')], overdueDays: 14 });
  assert.equal(late.rung, 'UPLOAD'); assert.equal(late.action?.kind, 'upload');
  assert.equal(ladderFor({ ...base, email: { connected: true, billsByEmail: 2 }, outcomes: [o('NOT_FOUND'), o('NOT_FOUND')] }).healthy, true);
});

test('no website login: email, else uploads, asked for only when a bill is overdue', () => {
  assert.equal(ladderFor({ ...base, fetchable: false, email: { connected: true, billsByEmail: 4 } }).rung, 'EMAIL');
  assert.equal(ladderFor({ ...base, fetchable: false }).action, null);
  assert.equal(ladderFor({ ...base, fetchable: false, overdueDays: 20 }).action?.kind, 'upload');
});

test('a code only the owner can give: never fetched at night; put to the owner once the bill is due', () => {
  const fine = ladderFor({ ...base, ownerCode: true, outcomes: [o('GOT')] });
  assert.equal(fine.healthy, true); assert.equal(fine.action, null);
  assert.match(fine.why, /code only you can give/);
  const due = ladderFor({ ...base, ownerCode: true, overdueDays: 3, outcomes: [o('GOT')] });
  assert.equal(due.healthy, false);
  assert.equal(due.action?.kind, 'code');
  assert.match(due.action!.text, /press Fetch now/);
  // A rejected password still comes first.
  assert.equal(ladderFor({ ...base, ownerCode: true, overdueDays: 3, outcomes: [o('SIGN_IN')] }).action?.kind, 'password');
});

test('a login saved with fetching off says so, not "no website login"', () => {
  const l = ladderFor({ ...base, fetchable: false, fetchOff: true, overdueDays: 32 });
  assert.equal(l.action?.kind, 'turn-on');
  assert.match(l.why, /login is saved, but fetching is turned off/);
  assert.doesNotMatch(l.action!.text, /No website login/);
});
