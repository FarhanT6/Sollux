/** Finding an account by typing, and the accounts a file is likely for. Made-up properties. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountRows, likelyAccounts, propertyInFile, searchAccounts, type PickProperty } from '../../../frontend/src/lib/accountSearch';

const props: PickProperty[] = [
  { id: 'p1', address: '1200 Elm Grove Ln', city: 'Vista', utilityAccounts: [
    { id: 'a1', providerName: 'SDGE', category: 'ELECTRIC', serviceLabel: 'B' }, { id: 'a2', providerName: 'City of Vista', category: 'WATER', accountNumber: '****2268' },
    { id: 'a3', providerName: 'Harbor Mutual', category: 'INSURANCE', accountNumber: '****4435' }] },
  { id: 'p2', address: '640 N Mesa Avenue', nickname: 'Mesa building', city: 'Brawley', utilityAccounts: [
    { id: 'b1', providerName: 'Harbor Premium Finance', category: 'INSURANCE', accountNumber: '****5610' }, { id: 'b2', providerName: 'Republic Services', category: 'TRASH', accountNumber: '****3001' }] },
  { id: 'p3', address: '1200 Coast Hwy', city: 'Vista', utilityAccounts: [{ id: 'c1', providerName: 'SDGE', category: 'ELECTRIC', accountNumber: '****9040' }] },
];
const rows = accountRows(props);
const ids = (q: string) => searchAccounts(rows, q).map(r => r.account.id);

test('every word typed is looked for in the property, company, kind and number', () => {
  assert.deepEqual(ids('mesa insurance'), ['b1']);
  assert.deepEqual(ids('640 mesa ave trash'), ['b2']);
  assert.deepEqual(ids('sdge elm'), ['a1']);
  assert.deepEqual(ids('2268'), ['a2']);
  assert.deepEqual(ids('garbage'), ['b2']);
  assert.deepEqual(ids('sdge 1200').sort(), ['a1', 'c1']);
  assert.deepEqual(ids('nothing here'), []);
});

test('the property a file names, by its service address or its file name, and the accounts it is likely for', () => {
  const h = { fileName: '640 N Mesa Ave 5_16 - signed.pdf', serviceAddress: null, providerName: 'Sample Insurance Agency Inc.', category: 'insurance', accountNumber: '7654321' };
  assert.equal(propertyInFile(props, h)?.id, 'p2');
  assert.deepEqual(likelyAccounts(rows, props[1], h).map(r => r.account.id), ['b1']);
  // Two properties share a house number: the street decides.
  assert.equal(propertyInFile(props, { serviceAddress: '1200 Coast Highway, Vista, CA 92084' })?.id, 'p3');
  assert.equal(propertyInFile(props, { fileName: 'scan 1200.pdf' }), null);
  // The bill's number wins whatever the address.
  assert.equal(likelyAccounts(rows, null, { accountNumber: '88-2268' })[0].account.id, 'a2');
});
