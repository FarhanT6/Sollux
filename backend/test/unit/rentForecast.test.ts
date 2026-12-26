import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backtest, forecastAll, paidMonths, type ForecastLease, type ForecastPayment } from '../../src/lib/rentForecast';
import { monthsBetween } from '../../src/lib/costTypes';

const TODAY = '2026-06-20';
const ALL = monthsBetween('2025-04', '2026-09');
const pay = (period: string, amount: number, dayPaid = '03', toBack = 0, paidMonth = period): ForecastPayment => ({ period, paid: `${paidMonth}-${dayPaid}`, amount, toBack, income: true });
const lease = (over: Partial<ForecastLease> = {}): ForecastLease => ({
  id: 'l1', dueBy: Object.fromEntries(ALL.map(m => [m, 1000])), payments: [], pending: [], arrears: 0, owedOn: {}, eviction: null, writtenOff: false, figures: [], ...over,
});
const months = (from: string, to: string, f: (m: string) => ForecastPayment | null) => monthsBetween(from, to).map(f).filter((p): p is ForecastPayment => !!p);
const full = (id = 'full') => lease({ id, payments: months('2025-08', '2026-06', m => pay(m, 1000)) });
const run = (ls: ForecastLease[], id: string, month: string, today = TODAY) => forecastAll(ls, today, '2026-09').get(id)!.get(month)!;

test('a tenant who pays in full is counted in full, and once for a month already paid', () => {
  const now = run([full()], 'full', '2026-06'), next = run([full()], 'full', '2026-07');
  assert.deepEqual([now.likely, now.received, now.status], [1000, 1000, 'IN']);
  assert.deepEqual([next.likely, next.status], [1000, 'FULL']);
  assert.match(next.why, /each of the 6 months/);
});

test('part payers are counted at what they pay, the latest months most', () => {
  const part = lease({ id: 'part', payments: months('2025-08', '2026-06', m => pay(m, 600)), arrears: 4000 });
  assert.equal(run([full(), part], 'part', '2026-07').rent, 600);
  assert.equal(run([full(), part], 'part', '2026-07').status, 'PART');
  // Fell from full to half three months ago: nearer half than full.
  const falling = lease({ id: 'f', payments: months('2025-08', '2026-06', m => pay(m, m >= '2026-03' ? 500 : 1000)), arrears: 1500 });
  const x = run([full(), falling], 'f', '2026-07').rent;
  assert.ok(x > 500 && x < 700, String(x));
});

test('nothing for two months, or an eviction filed, counts as nothing until they pay again', () => {
  const stopped = lease({ id: 's', payments: months('2025-08', '2026-03', m => pay(m, 1000)), arrears: 2000, owedOn: { '2026-04': 1000, '2026-05': 1000 } });
  assert.deepEqual([run([full(), stopped], 's', '2026-07').likely, run([full(), stopped], 's', '2026-07').basis], [0, 'STOPPED']);
  const filed = { filedOn: '2026-05-10', lockoutOn: null };
  assert.equal(run([lease({ payments: full().payments.filter(p => p.paid < '2026-05-10'), eviction: filed })], 'l1', '2026-07').basis, 'EVICTION');
  assert.equal(run([lease({ payments: full().payments, eviction: filed })], 'l1', '2026-07').likely, 1000);
  // A lockout set: nothing after its month.
  assert.equal(run([lease({ payments: full().payments, eviction: { filedOn: '2026-05-10', lockoutOn: '2026-07-12' } })], 'l1', '2026-08').likely, 0);
});

test('back rent is what they have been paying toward it, never more than is owed', () => {
  // 1,000 of rent and 200 of older rent every month since January.
  const catching = (arrears: number) => lease({ id: 'c', arrears, payments: months('2025-08', '2026-06', m => (m >= '2026-01' ? pay(m, 1200, '03', 200) : pay(m, 1000))) });
  const f = run([full(), catching(900)], 'c', '2026-07');
  assert.deepEqual([f.rent, f.back, f.likely], [1000, 200, 1200]);
  assert.match(f.why, /about \$200 a month toward the \$900 owed/);
  assert.equal(run([full(), catching(120)], 'c', '2026-07').back, 120);
  assert.equal(run([full(), { ...catching(900), writtenOff: true }], 'c', '2026-07').back, 0);
  // Paid off as the months go: 500 is 200, 200 and the last 100.
  assert.deepEqual(['2026-07', '2026-08', '2026-09'].map(m => run([full(), catching(500)], 'c', m).back), [200, 200, 100]);
});

test('the month under way: what is in, plus the part of the rest that still usually comes', () => {
  // Nobody has been this late before, so only the share of the month left is counted, and it says so.
  const others = ['a', 'b'].map(full);
  const usual = lease({ id: 'u', payments: months('2025-08', '2026-05', m => pay(m, 1000)) });
  assert.equal(run([...others, usual], 'u', '2026-06').likely, 333.33);
  assert.match(run([...others, usual], 'u', '2026-06').why, /33% of the rest is counted, the share of the month left/);
  assert.equal(run([...others, usual], 'u', '2026-06', '2026-06-01').likely, 1000);
  // The second half always comes on the 25th.
  const halves = lease({ id: 'h', payments: [...months('2025-08', '2026-06', m => pay(m, 500)), ...months('2025-08', '2026-05', m => pay(m, 500, '25'))] });
  assert.deepEqual([run([halves], 'h', '2026-06').received, run([halves], 'h', '2026-06').likely], [500, 1000]);
  // Tenants whose second half often never came: what is still out counts for little.
  const slow = ['v', 'w'].map(id => lease({ id, payments: [...months('2025-08', '2026-06', m => pay(m, 500)), ...months('2025-08', '2026-05', m => (['2026-01', '2026-04'].includes(m) ? pay(m, 500, '25') : null))] }));
  const v = run([...slow, ...others], 'v', '2026-06');
  assert.ok(v.likely > 500 && v.likely < 700, String(v.likely));
  // Money on its way counts.
  assert.equal(run([...others, { ...usual, pending: [{ month: '2026-06', amount: 1000 }] }], 'u', '2026-06').likely, 1000);
});

