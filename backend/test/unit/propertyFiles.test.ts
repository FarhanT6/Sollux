/**
 * The pure parts of a property's files: the month a bill is named by (as the Bills grid places it), the drawer an
 * account's bills go in, and the reference a file is opened by. Made-up dates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountCategory, billMonth, dayName, fileRef, parseRef, sortFiles, type PropertyFile } from '../../src/lib/propertyFiles';

test('a bill is named by the month it is due, else the later of issued and covered', () => {
  assert.equal(billMonth({ statementDate: '2026-10-20', dueDate: new Date('2026-11-10T00:00:00Z') }), 'Nov 2026');
  assert.equal(billMonth({ statementDate: '2026-09-01', billingPeriodEnd: '2026-08-31' }), 'Sep 2026');
  assert.equal(billMonth({ statementDate: '2026-08-17', billingPeriodEnd: '2026-09-30' }), 'Sep 2026');
  assert.equal(dayName(new Date('2026-11-10T00:00:00Z')), 'Nov 10, 2026');
});

test("an account's bills go in its drawer", () => {
  assert.deepEqual(['ELECTRIC', 'WATER', 'INSURANCE', 'HOA', 'TAXES', 'LOAN', 'CREDIT_CARD'].map(accountCategory),
    ['UTILITY', 'UTILITY', 'INSURANCE', 'HOA', 'TAX', 'LOAN', 'OTHER']);
});

test('a ref is a known kind and an id, with a page for several files on one record', () => {
  assert.equal(fileRef('tax-bill', 'abc123'), 'tax-bill:abc123');
  assert.deepEqual(parseRef(fileRef('repair-photo', 'r1', 2)), { kind: 'repair-photo', id: 'r1', n: 2 });
  assert.equal(parseRef('statement:../../etc'), null);
  assert.equal(parseRef('vault:abc'), null, 'only the kinds a property has');
  assert.equal(parseRef(''), null);
});

test('newest first, undated last', () => {
  const f = (title: string, date: string | null) => ({ title, date }) as PropertyFile;
  assert.deepEqual(sortFiles([f('b', '2025-01-01'), f('c', null), f('a', '2026-01-01')]).map(x => x.title), ['a', 'b', 'c']);
});
