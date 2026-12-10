/**
 * The address search finds what the owner means: near the city, state and ZIP already on the form, a building over
 * several house numbers searched at its first and kept as a range, the typed number on a street known only by name.
 * And the parcel search is told to search each end of a range. Made-up addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchText, withTypedNumbers, labelWithTypedNumbers, typedNumbers } from '../../../frontend/src/lib/addressQuery';
import { rangeSearchNote, sameStreetAddress } from '../../src/lib/taxLookupReport';

const near = { city: 'Riverside', state: 'CA', zip: '92501' };

test('a street alone is searched near the place on the form', () => {
  assert.equal(searchText('1200 Elm Grove Ln', near), '1200 Elm Grove Ln, Riverside, CA 92501');
  assert.equal(searchText('1200 Elm Grove Ln', { state: 'CA' }), '1200 Elm Grove Ln, CA');
  assert.equal(searchText('1200 Elm Grove Ln', {}), '1200 Elm Grove Ln');
  // A place typed is the owner's: left as it is.
  assert.equal(searchText('1200 Elm Grove Ln, Fresno', near), '1200 Elm Grove Ln, Fresno');
});

test('a range is searched at its first number', () => {
  assert.equal(searchText('1200-1210 Elm Grove Ln', near), '1200 Elm Grove Ln, Riverside, CA 92501');
  assert.equal(searchText('1200 – 1210 Elm Grove Ln, Riverside', near), '1200 Elm Grove Ln, Riverside');
  assert.deepEqual(typedNumbers('1200-1210 Elm Grove Ln'), { first: '1200', numbers: '1200-1210', rest: 'Elm Grove Ln' });
  assert.equal(typedNumbers('Elm Grove Cottage'), null);
});

test('the address picked keeps the range and the typed number', () => {
  assert.equal(withTypedNumbers('1200 Elm Grove Lane', '1200-1210 Elm Grove Ln'), '1200-1210 Elm Grove Lane');
  // Another number is another address, and the same number on another street another street: left alone.
  assert.equal(withTypedNumbers('1201 Elm Grove Lane', '1200-1210 Elm Grove Ln'), '1201 Elm Grove Lane');
  assert.equal(withTypedNumbers('1200 Webster Street', '1200-1210 Elm Grove Ln'), '1200 Webster Street');
  // Already as typed: once only.
  assert.equal(withTypedNumbers('1200-1210 Elm Grove Lane', '1200-1210 Elm Grove Ln'), '1200-1210 Elm Grove Lane');
  // The map knows the street but not its house numbers: the typed ones go on it, on that street only.
  assert.equal(withTypedNumbers('Elm Grove Lane', '1200 Elm Grove Ln'), '1200 Elm Grove Lane');
  assert.equal(withTypedNumbers('N Elm Grove Lane', '1200-1210 Elm Grove Ln'), '1200-1210 N Elm Grove Lane');
  assert.equal(withTypedNumbers('Oak Hollow Road', '1200 Elm Grove Ln'), 'Oak Hollow Road');
  // A single number on the same number: nothing to change.
  assert.equal(withTypedNumbers('1200 Elm Grove Lane', '1200 Elm Grove Ln'), '1200 Elm Grove Lane');
  assert.equal(labelWithTypedNumbers('1200 Elm Grove Lane, Riverside, CA', '1200-1210 Elm Grove Ln'), '1200-1210 Elm Grove Lane, Riverside, CA');
});

test('the parcel search is told to search each end of a range, and list every parcel in it', () => {
  const note = rangeSearchNote('1200-1210 Elm Grove Ln');
  assert.match(note, /search 1200, then 1210/);
  assert.match(note, /list every one in candidates/);
  assert.match(note, /on Elm Grove Ln/);
  assert.equal(rangeSearchNote('1200 Elm Grove Ln'), '');
  // A parcel at any number in the range is the property's.
  assert.ok(sameStreetAddress('1200-1210 Elm Grove Ln', '1204 ELM GROVE LN'));
  assert.ok(!sameStreetAddress('1200-1210 Elm Grove Ln', '1230 ELM GROVE LN'));
});