test('the owner\'s figure beats the record: for one month, or every month', () => {
  const l = { ...full('o'), figures: [{ month: null, amount: 700, note: 'plan until fall' }, { month: '2026-08', amount: 0, note: null }] };
  assert.deepEqual([run([l], 'o', '2026-07').likely, run([l], 'o', '2026-07').basis], [700, 'OWNER']);
  assert.match(run([l], 'o', '2026-07').why, /every month: plan until fall/);
  assert.equal(run([l], 'o', '2026-08').likely, 0);
  // Already in is never undone by a lower figure.
  assert.equal(run([l], 'o', '2026-06').likely, 1000);
});

test('a figure for every month ends with the tenancy', () => {
  const figures = [{ month: null, amount: 700, note: null }];
  const out = { ...full('x'), figures, eviction: { filedOn: '2026-05-10', lockoutOn: '2026-07-12' } };
  assert.equal(run([out], 'x', '2026-08').likely, 0);
  const ended = { ...full('x'), figures, dueBy: Object.fromEntries(ALL.filter(m => m <= '2026-07').map(m => [m, 1000])) };
  assert.equal(run([ended], 'x', '2026-07').likely, 700);
  assert.equal(forecastAll([ended], TODAY, '2026-09').get('x')!.has('2026-08'), false);
});

test('a tenant who had stopped and pays again counts again, whatever the day', () => {
  const back = lease({ id: 'b', payments: [...months('2025-08', '2026-03', m => pay(m, 1000)), pay('2026-06', 500, '04')], arrears: 2000, owedOn: { '2026-04': 1000, '2026-05': 1000 } });
  const f = run([full(), back], 'b', '2026-07', '2026-06-05');
  assert.equal(f.basis, 'RECORD');
  assert.ok(f.likely > 300, String(f.likely));
});

test('a short record, or none, is filled in with how the other tenants pay', () => {
  const others = ['a', 'b', 'c'].map(id => lease({ id, payments: months('2025-08', '2026-06', m => pay(m, 800)), arrears: 500 }));
  const none = run([...others, lease({ id: 'n' })], 'n', '2026-07');
  assert.deepEqual([none.basis, none.likely], ['NO_RECORD', 800]);
  const fresh = run([...others, lease({ id: 'n', dueBy: { '2026-05': 1000, '2026-06': 1000, '2026-07': 1000 }, payments: [pay('2026-05', 1000), pay('2026-06', 1000)] })], 'n', '2026-07');
  assert.equal(fresh.basis, 'NEW');
  assert.ok(fresh.likely > 900 && fresh.likely < 1000, String(fresh.likely));
});

test('a tenant who pays ahead is counted once a month, not twice and not never', () => {
  // July's rent paid on June 28, every month.
  const ahead = lease({ id: 'a', payments: monthsBetween('2025-08', '2026-06').map((m, i, all) => pay(m, 1000, '28', 0, i ? all[i - 1] : '2025-07')) });
  assert.equal(run([ahead], 'a', '2026-06').likely, 1000);
  assert.equal(run([ahead], 'a', '2026-07').likely, 1000);
  // Paid July early once: that money is June's, so July has none left to come.
  const once = { ...full('once'), payments: [...full().payments, pay('2026-07', 1000, '19', 0, '2026-06')] };
  assert.deepEqual([run([once], 'once', '2026-06').likely, run([once], 'once', '2026-07').likely, run([once], 'once', '2026-07').status], [2000, 0, 'IN']);
});

test('months before the records began are not missed payments', () => {
  const l = lease({ payments: months('2026-03', '2026-06', m => pay(m, 1000)) });
  assert.deepEqual(paidMonths(l, TODAY).map(p => p.month), ['2026-03', '2026-04', '2026-05']);
  assert.equal(run([l], 'l1', '2026-07').likely, 1000);
});

test('the report card uses only what was known on the 1st', () => {
  // Paid in full through February, then nothing: March is still forecast in full, May no more.
  const l = lease({ id: 's', payments: months('2025-08', '2026-02', m => pay(m, 1000)), arrears: 3000, owedOn: { '2026-03': 1000, '2026-04': 1000, '2026-05': 1000 } });
  const t = backtest([full(), l], TODAY);
  assert.deepEqual(t.months, ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05']);
  const by = Object.fromEntries(t.byLease.get('s')!.map(r => [r.month, r]));
  assert.deepEqual(by['2026-03'], { month: '2026-03', forecast: 1000, roll: 1000, actual: 0 });
  assert.equal(by['2026-05'].forecast, 0);
  assert.ok(t.byLease.get('full')!.every(r => r.forecast === 1000 && r.actual === 1000));
});
