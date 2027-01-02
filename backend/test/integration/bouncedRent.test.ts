/**
 * A tenant's check that bounced: marked by hand it comes off their rent (what it paid owed again, back rent it paid down
 * put back), its pending deposit goes, the bank's fee is an expense and the tenant's fee a charge, it is listed as
 * bounced and on the ledger, and Undo puts it back with its own id. The bank's word that a deposit came back (its email,
 * its line) is kept once, marked bounced on its own when it is sure whose, else waits in Needs you to be matched; a
 * bounce marked by hand first is that one. Another owner cannot bounce the owner's payment. Made-up tenants and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';
import { homeToday } from '../../src/lib/rentDueState';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
const today = new Date();
// The home time zone's day, as the app counts it (after 4 pm Pacific the UTC date is already tomorrow).
const todayIso = homeToday();
const thisMonth = todayIso.slice(0, 7);
const first = (m: string) => new Date(`${m}-01T00:00:00.000Z`);
const lastMonth = (() => { const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)); return d.toISOString().slice(0, 7); })();
const daysAgo = (n: number) => new Date(`${new Date(Date.now() - n * DAY).toISOString().slice(0, 10)}T00:00:00.000Z`);
let svc: typeof import('../../src/services/bouncedRent');
let parse: typeof import('../../src/lib/returnedItem').parseReturnedDepositEmail;

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  svc = await import('../../src/services/bouncedRent');
  ({ parseReturnedDepositEmail: parse } = await import('../../src/lib/returnedItem'));
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Oceanside', state: 'CA', zip: '92054', type: 'RESIDENTIAL_MULTI' } });
  ids.property = p.id;
  ids.bank = (await db.bankAccount.create({ data: { userId: me.id, name: 'TOTAL CHECKING', bank: 'Example Bank', last4: '4821', accountType: 'CHECKING', watchForRentPayments: true } as any })).id;
  const lease = async (unitLabel: string, name: string, rent: number, extra: Record<string, unknown> = {}) => {
    const unit = await db.unit.create({ data: { propertyId: p.id, unitLabel } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } });
    return (await db.lease.create({ data: {
      unitId: unit.id, startDate: first(lastMonth), rentAmount: rent, rentDueDay: 1, status: 'ACTIVE', arrearsCaughtUpThrough: first(lastMonth),
      leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] }, ...extra,
    } as any })).id;
  };
  const pay = (leaseId: string, amount: number, paidDaysAgo: number, extra: Record<string, unknown> = {}) => db.rentPayment.create({ data: {
    leaseId, amount, periodDate: first(thisMonth), paidDate: daysAgo(paidDaysAgo), method: 'CHECK', status: 'RECEIVED', bankAccountId: ids.bank, ...extra,
  } as any });
  ids.a = await lease('A', 'Jordan Rivera', 1200);
  ids.payA = (await pay(ids.a, 1200, 3, { notes: 'check #1205' })).id;
  // Logged as deposited 3 days ago: a pending deposit on the account.
  const { pendingForRentCheck } = await import('../../src/services/pendingMoney');
  await pendingForRentCheck(me.id, { id: ids.payA, method: 'CHECK', bankAccountId: ids.bank, paidDate: daysAgo(3), amount: 1200 });
  // B paid back rent: $500 toward it with this check.
  ids.b = await lease('B', 'Casey Moreno', 800);
  ids.payB = (await pay(ids.b, 500, 4, { appliedToArrears: 500, applyTo: 'ARREARS' })).id;
  // C: one check logged as this month and a part of next.
  ids.c = await lease('C', 'Sam Okafor', 950);
  ids.payC1 = (await pay(ids.c, 950, 5)).id;
  ids.payC2 = (await pay(ids.c, 100, 5, { periodDate: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)) })).id;
  // D and E both paid $700 by check into the account; F paid $640 with check #3310, G $640 too.
  ids.d = await lease('D', 'Riley Chen', 700); ids.payD = (await pay(ids.d, 700, 6)).id;
  ids.e = await lease('E', 'Morgan Diaz', 700); ids.payE = (await pay(ids.e, 700, 7)).id;
  ids.f = await lease('F', 'Avery Park', 640); ids.payF = (await pay(ids.f, 640, 8, { notes: 'Check #3310' })).id;
  ids.g = await lease('G', 'Quinn Ellis', 640); ids.payG = (await pay(ids.g, 640, 9)).id;
  const other = await db.user.create({ data: { clerkUserId: 'user_other_bounce', email: 'other-bounce@example.com', fullName: 'Other Owner' } as any });
  ids.other = other.id;
});
after(async () => { if (!skip) await api.stop(); });

const get = (path: string) => fetch(`${api.url}/api${path}`);
const post = (path: string, body: unknown = {}) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });

test('Bounced…: off the rent, pending deposit gone, fees recorded, listed and on the ledger; Undo puts it back with its id', { skip }, async () => {
  const r = await post(`/rent-payments/${ids.payA}/bounced`, { returnedOn: todayIso, reason: 'NSF', bankFee: 12, tenantFee: 25 });
  assert.equal(r.status, 201);
  const db = api.db;
  assert.equal(await db.rentPayment.count({ where: { id: ids.payA } }), 0);
  assert.equal(await db.pendingOutflow.count({ where: { sourceRef: `rent:${ids.payA}`, cleared: false } }), 0);
  const fee = await db.expense.findFirstOrThrow({ where: { propertyId: ids.property, amount: 12 } });
  assert.match(fee.description ?? '', /Returned check fee: Jordan Rivera's \$1,200\.00 check came back \(not enough money/);
  const charge = await db.rentCharge.findFirstOrThrow({ where: { leaseId: ids.a, kind: 'RETURNED' } });
  assert.equal(Number(charge.amount), 25);
  assert.equal(charge.periodDate.toISOString().slice(0, 7), thisMonth);

  const list = await (await get(`/rent-payments/bounced?leaseId=${ids.a}`)).json() as any;
  assert.equal(list.bounced.length, 1);
  assert.equal(list.bounced[0].amount, 1200);
  assert.equal(list.bounced[0].reason, 'NSF');
  assert.equal(list.lastTenantFee, 25);
  // Not among the payments; on the ledger as paid then returned.
  const pays = await (await get(`/rent-payments?leaseId=${ids.a}`)).json() as any[];
  assert.equal(pays.length, 0);
  // From the payment's day on: this year's ledger alone starts after it in the first days of January.
  const ledger = await (await get(`/leases/${ids.a}/ledger?from=${daysAgo(40).toISOString().slice(0, 10)}`)).json() as any;
  const kinds = ledger.ledger?.rows ?? ledger.rows;
  assert.ok(kinds.some((x: any) => x.kind === 'RETURNED' && x.charge === 1200));
  assert.ok(kinds.some((x: any) => x.kind === 'PAYMENT' && /bounced/.test(x.description)));
  const tl = await (await get(`/timeline?leaseId=${ids.a}`)).json() as any;
  assert.ok((tl.items ?? tl).some((i: any) => i.source === 'BOUNCED'));

  const undo = await post(`/rent-payments/bounced/${list.bounced[0].id}/undo`);
  assert.equal(undo.status, 200);
  const back = await db.rentPayment.findUniqueOrThrow({ where: { id: ids.payA } });
  assert.equal(Number(back.amount), 1200);
  assert.equal(back.notes, 'check #1205');
  assert.equal(await db.rentCharge.count({ where: { leaseId: ids.a, kind: 'RETURNED' } }), 0);
  assert.equal(await db.expense.count({ where: { id: fee.id } }), 0);
  assert.equal(await db.bouncedRentPayment.count({ where: { leaseId: ids.a } }), 0);
  assert.equal(await db.pendingOutflow.count({ where: { sourceRef: `rent:${ids.payA}`, cleared: false } }), 1);
});

test('back rent the check paid down is owed again, and off again on Undo', { skip }, async () => {
  const r = await post(`/rent-payments/${ids.payB}/bounced`, { returnedOn: todayIso });
  assert.equal(r.status, 201);
  const b = await r.json() as any;
  assert.equal(Number((await api.db.lease.findUniqueOrThrow({ where: { id: ids.b } })).arrearsBalance), 500);
  await post(`/rent-payments/bounced/${b.id}/undo`);
  assert.equal(Number((await api.db.lease.findUniqueOrThrow({ where: { id: ids.b } })).arrearsBalance), 0);
});

test('one check logged as two payments bounces together; cash cannot bounce', { skip }, async () => {
  const r = await post(`/rent-payments/${ids.payC1}/bounced`, { returnedOn: todayIso, alsoIds: [ids.payC2] });
  assert.equal(r.status, 201);
  const b = await r.json() as any;
  assert.equal(b.amount, 1050);
  assert.equal(b.payments.length, 2);
  assert.equal(await api.db.rentPayment.count({ where: { id: { in: [ids.payC1, ids.payC2] } } }), 0);
  await post(`/rent-payments/bounced/${b.id}/undo`);
  assert.equal(await api.db.rentPayment.count({ where: { id: { in: [ids.payC1, ids.payC2] } } }), 2);
  const cash = await api.db.rentPayment.create({ data: { leaseId: ids.c, amount: 20, periodDate: first(thisMonth), paidDate: daysAgo(1), method: 'CASH', status: 'RECEIVED' } as any });
  assert.equal((await post(`/rent-payments/${cash.id}/bounced`, { returnedOn: todayIso })).status, 400);
});

test('the bank\'s email, sure of the check: marked bounced on its own; its line later is the same return', { skip }, async () => {
  const e = parse('Example Bank <alerts@bank.example>', 'Deposited item returned',
    `A check you deposited into your account ending in 4821 was returned. Item amount: $1,050.00. Reason: Non-sufficient funds. A $15.00 Deposited Item Returned fee was charged.`, today)!;
  assert.ok(e);
  const r = await svc.recordReturnedEmail(ids.user, e, 'msg-bounce-1');
  assert.equal(r.outcome, 'applied');
  const b = await api.db.bouncedRentPayment.findFirstOrThrow({ where: { leaseId: ids.c } });
  assert.equal(Number(b.amount), 1050);
  assert.equal(b.source, 'EMAIL');
  assert.equal(Number(b.bankFee), 15);
  assert.ok(b.bankFeeExpenseId);
  // Told: an alert on the property.
  assert.equal(await api.db.aIInsight.count({ where: { dedupeKey: `bounced:${b.id}` } }), 1);
  // Seen again (the same email, then the bank's line): one return, no second bounce.
  assert.equal((await svc.recordReturnedEmail(ids.user, e, 'msg-bounce-1')).outcome, 'skipped');
  await svc.noteReturnedLine(ids.user, ids.bank, { id: 'tx-ret-1', amount: 1050, date: todayIso, name: 'DEPOSITED ITEM RETURNED' }, 'RETURN');
  const rows = await api.db.returnedDeposit.findMany({ where: { userId: ids.user, amount: 1050 } });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'EMAIL+BANK');
  assert.equal(rows[0].status, 'MATCHED');
  assert.equal(await api.db.bouncedRentPayment.count({ where: { leaseId: ids.c } }), 1);
});

test('not sure whose: waits in Needs you with both checks offered; the owner picks one', { skip }, async () => {
  await svc.noteReturnedLine(ids.user, ids.bank, { id: 'tx-ret-2', amount: 700, date: todayIso, name: 'RETURNED DEPOSIT ITEM' }, 'RETURN');
  const fee = await svc.noteReturnedLine(ids.user, ids.bank, { id: 'tx-fee-2', amount: 12, date: todayIso, name: 'RETURNED DEPOSIT ITEM FEE' }, 'FEE');
  assert.equal(fee, true);
  const list = await (await get('/deposits/returned')).json() as any[];
  const w = list.find(x => x.amount === 700 && x.status === 'WAITING');
  assert.ok(w);
  assert.equal(w.bankFee, 12);
  assert.deepEqual(w.candidates.map((c: any) => c.tenant).sort(), ['Morgan Diaz', 'Riley Chen']);
  const needs = await (await get('/dashboard/needs-you')).json() as any;
  assert.ok((needs.sections ?? needs).some((s: any) => s.key === 'bounced' && s.count >= 1));
  // The wrong amount is refused; the right payment is marked bounced with the bank's fee.
  assert.equal((await post(`/deposits/returned/${w.id}/match`, { paymentIds: [ids.payF] })).status, 400);
  const m = await post(`/deposits/returned/${w.id}/match`, { paymentIds: [ids.payD], tenantFee: 25 });
  assert.equal(m.status, 201);
  const b = await api.db.bouncedRentPayment.findFirstOrThrow({ where: { leaseId: ids.d } });
  assert.equal(Number(b.bankFee), 12);
  assert.equal(Number(b.tenantFee), 25);
  assert.equal((await api.db.returnedDeposit.findUniqueOrThrow({ where: { id: w.id } })).status, 'MATCHED');
});

test('a check number picks the one of two equal checks', { skip }, async () => {
  await svc.noteReturnedLine(ids.user, ids.bank, { id: 'tx-ret-3', amount: 640, date: todayIso, name: 'DEPOSITED ITEM RETURNED CHK 3310' }, 'RETURN');
  assert.equal(await api.db.rentPayment.count({ where: { id: ids.payF } }), 0);
  assert.equal(await api.db.rentPayment.count({ where: { id: ids.payG } }), 1);
});

test('marked bounced by hand first: the bank\'s email later is that one, not a second', { skip }, async () => {
  const r = await post(`/rent-payments/${ids.payA}/bounced`, { returnedOn: todayIso });
  assert.equal(r.status, 201);
  const b = await r.json() as any;
  const e = parse('Example Bank <alerts@bank.example>', 'Deposited item returned', 'A check you deposited into your account ending in 4821 was returned. Item amount: $1,200.00.', today)!;
  await svc.recordReturnedEmail(ids.user, e, 'msg-bounce-2');
  const row = await api.db.returnedDeposit.findFirstOrThrow({ where: { userId: ids.user, amount: 1200 } });
  assert.equal(row.status, 'MATCHED');
  assert.equal(row.bouncedId, b.id);
  assert.equal(await api.db.bouncedRentPayment.count({ where: { leaseId: ids.a } }), 1);
});

test('another owner cannot bounce the owner\'s payment', { skip }, async () => {
  await assert.rejects(svc.markRentBounced(ids.other, [ids.payE], { returnedOn: todayIso }), /not found/i);
  assert.equal(await api.db.rentPayment.count({ where: { id: ids.payE } }), 1);
  assert.equal((await svc.bouncedFor(ids.other, ids.a)).bounced.length, 0);
});
