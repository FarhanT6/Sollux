/** One charge, however each bill words it (lib/chargeNames.ts) — for every utility. Made-up bills. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargeName, groupCharges } from '../../src/lib/chargeNames';
import { applyPicks, carriedPicks, DEFAULT_PICKS, type PnlRaw } from '../../src/lib/pnlStatement';
import { isFeeLikeCharge } from '../../src/services/chargeAnalytics';

const kinds = (bills: Record<string, number>[], provider = '') =>
  groupCharges(bills.flatMap((b, i) => Object.entries(b).map(([label, amount]) => ({ label, amount, bill: `b${i}` }))), provider);
/** Each kind by name, with how many times. */
const seen = (bills: Record<string, number>[], provider = '') => Object.fromEntries(kinds(bills, provider).map(k => [k.name, k.items.length]));

test('a hauler: a year of three containers is three kinds, and contamination one, whatever each bill printed', () => {
  const waste = ['1 Fl Waste Container 3 Yd, 1 Lift Per Week Pickup Service 06/01-06/30', '1 Fl Waste Container 3 Yd, 1 Lift Per Week Pickup Service 07/01-07/31', 'Fl Waste Container Pickup Service',
    'Waste Container 3 Yd Pickup Service 12/01-12/31', 'Waste Container 3 Yd, 1 Lift Per Week', 'Waste Container 3 Cu Yd, 1 Lift Per Week Pickup Service'];
  const recycling = ['Recycling Service', 'Recycling Service', '1 Fl Recycle Container 4 Yd, 1 Lift Per Week Recycling Service 06/01-06/30', 'Fl Recycle Container Recycling Service', 'Recycle Container 4 Yd, 1 Lift Per Week', 'Recycling Service'];
  const organics = ['Mixed Organics Cart Pickup Service', '1 Mixed Organics Cart 95/96 Gal, 1 Lift Per Week Pickup Service 06/01-06/30', 'Mixed Organics Cart 95/96 Gal, 1 Lift Per Week', 'Mixed Organics Cart Pickup Service', 'Yardwaste Service', 'Mixed Organics Cart 96 Gallon'];
  // The price went up half way: the same containers.
  const bills = waste.map((w, i) => ({ [w]: i < 3 ? 100 : 108, [recycling[i]]: 40, [organics[i]]: 50, [`Contaminated Materials 05/${10 + i}`]: 60, ...(i < 2 ? { '1 Fl Recycle Container 4 Yd, 1 Lift Per Week Contaminated Materials': 60 } : {}) }));
  assert.deepEqual(seen(bills), { 'Contaminated Materials': 8, 'Waste Container 3 Yd': 6, 'Mixed Organics Cart 95/96 Gal': 6, 'Recycle Container 4 Yd': 6 });
});

test('different containers stay apart, and a size left off goes to the one at its price', () => {
  assert.deepEqual(seen([{ 'Waste Container 3 Yd': 100, 'Waste Container 4 Yd': 130 }, { 'Fl Waste Container Pickup Service': 130, 'Waste Cart 96 Gal': 20 }, { 'Waste Cart': 22 }]),
    { 'Waste Container 3 Yd': 1, 'Waste Container 4 Yd': 2, 'Waste Cart 96 Gal': 2 });
  assert.equal(kinds([{ 'Waste Container 3 Yd': 100, 'Waste Container 4 Yd': 130 }, { 'Waste Container': 115 }]).length, 3, 'neither’s price: left on its own');
});

test('a city: water, sewer and trash by any name; “Water” for all of it is not the water service charge beside a usage line', () => {
  const bills = [{ Water: 118.5, Sewer: 121, Refuse: 30 }, { 'WATER SERVICE CHARGE': 90, 'SEWER SERVICE': 121, 'TRASH COLLECTION': 30 }, { 'WTR SVC': 95, 'SWR SVC': 121, Garbage: 31 }, { Water: 97, Wastewater: 122, 'Solid Waste': 31 }];
  assert.deepEqual(kinds(bills, 'City of Example').map(k => k.items.length), [4, 4, 4]);
  const split = kinds([{ Water: 118.5 }, { Water: 112 }, { 'Water Service Charge': 30, 'Water Usage 14 HCF @ $4.10': 57.4 }, { 'Water Service': 30, 'Water Consumption (12 HCF)': 49.2 }]);
  assert.deepEqual(split.map(k => k.items.length), [2, 2, 2]);
  assert.equal(isFeeLikeCharge('Trash Collection'), false, 'collecting trash is not a collection agency');
  assert.equal(isFeeLikeCharge('Collection fee'), true);
});

