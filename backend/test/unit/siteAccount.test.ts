/**
 * Which of a login's accounts the site and the agent mean: SDG&E's picker shows the bill's number without its
 * check digit. Made-up numbers and addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endingsOf, whichAccount, accountLine, CHECK_DIGIT_SITES } from '../../src/lib/siteAccount';

const accts = [
  { id: 'a', ...endingsOf('2100 0012 3456 7', true), address: '1200 Elm Grove Ln, Oceanside, CA 92054' },
  { id: 'b', ...endingsOf('2100 0098 7654 3', true), address: '45 Harbor View Dr, Carlsbad, CA 92008' },
  { id: 'c', ...endingsOf('31-2040-05'), address: '9 Birch Ct, Vista, CA 92084' },
];

test("an account's endings: its last 4 digits, and without the check digit for a long number", () => {
  assert.deepEqual(endingsOf('2100 0012 3456 7', true), { last4: '4567', alt: '3456', digits: '2100001234567' });
  assert.equal(endingsOf('2100 0012 3456 7').alt, ''); // only on a site that drops the check digit
  assert.deepEqual(endingsOf('31-2040-05', true), { last4: '4005', alt: '', digits: '31204005' });
  assert.deepEqual(endingsOf(null), { last4: '', alt: '', digits: '' });
  assert.ok(CHECK_DIGIT_SITES.test('myenergycenter.com') && !CHECK_DIGIT_SITES.test('wm.com'));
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

test('two accounts on one login that share their last 4 are told apart by a longer ending', async () => {
  const { withUniqueEndings } = await import('../../src/lib/siteAccount');
  const wm = withUniqueEndings([
    { id: 'x', ...endingsOf('12-34567-82001'), address: '1200 Elm Grove Ln, Oceanside, CA 92054' },
    { id: 'y', ...endingsOf('12-76543-22001'), address: '45 Harbor View Dr, Carlsbad, CA 92008' },
    { id: 'z', ...endingsOf('12-76543-22002'), address: '9 Birch Ct, Vista, CA 92084' },
  ]);
  assert.deepEqual(wm.map(a => a.ending), ['82001', '22001', '2002']);
  assert.equal(whichAccount('2001', wm), undefined); // either of two: neither is guessed
  assert.equal(whichAccount('82001', wm)?.id, 'x');
  assert.equal(whichAccount('12-76543-22001', wm)?.id, 'y');
  assert.equal(whichAccount('2002', wm)?.id, 'z');
  assert.match(accountLine(wm[0]), /^account ending 82001 at 1200 Elm Grove Ln/);
});
