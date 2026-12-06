/**
 * The change each price chart leads with: a bill's last 12 months against the 12 before, rent now against a year
 * ago, a yearly price's latest year against the one before. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { billChange, stepChange, yearChange, monthsFrom } from '../../src/lib/priceChange';

test('a bill: average of the last 12 months against the 12 before', () => {
  const pts = [
    ...monthsFrom('2024-12', '2025-11').map(at => ({ at, value: 100 })),
    ...monthsFrom('2025-12', '2026-11').map(at => ({ at, value: 110 })),
  ];
  const c = billChange(pts, '2026-11')!;
  assert.deepEqual([c.from, c.to, c.pct], [100, 110, 10]);
  assert.match(c.basis, /last 12 months vs the 12 before/);
  // Too little history before: no comparison.
  assert.equal(billChange(pts.slice(11), '2026-11'), null);
});

test('rent: now against a year ago, else against the first month shown', () => {
  const pts = [...monthsFrom('2025-06', '2026-05').map(at => ({ at, value: 2000 })), ...monthsFrom('2026-06', '2026-12').map(at => ({ at, value: 2100 }))];
  const c = stepChange(pts, '2026-12')!;
  assert.deepEqual([c.from, c.to, c.pct, c.basis], [2000, 2100, 5, 'now vs a year ago']);
  const young = stepChange([{ at: '2026-09', value: 1800 }, { at: '2026-12', value: 1800 }], '2026-12')!;
  assert.deepEqual([young.pct, young.basis], [0, 'now vs 2026-09']);
});

test('a yearly price: the latest year against the one before', () => {
  const c = yearChange([{ at: '2024-25', value: 4000 }, { at: '2026-27', value: 4200 }, { at: '2025-26', value: 4080 }])!;
  assert.deepEqual([c.from, c.to, c.pct, c.basis], [4080, 4200, 2.9, '2026-27 vs 2025-26']);
  assert.equal(yearChange([{ at: '2026', value: 1 }]), null);
});

test('months between two months, both included', () => {
  assert.deepEqual(monthsFrom('2025-11', '2026-02'), ['2025-11', '2025-12', '2026-01', '2026-02']);
});
