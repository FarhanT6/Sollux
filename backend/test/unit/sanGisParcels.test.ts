/**
 * A San Diego County parcel from a street address, by the county's address points: the layer's own fields, a house
 * number kept as text, a point in another ZIP of the same city, a street of another type left out, a building over a
 * range of numbers, and the street's nearest points when there is none at the number. Made-up addresses and parcel
 * numbers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inSanDiegoCounty, streetParts, pickFields, whereFor, candidatesFrom, nearbyWhere, nearbyCandidates, addressLabel } from '../../src/lib/sanGisParcels';

test('in San Diego County by the county on file or the city', () => {
  assert.ok(inSanDiegoCounty({ state: 'CA', county: 'San Diego County', city: 'Anywhere' }));
  assert.ok(inSanDiegoCounty({ state: 'ca', county: null, city: 'Oceanside' }));
  assert.ok(!inSanDiegoCounty({ state: 'CA', county: 'Riverside', city: 'Riverside' }));
});

test('a street address in parts', () => {
  assert.deepEqual(streetParts('1200 Elm Grove Ln'), { num: 1200, numTo: null, dir: null, name: 'ELM GROVE', suffix: 'LN' });
  assert.deepEqual(streetParts('45 N Harbor View Drive #4, Oceanside, CA'), { num: 45, numTo: null, dir: 'N', name: 'HARBOR VIEW', suffix: 'DR' });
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

test('a building over several numbers is searched at any of them', () => {
  // A duplex written as its two numbers was read as a name, and the search went by one unit's number alone.
  assert.deepEqual(streetParts('1200-1202 S Elm Grove Hwy'), { num: 1200, numTo: 1202, dir: 'S', name: 'ELM GROVE', suffix: 'HWY' });
  assert.deepEqual(streetParts('1200 & 1202 Elm Grove Ln')?.numTo, 1202);
  // Not a building's range: the second number smaller, or far off.
  assert.equal(streetParts('1202-1200 Elm Grove Ln')?.numTo, null);
  assert.equal(streetParts('94-1234 Elm Grove Ln')?.numTo, null);
  assert.equal(addressLabel(streetParts('1200-1202 Elm Grove Ln')!), '1200-1202 ELM GROVE');
  const num = pickFields([{ name: 'ADDRNMBR', type: 'esriFieldTypeInteger' }, { name: 'ADDRNAME' }]);
  assert.equal(whereFor({ num: 1200, numTo: 1202, name: 'ELM GROVE' }, num), "ADDRNMBR>=1200 AND ADDRNMBR<=1202 AND UPPER(ADDRNAME) LIKE 'ELM GROVE%'");
  // Kept as text: each number listed ('998' sorts after '1000' as text).
  const text = pickFields([{ name: 'ADDRNMBR', type: 'esriFieldTypeString' }, { name: 'ADDRNAME' }]);
  assert.equal(whereFor({ num: 998, numTo: 1000, name: 'ELM GROVE' }, text), "ADDRNMBR IN ('998','999','1000') AND UPPER(ADDRNAME) LIKE 'ELM GROVE%'");
});

test('none at the number: the street’s nearest points on the same side, closest first, each saying it is near', () => {
  const f = pickFields([{ name: 'ADDRNMBR', type: 'esriFieldTypeInteger' }, { name: 'ADDRNAME' }, { name: 'ADDRSFX' }, { name: 'APN' }, { name: 'ADDRZIP' }, { name: 'COMMUNITY' }]);
  assert.equal(nearbyWhere({ num: 1201, name: 'ELM GROVE' }, f), "ADDRNMBR>=1189 AND ADDRNMBR<=1213 AND UPPER(ADDRNAME) LIKE 'ELM GROVE%'");
  const pt = (n: number, apn: string) => ({ attributes: { ADDRNMBR: n, ADDRNAME: 'ELM GROVE', ADDRSFX: 'LN', APN: apn, ADDRZIP: '92054', COMMUNITY: 'OCEANSIDE' } });
  const near = nearbyCandidates([pt(1209, '1111111100'), pt(1203, '2222222200'), pt(1200, '3333333300'), pt(1197, '4444444400')], f, { num: 1201, numTo: null, name: 'ELM GROVE', suffix: 'LN' }, { zip: '92054', city: 'Oceanside' });
  // 1200 is across the street (even); 1203 and 1197 are two away, 1209 eight.
  assert.deepEqual(near.map(c => c.apn), ['222-222-22-00', '444-444-44-00', '111-111-11-00']);
  assert.equal(near[0].note, 'Nearby — not at 1201 ELM GROVE');
  // A range: a point inside it is not "near" (it would have been found), and distance is from the range's ends.
  const ranged = nearbyCandidates([pt(1207, '5555555500'), pt(1195, '6666666600')], f, { num: 1201, numTo: 1203, name: 'ELM GROVE', suffix: 'LN' }, { zip: '92054', city: 'Oceanside' });
  assert.deepEqual(ranged.map(c => c.apn), ['555-555-55-00', '666-666-66-00']);
});
