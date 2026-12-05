/**
 * Which of a login's accounts the site and the agent mean: SDG&E's picker shows the bill's number without its
 * check digit. Made-up numbers and addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endingsOf, whichAccount, accountLine } from '../../src/lib/siteAccount';

const accts = [
  { id: 'a', ...endingsOf('2100 0012 3456 7'), address: '1200 Elm Grove Ln, Oceanside, CA 92054' },
  { id: 'b', ...endingsOf('2100 0098 7654 3'), address: '45 Harbor View Dr, Carlsbad, CA 92008' },
  { id: 'c', ...endingsOf('31-2040-05'), address: '9 Birch Ct, Vista, CA 92084' },
];

test("an account's endings: its last 4 digits, and without the check digit for a long number", () => {
  assert.deepEqual(endingsOf('2100 0012 3456 7'), { last4: '4567', alt: '3456' });
  assert.deepEqual(endingsOf('31-2040-05'), { last4: '4005', alt: '' });
  assert.deepEqual(endingsOf(null), { last4: '', alt: '' });
});

test('what the agent reported is matched by either ending, the tail of one, or the address', () => {
  assert.equal(whichAccount('4567', accts)?.id, 'a');
  assert.equal(whichAccount('210000123456', accts)?.id, 'a'); // the site's number
  assert.equal(whichAccount('54 3', accts)?.id, 'b'); // told "ending 54 3" as typed, reported so
  assert.equal(whichAccount('45 HARBOR VIEW DR', accts)?.id, 'b');
  assert.equal(whichAccount('4005', accts)?.id, 'c');
  assert.equal(whichAccount('9999', accts), undefined);
  assert.equal(whichAccount('', accts), undefined);
});

test('an account is named to the agent with the ending the site may show', () => {
  assert.equal(accountLine(accts[0]), 'account ending 4567 (the site may show it as …3456, the number without its last digit) at 1200 Elm Grove Ln, Oceanside, CA 92054');
  assert.equal(accountLine(accts[2]), 'account ending 4005 at 9 Birch Ct, Vista, CA 92084');
});
