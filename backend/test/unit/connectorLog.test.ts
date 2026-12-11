/**
 * The connector's drops summed up: what a run of drops points to (Sollux's server restarting, a second
 * copy, a sleeping computer, something closing the connection on a timer), and the plain reason for each.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectionSummary, dropWhy, type ConnDrop } from '../../src/lib/connectorLog';

const NOW = Date.parse('2026-12-11T09:50:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const drop = (min: number, code = 1006, upForSec = 40, why = dropWhy(code, null, false)): ConnDrop => ({ at: ago(min), device: 'My computer', code, why, upForSec });

test('each close is said in plain words', () => {
  assert.equal(dropWhy(1006, null, false), 'cut off with no goodbye');
  assert.equal(dropWhy(1006, 'silent', false), 'Sollux heard nothing from the computer for over a minute and cut it off');
  assert.match(dropWhy(1006, 'stale', false), /silent for 45 seconds/);
  assert.equal(dropWhy(4000, null, false), 'it had stopped answering and a new connection took its place');
  assert.equal(dropWhy(1012, null, true), 'Sollux restarted for an update');
  assert.equal(dropWhy(1001, null, false), 'the connector program closed it');
  assert.equal(dropWhy(1011, null, false), 'closed (code 1011)');
});

test('a few drops a day: counted, nothing to explain', () => {
  const s = connectionSummary([drop(300), drop(30)], [], NOW);
  assert.equal(s.dropsLastHour, 1);
  assert.equal(s.dropsLastDay, 2);
  assert.equal(s.likely, null);
});

test('connections cut with no goodbye after about the same time: something closes them on a timer', () => {
  const s = connectionSummary([drop(1, 1006, 41), drop(2, 1006, 38), drop(3, 1006, 44), drop(4, 1006, 40)], [], NOW);
  assert.equal(s.dropsLastHour, 4);
  assert.equal(s.medianUpSec, 41);
  assert.match(s.likely!, /lasted about 41 seconds.*VPN, a firewall/);
});

test('cut with no goodbye at irregular times: the network on either side', () => {
  const s = connectionSummary([drop(1, 1006, 5), drop(8, 1006, 300), drop(20, 1006, 60)], [], NOW);
  assert.match(s.likely!, /irregular times/);
});

test("drops followed by Sollux's server starting again are the server's, not the computer's", () => {
  const drops = [drop(10), drop(20), drop(30)];
  const starts = [ago(9.5), ago(19), ago(29.2)];
  const s = connectionSummary(drops, starts, NOW);
  assert.equal(s.restartsLastHour, 3);
  assert.match(s.likely!, /server started again after most of these.*Not your computer/);
  // Listed together, newest first.
  assert.deepEqual(s.recent.slice(0, 2).map(e => e.kind), ['start', 'drop']);
});

test('a second copy turned away is not a drop, and says to close it', () => {
  const s = connectionSummary([drop(2, 4409, 0), drop(30)], [], NOW);
  assert.equal(s.dropsLastHour, 1);
  assert.equal(s.secondCopyAt, ago(2));
  assert.match(s.likely!, /second copy of the connector keeps trying.*pkill -f sollux-connector/);
  assert.equal(dropWhy(4409, null, false), 'a second copy of the connector tried to connect and was turned away');
});

test('connections replaced after going quiet, and a computer that goes silent', () => {
  assert.match(connectionSummary([drop(1, 4000), drop(2, 4000), drop(3, 4000)], [], NOW).likely!, /going quiet.*network changed/);
  const silent = dropWhy(1006, 'silent', false);
  assert.match(connectionSummary([drop(1, 1006, 90, silent), drop(5, 1006, 200, silent), drop(9, 1006, 70, silent)], [], NOW).likely!, /went to sleep/);
});
