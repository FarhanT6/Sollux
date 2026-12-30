/**
 * A check deposit known only by its total: the tenants who pay by check and whose owed amounts make it exactly are
 * logged on their own (and Undo takes the whole deposit back); two sets that fit wait for the owner; the list offers
 * its answer to record with one tap; another owner's deposit is refused. Made-up tenants, addresses and amounts.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const json = { 'content-type': 'application/json' };
// This scenario asserts the current period. The 25th onward is an advance
// under periodFor(), so keep the fixture inside the current rent period.
const today = new Date();
today.setUTCDate(Math.min(today.getUTCDate(), 12));
const thisMonth = today.toISOString().slice(0, 7);
const first = (m: string) => new Date(`${m}-01T00:00:00.000Z`);
const lastMonth = (() => { const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)); return d.toISOString().slice(0, 7); })();
const twoAgo = (() => { const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 2, 1)); return d.toISOString().slice(0, 7); })();
let keep: typeof import('../../src/services/checkDeposits').keepCheckDeposit;
let n = 0;

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  ({ keepCheckDeposit: keep } = await import('../../src/services/checkDeposits'));
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const park = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Brawley', state: 'CA', zip: '92227', type: 'RESIDENTIAL_SINGLE' } });
  ids.bank = (await db.bankAccount.create({ data: { userId: me.id, name: 'TOTAL CHECKING', bank: 'Example Bank', last4: '4821', accountType: 'CHECKING', watchForRentPayments: true } as any })).id;
  // Spaces at the park, rent due the 1st; three pay by check (last month's checks are on record), one by Zelle.
  const lease = async (space: string, name: string, rent: number, method: string | null) => {
    const unit = await db.unit.create({ data: { propertyId: park.id, unitLabel: `Space ${space}` } });
    const t = await db.tenant.create({ data: { userId: me.id, fullName: name } });
    const l = await db.lease.create({ data: {
      unitId: unit.id, startDate: first(twoAgo), rentAmount: rent, rentDueDay: 1, status: 'ACTIVE', arrearsCaughtUpThrough: first(lastMonth),
      leaseTenants: { create: [{ tenantId: t.id, isPrimary: true }] },
    } as any });
    for (const m of [twoAgo, lastMonth]) {
      await db.rentPayment.create({ data: { leaseId: l.id, amount: rent, periodDate: first(m), paidDate: new Date(first(m).getTime() + 3 * DAY), method: (method ?? 'ZELLE') as any, status: 'RECEIVED' } as any });
    }
    return l.id;
  };
  ids.sp4 = await lease('4', 'Jordan Rivera', 612.4, 'CHECK');
  ids.sp7 = await lease('7', 'Casey Moreno', 745.25, 'CHECK');
  ids.sp9 = await lease('9', 'Sam Okafor', 701.15, 'CHECK');
  ids.sp12 = await lease('12', 'Riley Chen', 701.15, null);
  const other = await db.user.create({ data: { clerkUserId: 'user_other_deposits', email: 'other-deposits@example.com', fullName: 'Other Owner' } as any });
  ids.otherRow = (await db.incomingTransaction.create({ data: { userId: other.id, plaidTransactionId: 'other-dep-1', amount: 100, date: today, name: 'DEPOSIT', channel: 'DEPOSIT', status: 'DEPOSIT' } })).id;
});
after(async () => { if (!skip) await api.stop(); });

const get = (path: string) => fetch(`${api.url}/api${path}`);
const post = (path: string, body: unknown = {}) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: json, body: JSON.stringify(body) });
const line = (amount: number) => ({ bankAccountId: ids.bank, plaidTransactionId: `dep-${++n}`, amount, date: new Date(`${today.toISOString().slice(0, 10)}T00:00:00.000Z`), name: `DEPOSIT ID NUMBER ${490000 + n}` });

test('two check payers make the total exactly: logged on its own, rent for the month, deposited into the account', { skip }, async () => {
  const status = await keep(ids.user, line(612.4 + 745.25));
  assert.equal(status, 'APPLIED');
  const pays = await api.db.rentPayment.findMany({ where: { leaseId: { in: [ids.sp4, ids.sp7] }, periodDate: first(thisMonth) } });
  assert.deepEqual(pays.map(p => [Number(p.amount), p.method, p.bankAccountId]).sort(), [[612.4, 'CHECK', ids.bank], [745.25, 'CHECK', ids.bank]]);
  assert.match(pays[0].notes ?? '', /worked out from the deposit's total/);
  const row = await api.db.incomingTransaction.findFirstOrThrow({ where: { plaidTransactionId: `dep-${n}` } });
  assert.match(row.reviewNote ?? '', /Logged on its own: 2 checks/);
  // Not in the transfers list; in Recorded lately with its Undo, which takes both payments back.
  const list = await (await get('/transactions')).json() as any[];
  assert.equal(list.some(t => t.id === row.id && t.status === 'DEPOSIT'), false);
  const undo = await post(`/transactions/${row.id}/undo`);
  assert.equal(undo.status, 200);
  assert.equal(await api.db.rentPayment.count({ where: { leaseId: { in: [ids.sp4, ids.sp7] }, periodDate: first(thisMonth) } }), 0);
  assert.equal((await api.db.incomingTransaction.findUniqueOrThrow({ where: { id: row.id } })).status, 'DEPOSIT');
});

test('a total another tenant could make too waits for the owner, with the check payer offered', { skip }, async () => {
  // $701.15 is space 9's rent (pays by check) and space 12's (pays by Zelle, but could have mailed a check).
  const status = await keep(ids.user, line(701.15));
  assert.equal(status, 'DEPOSIT');
  const w = await (await get('/deposits/waiting')).json() as any;
  const d = w.waiting.find((x: any) => Math.abs(x.total - 701.15) < 0.005);
  assert.equal(d.answer.status, 'ONE');
  assert.deepEqual(d.answer.picks.map((p: any) => p.leaseId), [ids.sp9]);
  assert.equal(d.answer.alsoFits, true);
  assert.equal(d.answer.sure, false);
});

test('two check payers who owe the same: no answer, the checks are read', { skip }, async () => {
  await api.db.lease.update({ where: { id: ids.sp7 }, data: { rentAmount: 612.4 } });
  const status = await keep(ids.user, line(612.4));
  assert.equal(status, 'DEPOSIT');
  const w = await (await get('/deposits/waiting')).json() as any;
  assert.equal(w.waiting.find((x: any) => x.name === `DEPOSIT ID NUMBER ${490000 + n}`).answer.status, 'SEVERAL');
  await api.db.lease.update({ where: { id: ids.sp7 }, data: { rentAmount: 745.25 } });
});

test('the list offers its answer; Record these records it; Not rent sets one aside and Ignored brings it back', { skip }, async () => {
  // Space 9 alone among the check payers (space 12 pays by Zelle) once the total is space 9's with space 4's.
  const id = (await api.db.incomingTransaction.create({ data: { userId: ids.user, bankAccountId: ids.bank, plaidTransactionId: `dep-${++n}`, amount: 701.15 + 612.4, date: today, name: 'DEPOSIT', channel: 'DEPOSIT', status: 'DEPOSIT' } })).id;
  const w = await (await get('/deposits/waiting')).json() as any;
  const d = w.waiting.find((x: any) => x.id === id);
  assert.equal(d.answer.status, 'ONE');
  assert.deepEqual(d.answer.picks.map((p: any) => p.leaseId).sort(), [ids.sp4, ids.sp9].sort());
  const rec = await post(`/deposits/waiting/${id}/record`, { checks: d.answer.picks.map((p: any) => ({ leaseId: p.leaseId, amount: p.amount, month: p.month, rent: p.rent, utilities: p.utilities })) });
  assert.equal(rec.status, 200);
  assert.equal((await api.db.incomingTransaction.findUniqueOrThrow({ where: { id } })).status, 'APPLIED');
  // Checks that do not add up to the deposit are refused.
  const id2 = (await api.db.incomingTransaction.create({ data: { userId: ids.user, bankAccountId: ids.bank, plaidTransactionId: `dep-${++n}`, amount: 1000, date: today, name: 'DEPOSIT', channel: 'DEPOSIT', status: 'DEPOSIT' } })).id;
  assert.equal((await post(`/deposits/waiting/${id2}/record`, { checks: [{ leaseId: ids.sp7, amount: 745.25, month: thisMonth, rent: 745.25, utilities: 0 }] })).status, 400);
  assert.equal((await post(`/deposits/waiting/${id2}/ignore`)).status, 200);
  assert.equal((await api.db.incomingTransaction.findUniqueOrThrow({ where: { id: id2 } })).status, 'IGNORED');
  assert.equal((await post(`/transactions/${id2}/unignore`)).status, 200);
  assert.equal((await api.db.incomingTransaction.findUniqueOrThrow({ where: { id: id2 } })).status, 'DEPOSIT');
});

test('a deposit already read check by check is not worked out again', { skip }, async () => {
  const day = today.toISOString().slice(0, 10);
  await api.db.appSetting.create({ data: { key: `deposit-read:${ids.user}:${ids.bank}:${day}:${Math.round(745.25 * 100)}`, value: JSON.stringify({ at: new Date().toISOString(), rent: [], reimb: [] }) } });
  assert.equal(await keep(ids.user, line(745.25)), 'APPLIED');
  assert.equal(await api.db.rentPayment.count({ where: { leaseId: ids.sp7, periodDate: first(thisMonth) } }), 0);
});

test('another owner’s deposit is refused', { skip }, async () => {
  assert.equal((await post(`/deposits/waiting/${ids.otherRow}/record`, { checks: [{ leaseId: ids.sp4, amount: 100, month: thisMonth, rent: 100, utilities: 0 }] })).status, 404);
  assert.equal((await post(`/deposits/waiting/${ids.otherRow}/ignore`)).status, 404);
  const w = await (await get('/deposits/waiting')).json() as any;
  assert.equal(w.waiting.some((x: any) => x.id === ids.otherRow), false);
});