test('electric and gas: usage, rates, days and percentages come and go; tiers stay apart', () => {
  assert.deepEqual(seen([
    { 'Usage (10,813.290 kWh@$0.1884/kWh)': 300, 'Customer Charge': 9, 'Tier 1 Energy 400 kWh': 60, 'Tier 2 Energy 120 kWh': 40, 'Utility Users Tax 5%': 12, 'Franchise Fees': 2 },
    { 'Usage (9,100 kWh @ $0.19/kWh)': 280, 'Customer Charge 31 days': 9, 'Energy Tier 1': 61, 'Energy Tier 2': 45, 'Utility User Tax (5.00%)': 11, 'Franchise Fee': 2.1 },
  ]), { Usage: 2, 'Customer Charge': 2, 'Tier 1 Energy': 2, 'Tier 2 Energy': 2, 'Utility Users Tax': 2, 'Franchise Fees': 2 });
  assert.deepEqual(kinds([{ 'Gas Commodity 21 Therms': 14, 'Customer Charge 30 Days x .16438': 4.93 }, { 'Gas Commodity': 15, 'Customer Charge': 5.1 }]).map(k => k.items.length), [2, 2]);
  assert.deepEqual(kinds([{ 'Electricity Delivery': 80, 'Distribution (Electric)': 40 }, { 'Electric Delivery Charges': 90, 'Electric Distribution': 44 }]).map(k => k.items.length), [2, 2]);
});

test('internet, phone, HOA, insurance: a longer or shorter name at the same price, the month and the count in the name', () => {
  assert.deepEqual(kinds([{ 'Internet Preferred 500': 80, 'Equipment Rental': 14 }, { 'Cox Internet Preferred 500 Dec 5 - Jan 4': 80, 'Panoramic Wifi Equipment Rental': 14 }, { Internet: 80 }], 'Cox').map(k => k.items.length), [3, 2]);
  assert.equal(kinds([{ 'Voice line (555) 010-0101': 45, 'Voice line (555) 010-0102': 45 }, { 'Voice line 555-010-0101': 45 }]).length, 1);
  assert.deepEqual(seen([{ 'Monthly Assessment': 400 }, { 'September Assessment': 400 }, { 'Assessment - Oct 2026': 400 }, { 'Monthly Dues 11/01/2026': 410, 'Special Assessment 2026': 1000 }]), { Assessment: 4, 'Special Assessment': 1 });
  assert.deepEqual(seen([{ 'Premium installment': 200, 'Policy Fee': 35 }, { 'Premium installment 3 of 9': 200, 'Installment fee': 7 }]), { 'Premium installment': 2, 'Policy Fee': 1, 'Installment fee': 1 });
});

test('two charges one bill printed are two, however alike', () => {
  assert.equal(kinds([{ 'Sewer Service': 30, 'Sewer Charge': 30 }]).length, 2);
  assert.equal(kinds([{ 'Water Meter Fee': 12 }, { 'Water Backflow Fee': 12 }]).length, 2, 'the same price is not enough');
});

test('a name keeps what the charge is: a cart’s size is not a date, nor a meter’s', () => {
  assert.equal(chargeName('1 Mixed Organics Cart 95/96 Gal, 1 Lift Per Week'), 'Mixed Organics Cart 95/96 Gal');
  assert.equal(chargeName('Fixed Charge 3/4" Meter'), 'Fixed Charge 3/4" Meter');
  assert.equal(chargeName('AB939 FEE'), 'AB939 Fee');
  assert.equal(chargeName('Extra Pickup Ticket 443321 05/02'), 'Extra Pickup');
  assert.equal(chargeName('12345'), '');
});

test('charges left out by one wording before are left out as the kind they are; one odd wording does not take the rest with it', () => {
  const times = (xs: [string, number][]) => xs.map(([label, amount]) => ({ date: '2026-01-05', month: '2026-01', label, amount }));
  const charge = (keys: string[], xs: [string, number][]) => ({ key: keys[0], keys, label: xs[0][0], months: { '2026-01': xs.reduce((t, x) => t + x[1], 0) }, total: xs.reduce((t, x) => t + x[1], 0), bills: xs.length, times: times(xs) });
  const raw: PnlRaw = { months: ['2026-01'], sections: [{ key: 'UTILITIES', label: 'Utilities', kind: 'expense', lines: [{ key: 'account:a', label: 'Trash', months: { '2026-01': 420 }, charges: [
    charge(['kind:contamination'], [['Contaminated Materials 05/20', 60], ['1 Fl Recycle Container 4 Yd, 1 Lift Per Week Contaminated Materials', 60]]),
    charge(['kind:waste 3yd container', 'kind:waste container'], [['Waste Container 3 Yd', 200], ['Fl Waste Container', 100]]),
  ] }] }] };
  const before = { 'account:a': ['contaminated materials', 'fl waste container', 'from another year'] };
  assert.deepEqual(carriedPicks(raw, before), { 'account:a': ['from another year', 'kind:contamination'] });
  const l = applyPicks(raw, { ...DEFAULT_PICKS, charges: before }).sections[0].lines[0];
  assert.deepEqual([l.amount, l.chargesOff, l.charges!.map(c => c.off)], [300, 120, [true, false]]);
  // Picked by any of its keys — the one it had in another period.
  assert.equal(applyPicks(raw, { ...DEFAULT_PICKS, charges: { 'account:a': ['kind:waste container'] } }).sections[0].lines[0].amount, 120);
});
