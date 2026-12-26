/** The worker's record of keeping the API awake: an outage opens on a failed ping, grows, and closes on an answer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterPing, pingOrigin, readRecord, EMPTY_AWAKE } from '../../src/lib/apiAwake';

const URL = 'https://api.example.test';
const at = (hhmm: string) => new Date(`2026-12-20T${hhmm}:00Z`);

test('a run of failed pings is one outage, closed by the first answer', () => {
  let r = afterPing(EMPTY_AWAKE, URL, { ok: true, ms: 120 }, at('20:40'));
  assert.equal(r.lastOk, at('20:40').toISOString());
  assert.equal(r.outages.length, 0);
  r = afterPing(r, URL, { ok: false, status: '503 Service Unavailable' }, at('20:50'));
  r = afterPing(r, URL, { ok: false, status: '503 Service Unavailable' }, at('21:00'));
  r = afterPing(r, URL, { ok: false, status: 'no answer in 90 s' }, at('21:10'));
  assert.equal(r.outages.length, 1);
  assert.deepEqual(r.outages[0], { from: at('20:50').toISOString(), to: null, status: 'no answer in 90 s', pings: 3 });
  assert.equal(r.lastOk, at('20:40').toISOString(), 'a failed ping leaves when it last answered');
  assert.equal(r.lastPing, at('21:10').toISOString());
  r = afterPing(r, URL, { ok: true, ms: 41_000 }, at('21:20'));
  assert.equal(r.outages[0].to, at('21:20').toISOString());
  assert.equal(r.lastMs, 41_000);
  r = afterPing(r, URL, { ok: false, status: '502 Bad Gateway' }, at('21:30'));
  assert.equal(r.outages.length, 2, 'a failure after an answer opens a new outage');
});

test('only the last 20 outages are kept', () => {
  let r = EMPTY_AWAKE;
  for (let i = 0; i < 30; i++) {
    r = afterPing(r, URL, { ok: false, status: '503' }, new Date(Date.UTC(2026, 11, 1, i, 0)));
    r = afterPing(r, URL, { ok: true, ms: 100 }, new Date(Date.UTC(2026, 11, 1, i, 10)));
  }
  assert.equal(r.outages.length, 20);
  assert.equal(r.outages[0].from, new Date(Date.UTC(2026, 11, 1, 10, 0)).toISOString());
});

test('the stored record is read whatever shape it was saved in', () => {
  assert.deepEqual(readRecord(null), EMPTY_AWAKE);
  assert.deepEqual(readRecord('not json'), EMPTY_AWAKE);
  assert.deepEqual(readRecord('{"lastPing":5,"outages":[null,{"from":"2026-12-20T20:50:00.000Z","to":null,"status":"503","pings":2}]}').outages.length, 1);
});

test('only an https address is pinged, by its origin', () => {
  assert.equal(pingOrigin('https://api.example.test/api/plaid/webhook'), 'https://api.example.test');
  assert.equal(pingOrigin('http://localhost:3001'), null);
  assert.equal(pingOrigin(''), null);
  assert.equal(pingOrigin(undefined), null);
});
