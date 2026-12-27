/** Utility bills against what tenants paid back for them (lib/utilityPayback.ts): made-up park, made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askedOf, comparedAccounts, placeMoney, utilitiesInRent, verdictOf, type PaybackAccount } from '../../src/lib/utilityPayback';

const d = (s: string) => new Date(`${s}T00:00:00Z`);
const power: PaybackAccount = { id: 'power', category: 'ELECTRIC', unitId: null };
const water: PaybackAccount = { id: 'water', category: 'WATER', unitId: null };
const web: PaybackAccount = { id: 'web', category: 'INTERNET', unitId: null };
const own: PaybackAccount = { id: 'own', category: 'ELECTRIC', unitId: 'space-2' };

test('what is compared: the pick, else what tenants pay, else the usual shared kinds', () => {
  const none = { accountIds: new Set<string>(), categories: new Set<string>() };
  assert.deepEqual([...comparedAccounts([power, water, web], null, none).ids], ['power', 'water']);
  assert.deepEqual([...comparedAccounts([power, water, web], null, { accountIds: new Set(), categories: new Set(['ELECTRIC']) }).ids], ['power']);
  const picked = comparedAccounts([power, water, web], ['water', 'gone'], { accountIds: new Set(['power']), categories: new Set() });
  assert.deepEqual([[...picked.ids], picked.chosen], [['water'], true]);
  assert.equal(comparedAccounts([power], ['gone'], none).chosen, false);
});

const ctx = { compared: new Set(['power']), categoryOf: new Map([['power', 'ELECTRIC'], ['water', 'WATER']]), billMonth: new Map([['nov', '2026-11'], ['wat', '2026-11']]), lag: 0 };
const pay = (over: object) => ({ id: 'p', leaseId: 'l', amount: 100, received: d('2026-12-04'), forMonth: null, matched: [], ...over });

test('money matched to a bill is that bill\'s month, whenever it came', () => {
  const r = placeMoney(pay({ amount: 120, matched: [
    { statementId: 'nov', accountId: 'power', category: 'ELECTRIC', month: '2026-10', amount: 70 },
    { statementId: 'wat', accountId: 'water', category: 'WATER', month: '2026-11', amount: 30 },
  ] }), ctx);
  assert.deepEqual(r.parts.map(p => [p.month, p.amount, p.by]), [['2026-11', 70, 'bill'], ['2026-12', 20, 'date']]);
  assert.equal(r.other, 30); // the water bill is not compared here
});

test('money matched to no bill is for the month it came in, the month before with tenants a month behind, or the owner\'s', () => {
  assert.equal(placeMoney(pay({}), ctx).parts[0].month, '2026-12');
  assert.equal(placeMoney(pay({ received: d('2027-01-03') }), { ...ctx, lag: 1 }).parts[0].month, '2026-12');
  assert.deepEqual(placeMoney(pay({ forMonth: '2026-10' }), { ...ctx, lag: 1 }).parts.map(p => [p.month, p.by]), [['2026-10', 'owner']]);
});

test('utilities billed with the rent: a payment pays the rent first, then them; back rent is not them', () => {
  const p = (id: string, amount: number, day: string, toArrears = 0) => ({ id, amount, toArrears, month: '2026-11', paidDate: d(day) });
  const charges = [{ category: 'ELECTRIC', amount: 80 }, { category: 'WATER', amount: 20 }];
  assert.deepEqual(utilitiesInRent(700, charges, [p('b', 250, '2026-11-15'), p('a', 400, '2026-11-01')]).map(u => [u.id, u.byCategory]),
    [['b', [{ category: 'ELECTRIC', amount: 50 }]]]);
  assert.deepEqual(utilitiesInRent(700, charges, [p('a', 900, '2026-11-01', 200)])[0].byCategory, charges);
  assert.deepEqual(utilitiesInRent(700, [], [p('a', 700, '2026-11-01')]), []);
});

test('what a tenant is asked for: their share, as invoiced once it was, flat charges, never another space\'s meter', () => {
  const accounts = new Map([power, water, own].map(a => [a.id, a]));
  const all = new Set(['power', 'water', 'own']);
  const bills = [{ id: 'nov', accountId: 'power', charge: 1000 }, { id: 'mtr', accountId: 'own', charge: 90 }];
  const lease = (over: object) => ({ unitId: 'space-1', rules: [], accountIds: [], withRent: [], ...over });
  assert.equal(askedOf(lease({}), bills, accounts, all, new Map()), null);
  assert.equal(askedOf(lease({ rules: [{ category: 'ELECTRIC', mode: 'PERCENT', value: 12.5 }] }), bills, accounts, all, new Map()), 125);
  assert.equal(askedOf(lease({ rules: [{ category: 'ELECTRIC', mode: 'PERCENT', value: 12.5 }] }), bills, accounts, all, new Map([['nov', 118.4]])), 118.4);
  assert.equal(askedOf(lease({ unitId: 'space-2', rules: [{ category: 'ELECTRIC', mode: 'FULL', value: 0 }], accountIds: ['own'] }), bills, accounts, all, new Map()), 90);
  assert.equal(askedOf(lease({ rules: [{ category: 'WATER', mode: 'FLAT_MONTHLY', value: 25 }], withRent: [{ category: 'ELECTRIC', amount: 60 }] }), [], accounts, all, new Map()), 85);
  // Electric only is compared: the flat water charge is not part of it.
  assert.equal(askedOf(lease({ rules: [{ category: 'WATER', mode: 'FLAT_MONTHLY', value: 25 }] }), bills, accounts, new Set(['power']), new Map()), null);
});

test('adds up within a dollar; no bill yet is not short', () => {
  assert.equal(verdictOf(1000, 999.6), 'even');
  assert.equal(verdictOf(1000, 940), 'short');
  assert.equal(verdictOf(1000, 1012), 'over');
  assert.equal(verdictOf(null, 50), 'no-bill');
  assert.equal(verdictOf(null, 0), 'nothing');
  assert.equal(verdictOf(0, 0), 'even');
});
