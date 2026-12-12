/**
 * "Provider" suggestions as the owner types: the owner's own providers first, the catalog by name or a
 * name it goes by with the property's state ahead of others, the county's tax collector said the state's
 * way, and only organizations — not streets or towns — from the map. Made-up owner providers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankProviders, matchScore, countyTaxCollector, guessCategory, fromPhotonPlaces, fromGooglePlaces, mergeNearby } from '../../src/lib/providerSuggest';

const names = (l: { name: string }[]) => l.map(x => x.name);

test('a name typed partly, an abbreviation or a name it goes by finds the company', () => {
  assert.ok(matchScore('vista irr', 'Vista Irrigation District') >= 80);
  assert.ok(matchScore('irrigation vista', 'Vista Irrigation District') >= 60);
  assert.equal(matchScore('sdge', 'SDG&E'), 100);
  assert.ok(matchScore('edison', 'Southern California Edison') > 0);
  assert.ok(names(rankProviders('edison', [], { state: 'CA' })).includes('Southern California Edison'));
  assert.equal(rankProviders('sce', [], { state: 'CA' })[0].name, 'Southern California Edison');
  assert.equal(rankProviders('waste management', [], {})[0].name, 'WM');
  assert.equal(matchScore('zzz', 'Cox'), 0);
});

test("the owner's own provider comes first, and the catalog's same company is not listed twice", () => {
  const own = [{ name: 'Coastal Hauling Co', category: 'TRASH', slug: 'gmail-fallback' }, { name: 'Cox', category: 'INTERNET', slug: 'cox' }];
  const r = rankProviders('co', own, { state: 'CA' });
  assert.equal(r[0].source, 'yours');
  assert.equal(names(r).filter(n => n === 'Cox').length, 1);
  assert.equal(r.find(x => x.name === 'Cox')!.source, 'yours');
});

test("a regional company in the property's state comes before one elsewhere", () => {
  const ca = names(rankProviders('city of', [], { state: 'CA' }));
  const fl = names(rankProviders('city of', [], { state: 'FL' }));
  assert.ok(ca.indexOf('City of Oceanside') >= 0);
  assert.ok(fl.indexOf('City of Cocoa Utilities') >= 0);
  assert.ok(fl.indexOf('City of Cocoa Utilities') < (fl.indexOf('City of Oceanside') === -1 ? 99 : fl.indexOf('City of Oceanside')));
  const gas = rankProviders('gas', [], { state: 'AZ' });
  assert.equal(gas[0].name, 'Southwest Gas');
});

test("the property's county tax collector, in that state's words", () => {
  assert.equal(countyTaxCollector('San Diego', 'CA'), 'San Diego County Treasurer-Tax Collector');
  assert.equal(countyTaxCollector('Brevard County', 'FL'), 'Brevard County Tax Collector');
  assert.equal(countyTaxCollector('Travis', 'TX'), 'Travis County Tax Assessor-Collector');
  assert.equal(countyTaxCollector('Maricopa', 'AZ'), 'Maricopa County Treasurer');
  assert.equal(countyTaxCollector(null, 'CA'), null);
  const r = rankProviders('tax', [], { county: 'Imperial', state: 'CA' });
  assert.deepEqual(r.map(x => [x.name, x.category, x.source])[0], ['Imperial County Treasurer-Tax Collector', 'TAXES', 'county']);
});

test('a name found on the map gets its category from its words and tags', () => {
  assert.equal(guessCategory('Rincon del Diablo Municipal Water District'), 'WATER');
  assert.equal(guessCategory('Coastal Hauling & Recycling'), 'TRASH');
  assert.equal(guessCategory('Harborline Insurance Agency'), 'INSURANCE');
  assert.equal(guessCategory('Seaside Community Association'), 'HOA');
  assert.equal(guessCategory('Bayview Federal Credit Union'), 'LOAN');
  assert.equal(guessCategory('Desert Sun Solar'), 'SOLAR');
  assert.equal(guessCategory('Mesa Grande Power Cooperative'), 'ELECTRIC');
  assert.equal(guessCategory('Ridge Fiber Internet'), 'INTERNET');
  assert.equal(guessCategory('Joe Plumbing'), 'OTHER');
});

test('the map: organizations kept, streets, towns and other countries left out', () => {
  const photon = fromPhotonPlaces([
    { properties: { name: 'Seaside Water District', osm_key: 'office', osm_value: 'water_utility', city: 'Oceanside', state: 'California', countrycode: 'US' } },
    { properties: { name: 'Seaside Water District Road', osm_key: 'highway', osm_value: 'residential', countrycode: 'US' } },
    { properties: { name: 'Seaside', osm_key: 'place', osm_value: 'town', countrycode: 'US' } },
    { properties: { name: 'Seaside Water Ltd', osm_key: 'office', osm_value: 'company', countrycode: 'GB' } },
    { properties: { osm_key: 'office', osm_value: 'company', countrycode: 'US' } },
  ]);
  assert.deepEqual(photon.map(p => [p.name, p.category, p.detail]), [['Seaside Water District', 'WATER', 'Oceanside, California']]);
  const google = fromGooglePlaces([
    { placePrediction: { structuredFormat: { mainText: { text: 'Harborline Insurance Agency' }, secondaryText: { text: 'Elm Grove Ln, Vista, CA, USA' } }, types: ['insurance_agency', 'establishment', 'point_of_interest'] } },
    { placePrediction: { structuredFormat: { mainText: { text: '1200 Elm Grove Ln' }, secondaryText: { text: 'Vista, CA, USA' } }, types: ['street_address', 'geocode'] } },
    { placePrediction: { structuredFormat: { mainText: { text: 'Vista' }, secondaryText: { text: 'CA, USA' } }, types: ['locality', 'political', 'geocode'] } },
  ]);
  assert.deepEqual(google.map(g => [g.name, g.category, g.detail]), [['Harborline Insurance Agency', 'INSURANCE', 'Vista, CA']]);
});

test("a map find already listed under its name is left out; the catalog's lead and up to five nearby follow", () => {
  const ranked = rankProviders('vista', [], { state: 'CA' });
  const merged = mergeNearby(ranked, [
    { name: 'Vista Irrigation District', category: 'WATER', source: 'nearby' },
    { name: 'Vista Community Association', category: 'HOA', source: 'nearby' },
  ]);
  assert.equal(merged.filter(m => m.name === 'Vista Irrigation District').length, 1);
  assert.equal(merged.find(m => m.name === 'Vista Irrigation District')!.source, 'catalog');
  assert.ok(merged.some(m => m.name === 'Vista Community Association' && m.source === 'nearby'));
});
