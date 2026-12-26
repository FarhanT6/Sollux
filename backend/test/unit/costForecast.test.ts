import { test } from 'node:test';
import assert from 'node:assert/strict';
import { billTrend, costRows, expectedBill, expectedLogged } from '../../src/lib/costForecast';
import { monthsBetween, type LedgerLine } from '../../src/lib/costTypes';

const every = (from: string, to: string, amount: number | ((m: string) => number), step = 1) =>
  Object.fromEntries(monthsBetween(from, to).filter((_, i) => i % step === 0).map(m => [m, typeof amount === 'number' ? amount : amount(m)]));

test('a bill is expected at last year\'s same month, moved by how its bills run lately', () => {
  // Seasonal: July is expected at last July, not the year's average.
  const seasonal = every('2025-01', '2026-06', m => (m.endsWith('-07') ? 410 : 120));
  assert.equal(expectedBill(seasonal, '2026-07', '2026-06').amount, 410);
  // The rate went up 10% this year: so does the expectation.
  const raised = every('2024-07', '2026-06', m => (m >= '2026-01' ? 1.1 : 1) * (100 + Number(m.slice(5)) * 10));
  assert.ok(Math.abs(billTrend(raised, '2026-06')! - 1.1) < 0.001);
  const e = expectedBill(raised, '2026-07', '2026-06');
  assert.equal(e.amount, 187);
  assert.match(e.how, /10% above/);
  // One wild month does not move it past the clamp, and two pairs are too few to say.
  assert.equal(billTrend(every('2024-01', '2026-06', m => (m >= '2025-07' ? 900 : 100)), '2026-06'), 1.35);
  assert.equal(billTrend({ '2025-05': 100, '2025-06': 100, '2026-05': 150, '2026-06': 150 }, '2026-06'), null);
});

test('an account billed every other month is expected only in its months', () => {
  const two = every('2025-01', '2026-05', 90, 2);
  assert.equal(expectedBill(two, '2026-07', '2026-06').amount, 90);
  assert.equal(expectedBill(two, '2026-08', '2026-06').amount, 0);
  // Under a year on file: the cadence says which months.
  const young = every('2026-01', '2026-05', 90, 2);
  assert.equal(expectedBill(young, '2026-07', '2026-06').amount, 90);
  assert.equal(expectedBill(young, '2026-08', '2026-06').amount, 0);
});

test('a yearly bill, and a flat one that stepped up', () => {
  const yearly = { '2024-09': 1300, '2025-09': 1384 };
  assert.deepEqual(expectedBill(yearly, '2026-07', '2026-06', { type: 'INSURANCE' }), { amount: 0, how: 'No bill in Jul 2025: it is billed once a year.' });
  assert.equal(expectedBill(yearly, '2026-09', '2026-06', { type: 'INSURANCE' }).amount, 1384);
  // A premium's installments went from 352 to 512 in April: July is 512, not last July's moved by a capped trend.
  const step = every('2024-07', '2026-06', m => (m >= '2026-04' ? 512 : 352));
  const e = expectedBill(step, '2026-07', '2026-06', { type: 'INSURANCE' });
  assert.equal(e.amount, 512);
  assert.match(e.how, /last 3 bills were each \$512, up from \$352/);
});

test('months far ahead read the same record as next month, not empty months', () => {
  const monthly = every('2026-01', '2026-06', 100);
  for (const m of ['2026-07', '2026-12', '2027-05', '2028-02']) assert.equal(expectedBill(monthly, m, '2026-06').amount, 100, m);
  const logged = expectedLogged({ '2026-02': 600, '2026-05': 600 }, '2026-06', '2025-01');
  assert.equal(logged.amount, 100);
});

test('closed, new, stopped and one-off accounts', () => {
  const bills = every('2025-01', '2026-05', 80);
  assert.equal(expectedBill(bills, '2026-07', '2026-06', { closed: true }).amount, 0);
  assert.equal(expectedBill({}, '2026-07', '2026-06').amount, 0);
  assert.equal(expectedBill({ '2024-03': 50 }, '2026-07', '2026-06').amount, 0);
  // A utility's first bill repeats; a year's premium does not, until a year on.
  assert.equal(expectedBill({ '2026-06': 70 }, '2026-07', '2026-06', { type: 'UTILITIES' }).amount, 70);
  assert.equal(expectedBill({ '2026-06': 2400 }, '2026-07', '2026-06', { type: 'INSURANCE' }).amount, 0);
  assert.equal(expectedBill({ '2026-06': 2400 }, '2027-06', '2026-06', { type: 'INSURANCE' }).amount, 2400);
  // A leak last July is not this July's usual.
  const leak = every('2025-01', '2026-06', m => (m === '2025-07' ? 900 : 100));
  assert.equal(expectedBill(leak, '2026-07', '2026-06', { type: 'UTILITIES' }).amount, 100);
});

