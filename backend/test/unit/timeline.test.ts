/**
 * The timeline's pure parts: which topics a logged note is listed under, the search, the order, the CSV. Made-up items.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesQuery, noteGroups, sortTimeline, timelineCsv, whenText, whoLabel, type TimelineItem } from '../../src/lib/timeline';

const item = (over: Partial<TimelineItem>): TimelineItem => ({
  id: 'x', source: 'NOTE', groups: ['notes'], at: '2026-12-03T00:00:00.000Z', hasTime: false, title: 'Note', detail: null, amount: null,
  propertyId: 'p', property: '1200 Elm Grove Ln · B', leaseId: 'l', tenantId: 't', tenants: ['Jordan Rivera'], who: null, kind: 'NOTE', link: null, ...over,
});

test('a note about a payment or a repair is listed under that topic too', () => {
  assert.deepEqual(noteGroups('PAYMENT'), ['notes', 'payments']);
  assert.deepEqual(noteGroups('INSPECTION'), ['notes', 'repairs']);
  assert.deepEqual(noteGroups('VIOLATION'), ['notes', 'notices']);
  assert.deepEqual(noteGroups('CALL'), ['notes']);
});

test('search: every word, in the title, details, who, property, tenants or kind', () => {
  const i = item({ title: 'Called about the dog', detail: 'Neighbor says it barks at night', who: whoLabel('NEIGHBOR', 'Pat'), kind: 'COMPLAINT' });
  assert.equal(matchesQuery(i, 'dog night'), true);
  assert.equal(matchesQuery(i, 'pat rivera'), true);
  assert.equal(matchesQuery(i, 'complaint elm'), true);
  assert.equal(matchesQuery(i, 'dog cat'), false);
  assert.equal(matchesQuery(i, '  '), true);
  assert.equal(whoLabel('NEIGHBOR', 'Pat'), 'A neighbor — Pat');
  assert.equal(whoLabel(null, null), null);
});

test('newest first; the time of day in the home time zone', () => {
  const a = item({ id: 'a', at: '2026-12-01T00:00:00.000Z' });
  const b = item({ id: 'b', at: '2026-12-03T21:30:00.000Z', hasTime: true });
  assert.deepEqual(sortTimeline([a, b]).map(i => i.id), ['b', 'a']);
  assert.equal(whenText(b), '2026-12-03 13:30');
  assert.equal(whenText(a), '2026-12-01');
});

test('the CSV: when, kind, what happened, details, amount, who, property, tenant', () => {
  const csv = timelineCsv([item({ title: 'Said "Friday", for sure', kind: 'CALL', who: 'The tenant' }), item({ source: 'PAYMENT', kind: null, title: 'Rent received · $1,500.00', amount: 1500 })]);
  const lines = csv.trim().split('\n');
  assert.equal(lines[0], 'When,Kind,What happened,Details,Amount,Who,Property,Tenant');
  assert.equal(lines[1], '2026-12-03,Phone call,"Said ""Friday"", for sure",,,The tenant,1200 Elm Grove Ln · B,Jordan Rivera');
  assert.equal(lines[2], '2026-12-03,Payment,"Rent received · $1,500.00",,1500.00,,1200 Elm Grove Ln · B,Jordan Rivera');
});
