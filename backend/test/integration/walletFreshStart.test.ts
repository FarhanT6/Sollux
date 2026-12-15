/**
 * Starting a wallet fresh from a day: everything dated before it — rent, bank lines, spending — stays
 * listed but leaves the balance, which is then the balance typed for that day plus what came after.
 * Before, the start date applied to rent alone, so November's withdrawals and spending still counted
 * after a fresh start from December 1. A check counts by the day it came in, its deposit with it.
 * Made-up tenants and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const json = { 'content-type': 'application/json' };

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.user = me.id;
  ids.bank = (await db.bankAccount.create({ data: { userId: me.id, name: 'Business Checking', bank: 'Example Bank', last4: '2222', accountType: 'CHECKING' } as any })).id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_MULTI' } });
  const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A' } });
  const t = await db.tenant.create({ data: { userId: me.id, fullName: 'Sample Tenant' } as any });
  const lease = await db.lease.create({ data: { unitId: u.id, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', rentAmount: 1000, rentDueDay: 1, startDate: d('2025-01-01'), leaseTenants: { create: { tenantId: t.id } } } as any });
  const pay = (paid: string, amount: number, method: string, extra: Record<string, unknown> = {}) => db.rentPayment.create({ data: { leaseId: lease.id, periodDate: d(`${paid.slice(0, 7)}-01`), amount, paidDate: d(paid), method, status: 'RECEIVED', ...extra } as any });
  const { ensureWallets, addMovement } = await import('../../src/services/wallets');
  const ws = await ensureWallets(me.id);
  for (const w of ws) await db.wallet.update({ where: { id: w.id }, data: { startedAt: d('2026-11-01'), openingBalance: 0 } });
  ids.cash = ws.find(w => w.kind === 'CASH')!.id;
  ids.check = ws.find(w => w.kind === 'CHECK')!.id;
  // November: rent in cash, a withdrawal and some spending the owner lost track of.
  await pay('2026-11-03', 1000, 'CASH');
  await addMovement(me.id, ids.cash, { date: d('2026-11-06'), amount: 1600, type: 'SPENT', description: 'Paid the handyman' });
  await addMovement(me.id, ids.cash, { date: d('2026-11-19'), amount: 6000, type: 'FROM_BANK', bankAccountId: ids.bank });
  // December: rent in cash and a deposit.
  await pay('2026-12-02', 2200, 'CASH');
  await addMovement(me.id, ids.cash, { date: d('2026-12-04'), amount: 2000, type: 'TO_BANK', bankAccountId: ids.bank });
  // Checks: one from November deposited in December, one from December still on hand.
  await pay('2026-11-28', 900, 'CHECK', { bankAccountId: ids.bank, depositedAt: d('2026-12-02') });
  await pay('2026-12-05', 950, 'CHECK');
});
after(async () => { if (!skip) await api.stop(); });

const report = async () => (await (await fetch(`${api.url}/api/wallets`)).json()) as { wallets: any[]; total: number };

test('counting from Nov 1, everything counts', { skip }, async () => {
  const cash = (await report()).wallets.find(w => w.kind === 'CASH');
  assert.equal(cash.balance, 1000 - 1600 + 6000 + 2200 - 2000);
  assert.ok(cash.entries.every((e: any) => e.counted));
});

test('a fresh start from Dec 1 keeps November listed but out of the balance', { skip }, async () => {
  const r = await fetch(`${api.url}/api/wallets/start`, { method: 'POST', headers: json, body: JSON.stringify({ date: '2026-12-01', wallets: [{ walletId: ids.cash, openingBalance: 500 }, { walletId: ids.check, openingBalance: 0 }] }) });
  assert.equal(r.status, 200);
  const { wallets } = await r.json() as { wallets: any[] };
  const cash = wallets.find(w => w.kind === 'CASH');
  assert.deepEqual([cash.startedAt, cash.openingBalance], ['2026-12-01', 500]);
  assert.equal(cash.balance, 500 + 2200 - 2000);
  assert.deepEqual([cash.rentIn, cash.movedIn, cash.movedOut], [2200, 0, 2000]);
  // November's three are still there, marked as history.
  const nov = cash.entries.filter((e: any) => e.date < '2026-12-01');
  assert.deepEqual(nov.map((e: any) => [e.date, e.amount, e.counted]), [['2026-11-19', 6000, false], ['2026-11-06', -1600, false], ['2026-11-03', 1000, false]]);
  // Checks: November's check and its December deposit are both history; December's is on hand and counted.
  const check = wallets.find(w => w.kind === 'CHECK');
  assert.equal(check.balance, 950);
  assert.deepEqual(check.onHand.map((c: any) => c.amount), [950]);
  const dep = check.entries.find((e: any) => e.kind === 'CHECK_DEPOSIT');
  assert.deepEqual([dep.date, dep.countsFrom, dep.counted], ['2026-12-02', '2026-11-28', false]);
});

test('another wallet, a day not given, or a bad date is turned away', { skip }, async () => {
  const other = await api.db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Other Owner' } as any });
  const { ensureWallets } = await import('../../src/services/wallets');
  const theirs = (await ensureWallets(other.id))[0];
  const r = await fetch(`${api.url}/api/wallets/start`, { method: 'POST', headers: json, body: JSON.stringify({ date: '2026-12-01', wallets: [{ walletId: theirs.id, openingBalance: 1 }] }) });
  assert.equal(r.status, 404);
  assert.equal(Number((await api.db.wallet.findUnique({ where: { id: theirs.id } }))!.openingBalance), 0);
  const bad = await fetch(`${api.url}/api/wallets/start`, { method: 'POST', headers: json, body: JSON.stringify({ date: 'Dec 1', wallets: [{ walletId: ids.cash, openingBalance: 1 }] }) });
  assert.equal(bad.status, 400);
});
