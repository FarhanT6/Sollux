/**
 * The property's value from the comparables, worked out in code. Made-up sales.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { valueFromComps, quantile } from '../../src/lib/compsValue';

const today = new Date('2026-12-04T12:00:00Z');
const sale = (price: number, sqft: number | null, soldOn: string | null, units: number | null = null) => ({ address: 'x', price, sqft, soldOn, units });

test('price per square foot: the middle half of the sales, times the subject’s size', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  const c = valueFromComps({ sales: [sale(800_000, 2_000, '2026-09-01'), sale(900_000, 2_000, '2026-06-01'), sale(1_000_000, 2_000, '2026-03-01'), sale(1_100_000, 2_000, '2025-08-01')], subjectSqft: 2_200, subjectUnits: 1, today, noi: null, capRatePct: null, marketRentRoll: null, currentRentRoll: null });
  assert.deepEqual(c.perSqft, { low: 438, mid: 475, high: 513, n: 4 });
  assert.equal(c.bySqft!.mid, 1_045_000);
  assert.ok(c.bySqft!.low < c.bySqft!.mid && c.bySqft!.mid < c.bySqft!.high);
  assert.ok(c.notes.some(n => /over a year old/.test(n)));
  assert.equal(c.byUnit, null, 'one unit: no price per unit');
});

test('sales over two years old or with no price are left out, and saying so', () => {
  const c = valueFromComps({ sales: [sale(500_000, 1_000, '2023-01-01'), sale(0, 1_000, '2026-01-01'), sale(600_000, 1_000, '2026-05-01')], subjectSqft: 1_000, subjectUnits: 1, today, noi: null, capRatePct: null, marketRentRoll: null, currentRentRoll: null });
  assert.equal(c.used, 1);
  assert.ok(c.notes.some(n => /left out/.test(n)));
  assert.ok(c.notes.some(n => /thin/.test(n)));
});

test('a fourplex: by price per unit, and by income now and at market rents', () => {
  const c = valueFromComps({
    sales: [sale(1_600_000, 3_600, '2026-08-01', 4), sale(1_800_000, 4_000, '2026-04-01', 4), sale(1_200_000, 2_700, '2026-01-01', 3)],
    subjectSqft: null, subjectUnits: 4, today, noi: 80_000, capRatePct: { low: 5, high: 6 }, marketRentRoll: 11_000, currentRentRoll: 10_000,
  });
  assert.equal(c.perUnit!.n, 3);
  assert.equal(c.byUnit!.mid, 1_600_000);
  assert.deepEqual(c.byIncome, { low: 1_333_000, mid: 1_455_000, high: 1_600_000 });
  assert.equal(c.atMarketRents!.mid, Math.round(92_000 / 0.055 / 1000) * 1000);
  assert.equal(c.bySqft, null);
  assert.ok(c.notes.some(n => /size is not known/.test(n)));
});