test('logged costs are averaged over the months there are records for', () => {
  assert.equal(expectedLogged({ '2026-05': 300, '2026-06': 300 }, '2026-06', '2026-04').amount, 200);
  assert.equal(expectedLogged({}, '2026-06', '2025-01').amount, 0);
  const one = expectedLogged({ '2025-11': 5000, '2026-02': 400 }, '2026-06', '2024-01');
  assert.equal(one.amount, 450);
  assert.match(one.how, /\$5,000 of it in Nov 2025 alone/);
  // Closing costs came once: not a monthly cost.
  assert.equal(expectedLogged({ '2025-11': 4900 }, '2026-06', '2024-01', 'DEBT_SERVICE').amount, 0);
  assert.equal(expectedLogged({ '2025-11': 4800 }, '2026-06', '2024-01', 'OTHER').amount, 0);
  assert.equal(expectedLogged({ '2025-11': 4800 }, '2026-06', '2024-01', 'MAINTENANCE').amount, 400);
});

const line = (l: Partial<LedgerLine> & Pick<LedgerLine, 'key' | 'type' | 'source'>, charged: Record<string, number>): LedgerLine => ({
  propertyId: 'p1', label: l.key, sub: null, link: null, months: Object.fromEntries(Object.entries(charged).map(([m, c]) => [m, { charged: c, paid: c }])), ...l,
});

test('logged by hand: a yearly premium comes in its month, a monthly fee once', () => {
  const rows = costRows([
    line({ key: 'premium', type: 'INSURANCE', source: 'expense' }, { '2026-02': 6000 }),
    line({ key: 'fee', type: 'MANAGEMENT', source: 'expense' }, every('2025-01', '2026-06', 200)),
  ], ['2026-06', '2026-07', '2027-02'], '2026-06-10', () => 'CA');
  const row = (t: string) => rows.find(r => r.type === t)!.months;
  assert.deepEqual([row('INSURANCE')['2026-07'].expected, row('INSURANCE')['2027-02'].expected], [0, 6000]);
  assert.deepEqual([row('MANAGEMENT')['2026-06'].outlook, row('MANAGEMENT')['2026-07'].outlook], [200, 200]);
});

test('rows: outlook is billed behind, expected ahead, and this month whichever there is', () => {
  const months = ['2026-05', '2026-06', '2026-07', '2026-12', '2027-04'];
  const rows = costRows([
    line({ key: 'power', type: 'UTILITIES', source: 'account' }, every('2025-01', '2026-05', 100)),
    line({ key: 'fix-1', type: 'MAINTENANCE', source: 'expense' }, { '2026-01': 700 }),
    line({ key: 'fix-2', type: 'MAINTENANCE', source: 'expense' }, { '2026-05': 500 }),
    line({ key: 'tax', type: 'PROPERTY_TAX', source: 'tax' }, { '2025-12': 1000, '2026-04': 1000 }),
    line({ key: 'policy', type: 'INSURANCE', source: 'policy', schedule: every('2025-10', '2026-09', 150) }, every('2025-10', '2026-06', 150)),
  ], months, '2026-06-15', () => 'CA');
  const row = (label: string) => rows.find(r => r.label === label)!;
  assert.equal(rows.length, 4, 'the two repairs are one row');
  assert.deepEqual([row('power').months['2026-05'].outlook, row('power').months['2026-06'].outlook, row('power').months['2026-07'].outlook], [100, 100, 100]);
  // Repairs: 1,200 over the last twelve months; half of June is left.
  const fix = row('Logged by hand').months;
  assert.equal(fix['2026-07'].expected, 100);
  assert.equal(fix['2026-06'].outlook, 50);
  // Next year's tax is not billed yet: last year's installment and California's 2%.
  const tax = row('Property tax').months;
  assert.equal(tax['2026-12'].expected, 1020);
  assert.equal(tax['2027-04'].expected, 1020);
  assert.equal(tax['2026-07'].expected, 0);
  // A policy past its end is counted as renewed.
  assert.equal(row('policy').months['2026-12'].expected, 150);
  assert.match(row('policy').months['2026-12'].how, /renewed/);
  assert.deepEqual(row('power').usual, { low: 100, typical: 100, high: 100, months: 12 });
});
