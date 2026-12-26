/**
 * Accounts on autopay: which bills autopay has paid by today, and for how much. Made-up bills.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autopayPlan, autopayReview, autopayDate, autopayMarker, type AutopayBill, type AutopayPayment } from '../../src/lib/autopay';

const d = (s: string) => new Date(`${s}T12:00:00Z`);
const bill = (id: string, issued: string, due: string, amount: number, extra: Partial<AutopayBill> = {}): AutopayBill => ({
  id, statementDate: d(issued), dueDate: d(due), amountDue: amount, trueUpDeferred: null, paidOverride: null, isDownPayment: false, ...extra,
});
const bills = [bill('sep', '2026-09-05', '2026-09-24', 186.4), bill('oct', '2026-10-05', '2026-10-24', 194.4), bill('nov', '2026-11-05', '2026-11-24', 171.4), bill('dec', '2026-12-05', '2026-12-24', 171.4)];
const plan = (o: { payments?: AutopayPayment[]; since?: string; daysBefore?: number; today?: string; removed?: string[]; list?: AutopayBill[] } = {}) =>
  autopayPlan({ bills: o.list ?? bills, payments: o.payments ?? [], since: d(o.since ?? '2026-10-01'), daysBefore: o.daysBefore ?? 0, today: d(o.today ?? '2026-12-03'), removed: new Set(o.removed ?? []) });

test('each bill due from the start whose autopay day has come is paid its own charge on that day', () => {
  assert.deepEqual(plan(), [
    { statementId: 'oct', dueDate: '2026-10-24', date: '2026-10-24', amount: 194.4 },
    { statementId: 'nov', dueDate: '2026-11-24', date: '2026-11-24', amount: 171.4 },
  ]);
});

test('taken two days before the due date: the day moves, and a bill due in two days is taken today', () => {
  assert.equal(autopayDate(d('2026-12-24'), 2).toISOString().slice(0, 10), '2026-12-22');
  const r = plan({ daysBefore: 2, today: '2026-12-22' });
  assert.deepEqual(r.map(x => [x.statementId, x.date]), [['oct', '2026-10-22'], ['nov', '2026-11-22'], ['dec', '2026-12-22']]);
});

test('what is already paid is taken off; a bill paid in full, marked, or recorded before is left', () => {
  const payments: AutopayPayment[] = [
    { statementId: 'oct', amount: 194.4, paymentDate: d('2026-10-20'), status: 'PAID', notes: null },
    { statementId: null, amount: 100, paymentDate: d('2026-11-10'), status: 'PAID', notes: null },
  ];
  assert.deepEqual(plan({ payments }).map(x => [x.statementId, x.amount]), [['nov', 71.4]]);
  // Recorded before (even if it came back): not again. Deleted by the owner: not again.
  const recorded: AutopayPayment[] = [{ statementId: 'oct', amount: 194.4, paymentDate: d('2026-10-24'), status: 'FAILED', notes: `Autopay ${autopayMarker('oct')}` }];
  assert.deepEqual(plan({ payments: recorded, removed: ['nov'] }), []);
  // The owner's own mark, either way, wins.
  const marked = bills.map(b => b.id === 'oct' ? { ...b, paidOverride: 'UNPAID' } : b);
  assert.deepEqual(plan({ list: marked }).map(x => x.statementId), ['nov']);
});

test('a payment that came back does not count as paying the bill', () => {
  const payments: AutopayPayment[] = [{ statementId: 'nov', amount: 171.4, paymentDate: d('2026-11-24'), status: 'FAILED', notes: null }];
  assert.deepEqual(plan({ payments }).map(x => x.statementId), ['oct', 'nov']);
});

test('bills due before the start, with no due date or no amount, and credits, are left alone', () => {
  assert.deepEqual(plan({ since: '2026-11-01' }).map(x => x.statementId), ['nov']);
  const odd = [bill('a', '2026-10-05', '2026-10-24', 50, { dueDate: null }), bill('b', '2026-10-05', '2026-10-24', 0, { amountDue: null }), bill('c', '2026-11-05', '2026-11-24', -12)];
  assert.deepEqual(plan({ list: odd }), []);
});

test("a bill the provider's next bill still carries as past due was not taken: left, and said why", () => {
  // The Dec bill (Dec 5) carries Oct and Nov unpaid: autopay began after them, or failed.
  const list = [bill('oct', '2026-10-05', '2026-10-24', 194.4), bill('nov', '2026-11-05', '2026-11-24', 171.4, { pastDueCarried: 194.4 }), bill('dec', '2026-12-05', '2026-12-24', 171.4, { pastDueCarried: 365.8 })];
  const r = autopayReview({ bills: list, payments: [], since: d('2026-10-01'), daysBefore: 0, today: d('2026-12-10'), removed: new Set() });
  assert.deepEqual(r.lines, []);
  assert.deepEqual(r.skipped.map(x => [x.statementId, x.reason, x.carriedBy?.statementId, x.carriedBy?.pastDue]), [['oct', 'carried', 'nov', 194.4], ['nov', 'carried', 'dec', 365.8]]);
  // The next bill printed before autopay's day is no word on it.
  const early = [bill('oct', '2026-10-05', '2026-10-24', 194.4), bill('nov', '2026-10-20', '2026-11-24', 171.4, { pastDueCarried: 194.4 })];
  assert.deepEqual(autopayPlan({ bills: early, payments: [], since: d('2026-10-01'), daysBefore: 0, today: d('2026-11-01'), removed: new Set() }).map(x => x.statementId), ['oct']);
  // A next bill that carried nothing: taken.
  const paid = [bill('oct', '2026-10-05', '2026-10-24', 194.4), bill('nov', '2026-11-05', '2026-11-24', 171.4, { pastDueCarried: 0 })];
  assert.deepEqual(autopayPlan({ bills: paid, payments: [], since: d('2026-10-01'), daysBefore: 0, today: d('2026-11-01'), removed: new Set() }).map(x => x.statementId), ['oct']);
});

test('each bill left from the start says why: marked, deleted, already paid', () => {
  const list = bills.map(b => b.id === 'oct' ? { ...b, paidOverride: 'UNPAID' } : b);
  const r = autopayReview({ bills: list, payments: [{ statementId: 'dec', amount: 171.4, paymentDate: d('2026-12-20'), status: 'PAID', notes: null }], since: d('2026-09-01'), daysBefore: 0, today: d('2026-12-28'), removed: new Set(['nov']) });
  assert.deepEqual(r.skipped.map(x => [x.statementId, x.reason]), [['oct', 'marked-unpaid'], ['nov', 'removed'], ['dec', 'covered']]);
  assert.deepEqual(r.lines.map(x => x.statementId), ['sep']);
});

test('a pending payment does not pay the bill: autopay still records it', () => {
  // The paid state leaves a pending payment out, so the bill would read overdue with nothing recorded.
  const payments: AutopayPayment[] = [{ statementId: 'nov', amount: 171.4, paymentDate: d('2026-11-22'), status: 'PENDING', notes: 'Autopay scheduled' }];
  assert.deepEqual(plan({ payments }).map(x => [x.statementId, x.amount]), [['oct', 194.4], ['nov', 171.4]]);
});

test('every bill on autopay that is not recorded says why — set aside, came back, no amount', () => {
  const list = [...bills.slice(0, 3), bill('dec', '2026-12-05', '2026-12-24', 0, { amountDue: null })];
  const payments: AutopayPayment[] = [{ statementId: 'oct', amount: 194.4, paymentDate: d('2026-10-24'), status: 'FAILED', notes: `Autopay ${autopayMarker('oct')}` }];
  const r = autopayReview({ bills: list, payments, since: d('2026-10-01'), daysBefore: 0, today: d('2026-12-26'), removed: new Set(), replaced: new Set(['nov']) });
  assert.deepEqual(r.lines, []);
  assert.deepEqual(r.skipped.map(x => [x.statementId, x.reason]), [['oct', 'returned'], ['nov', 'replaced'], ['dec', 'no-amount']]);
  // Set aside for a payment that still pays it: covered, not "set aside".
  const paidBy: AutopayPayment[] = [{ statementId: 'nov', amount: 171.4, paymentDate: d('2026-11-23'), status: 'PAID', notes: null }];
  const covered = autopayReview({ bills: bills.slice(0, 3), payments: paidBy, since: d('2026-10-01'), daysBefore: 0, today: d('2026-12-26'), removed: new Set(), replaced: new Set(['nov']) });
  assert.deepEqual(covered.skipped.map(x => [x.statementId, x.reason]), [['nov', 'covered']]);
});
