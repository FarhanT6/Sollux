/** The Taxes page's list: one column a tax year however it is written, and what each property has to pay. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOwedNow, plainLookup, rowMatches, sortRows, stillListed, taxBoard, taxYearKey, yearShown } from '../../../frontend/src/lib/taxBoard';

const TODAY = '2026-12-26';
const fmt = { money: (n: number) => `$${n.toFixed(2)}`, date: (d: string) => d };
const prop = (id: string, address: string, extra = {}) => ({ id, address, nickname: null, city: 'Vista', county: 'San Diego', state: 'CA', apn: null, ...extra }) as any;
type Inst = { n: 1 | 2; amount: number; due: string; state: string; penalty?: number };
const tax = (id: string, propertyId: string, taxYear: string, annual: number, insts: Inst[] = [], extra = {}) => ({
  id, propertyId, taxYear, annualTaxAmount: annual, status: 'UNPAID', computed: { calendar: null, discount: null, installments: insts.map(i => ({ delinquentAfter: null, paid: i.state === 'paid' ? i.due : null, penalty: 0, ...i })) }, ...extra,
}) as any;

test('a tax year is one year however it is written', () => {
  assert.deepEqual(['2026-27', '2026-2027', '2026/27', 'FY 2026 – 2027', '2026', '2019-20', '2020-2021'].map(yearShown), ['2026–27', '2026–27', '2026–27', '2026–27', '2026', '2019–20', '2020–21']);
  assert.equal(taxYearKey('2026-2027'), taxYearKey('2026-27'));
  const b = taxBoard([prop('a', '1 Elm'), prop('b', '2 Elm'), prop('c', '3 Elm')], [tax('t1', 'a', '2026-27', 100), tax('t2', 'b', '2026-2027', 200), tax('t3', 'b', '2025-2026', 190), tax('t4', 'a', '2020-21', 80)], [], TODAY, fmt);
  assert.deepEqual([b.years.latest, b.years.previous], [{ key: 2026, label: '2026–27' }, { key: 2025, label: '2025–26' }]);
  assert.deepEqual(b.rows.map(r => [r.latest?.id ?? null, r.previous?.id ?? null, r.missing]), [['t1', null, false], ['t2', 't3', false], [null, null, true]]);
});

test('what to pay: past due with penalties, an unpaid year once by what redeems it, a plan only when its day comes, else what is next', () => {
  const props = [prop('late', '10 Oak'), prop('next', '20 Oak'), prop('paid', '30 Oak'), prop('none', '40 Oak'), prop('plan', '50 Oak')];
  const taxes = [
    tax('l1', 'late', '2026-27', 2000, [{ n: 1, amount: 1000, due: '2026-11-01', state: 'delinquent', penalty: 100 }, { n: 2, amount: 1000, due: '2027-02-01', state: 'upcoming' }]),
    // The year that defaulted: owed as its redemption, not its installments as well.
    tax('l2', 'late', '2024-25', 1800, [{ n: 2, amount: 900, due: '2025-02-01', state: 'delinquent', penalty: 90 }]),
    tax('n1', 'next', '2026-27', 1500, [{ n: 1, amount: 750, due: '2026-11-01', state: 'paid' }, { n: 2, amount: 750, due: '2027-02-01', state: 'upcoming' }]),
    tax('p1', 'paid', '2026-27', 900, [], { status: 'PAID' }),
    tax('q1', 'plan', '2026-27', 500, [], { status: 'PAID' }),
  ];
  const defaults = [
    { id: 'd1', propertyId: 'late', taxYear: '2024-2025', status: 'OPEN', amountToRedeem: 1200, computed: null },
    { id: 'd2', propertyId: 'plan', taxYear: '2022-23', status: 'PLAN', payPlan: { installment: 400, nextDue: '2027-04-10', balance: 1600, remaining: 4 }, computed: null },
  ] as any[];
  const { rows } = taxBoard(props, taxes, defaults, TODAY, fmt);
  const of = (id: string) => rows.find(r => r.property.id === id)!;
  assert.deepEqual([of('late').state, of('late').owed], ['owed', { total: 2300, installments: 1, years: 1, since: '2026-11-01' }]);
  assert.deepEqual([of('next').state, of('next').next?.amount, of('next').next?.due], ['soon', 750, '2027-02-01']);
  assert.deepEqual([of('paid').state, of('none').state], ['clear', 'missing']);
  assert.deepEqual([of('plan').state, of('plan').next?.amount], ['soon', 400]);
  assert.equal(isOwedNow(of('plan').payables.find(p => p.kind === 'REDEEM')!, TODAY, () => true), false);
  assert.deepEqual(sortRows(rows, 'owed').map(r => r.property.id), ['late', 'next', 'plan', 'paid', 'none']);
  assert.deepEqual(sortRows(rows, 'name').map(r => r.property.id), ['late', 'next', 'paid', 'none', 'plan']);
});

test('a sold property is not asked for a bill, but one still owed on it is listed', () => {
  const props = [prop('kept', '1 Elm', { status: 'ACTIVE' }), prop('sold', '2 Elm', { status: 'SOLD' }), prop('soldOwing', '3 Elm', { status: 'SOLD' })];
  const { rows } = taxBoard(props, [tax('k', 'kept', '2025-26', 100, [], { status: 'PAID' }), tax('k2', 'soldOwing', '2024-25', 900, [{ n: 1, amount: 900, due: '2024-11-01', state: 'delinquent', penalty: 90 }]), tax('k3', 'sold', '2019-20', 50, [], { status: 'PAID' })], [], TODAY, fmt);
  assert.deepEqual(rows.filter(stillListed).map(r => r.property.id), ['kept', 'soldOwing']);
});

test('a property is found by its address, city or parcel; a lookup that failed says why in plain words', () => {
  const { rows } = taxBoard([prop('a', '1200 Elm Grove Ln', { apn: '159-180-28-00' }), prop('b', '88 Mesquite Ln', { city: 'Brawley' })], [], [], TODAY, fmt);
  const hits = (q: string) => rows.filter(r => rowMatches(r, q)).map(r => r.property.id);
  assert.deepEqual([hits('elm vista'), hits('brawley'), hits('15918028'), hits('nowhere')], [['a'], ['b'], ['a'], []]);
  assert.match(plainLookup('browserContext.newPage: Target page, context or browser has been closed'), /^Chrome closed while/);
  assert.match(plainLookup('Chrome on your computer did not answer (browserType.connectOverCDP: Timeout 30000ms exceeded.)'), /Quit the Sollux connector/);
  assert.equal(plainLookup('No parcel at that address.'), 'No parcel at that address.');
});
