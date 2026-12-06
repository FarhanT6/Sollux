/**
 * A San Diego County parcel from a street address, by the county's address points: the layer's own fields, a house
 * number kept as text, a point in another ZIP of the same city, a street of another type left out. Made-up addresses
 * and parcel numbers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inSanDiegoCounty, streetParts, pickFields, whereFor, candidatesFrom } from '../../src/lib/sanGisParcels';

test('in San Diego County by the county on file or the city', () => {
  assert.ok(inSanDiegoCounty({ state: 'CA', county: 'San Diego County', city: 'Anywhere' }));
  assert.ok(inSanDiegoCounty({ state: 'ca', county: null, city: 'Oceanside' }));
  assert.ok(!inSanDiegoCounty({ state: 'CA', county: 'Riverside', city: 'Riverside' }));
});

test('a street address in parts', () => {
  assert.deepEqual(streetParts('1200 Elm Grove Ln'), { num: 1200, dir: null, name: 'ELM GROVE', suffix: 'LN' });
  assert.deepEqual(streetParts('45 N Harbor View Drive #4, Oceanside, CA'), { num: 45, dir: 'N', name: 'HARBOR VIEW', suffix: 'DR' });
  assert.equal(streetParts('Corner Lot'), null);
});

test('the layer’s own field names are used, and a house number kept as text is quoted', () => {
  const documented = pickFields([{ name: 'ADDRNMBR', type: 'esriFieldTypeInteger' }, { name: 'ADDRNAME', type: 'esriFieldTypeString' }, { name: 'ADDRSFX' }, { name: 'APN' }, { name: 'ADDRZIP' }, { name: 'COMMUNITY' }]);
  assert.equal(whereFor({ num: 1200, name: 'ELM GROVE' }, documented), "ADDRNMBR=1200 AND UPPER(ADDRNAME) LIKE 'ELM GROVE%'");
  const other = pickFields([{ name: 'HOUSE_NUM', type: 'esriFieldTypeString' }, { name: 'STREET_NAME' }, { name: 'PARCEL_ID' }, { name: 'ZIP5' }]);
  assert.deepEqual([other.num, other.name, other.apn, other.zip, other.numIsText], ['HOUSE_NUM', 'STREET_NAME', 'PARCEL_ID', 'ZIP5', true]);
  assert.equal(whereFor({ num: 7, name: "O'NEIL" }, other), "HOUSE_NUM='7' AND UPPER(STREET_NAME) LIKE 'O''NEIL%'");
  // Nothing known: the documented names.
  assert.equal(pickFields(null).num, 'ADDRNMBR');
});

test('the parcels the points name: another ZIP only in the same city, the right street type first', () => {
  const f = pickFields([{ name: 'ADDRNMBR' }, { name: 'ADDRNAME' }, { name: 'ADDRSFX' }, { name: 'APN' }, { name: 'ADDRZIP' }, { name: 'COMMUNITY' }]);
  const pt = (apn: string, sfx: string, zip: string, community: string) => ({ attributes: { ADDRNMBR: 1200, ADDRNAME: 'ELM GROVE', ADDRSFX: sfx, APN: apn, ADDRZIP: zip, COMMUNITY: community } });
  const found = candidatesFrom([
    pt('1234567800', 'LN', '92054', 'OCEANSIDE'),
    pt('1234567800', 'LN', '92054', 'OCEANSIDE'), // the same parcel twice
    pt('2234567800', 'CT', '92054', 'OCEANSIDE'), // another street type
    pt('3234567800', 'LN', '92025', 'ESCONDIDO'), // another city
  ], f, { zip: '92056', city: 'Oceanside', suffix: 'LN' });
  assert.deepEqual(found.map(c => c.apn), ['123-456-78-00']);
  assert.match(found[0].situsAddress!, /1200 ELM GROVE LN OCEANSIDE/);
});
