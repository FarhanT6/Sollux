/**
 * Bills named and placed by the month billed (made-up account and figures): a bill out Dec 14 and due Jan 4 is
 * December's on the Bills page, the account page and in Costs; two bills billed in one month are told apart (the
 * later is next month's when the month before has a bill; the earlier the month before's when it has none); two that
 * cannot be told apart stay, the later reads as the 2nd, and Needs you lists the month.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const get = (path: string) => fetch(`${api.url}/api${path}`).then(r => r.json() as Promise<any>);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Oceanside', state: 'CA', zip: '92054', type: 'RENTAL' } });
  ids.property = p.id;
  const account = async (providerName: string) => (await db.utilityAccount.create({ data: { propertyId: p.id, providerName, providerSlug: 'other', category: 'GAS', accountNumber: '123456-654321' } as any })).id;
  const bill = (utilityAccountId: string, statementDate: string, dueDate: string, amountDue: number) =>
    db.statement.create({ data: { utilityAccountId, statementDate: d(statementDate), dueDate: d(dueDate), amountDue } as any });
  // Gas: Nov 14 (due Dec 4), Dec 4 and Dec 29 (two billed in December, November has its bill).
  ids.gas = await account('Example Gas');
  ids.nov = (await bill(ids.gas, '2025-11-14', '2025-12-04', 40)).id;
  ids.d4 = (await bill(ids.gas, '2025-12-04', '2026-01-04', 61)).id;
  ids.d29 = (await bill(ids.gas, '2025-12-29', '2026-01-19', 55)).id;
  // Water: Oct 2, then Dec 4 and Dec 29 (no November bill), Jan 28.
  ids.water = await account('Example Water');
  ids.w4 = (await bill(ids.water, '2025-12-04', '2025-12-24', 30)).id;
  ids.w29 = (await bill(ids.water, '2025-12-29', '2026-01-18', 31)).id;
  await bill(ids.water, '2025-10-02', '2025-10-22', 29);
  await bill(ids.water, '2026-01-28', '2026-02-17', 32);
  // Trash: Feb 1, Mar 1, Mar 30, Apr 28 — both sides of March have bills of their own.
  ids.trash = await account('Example Trash');
  for (const [s, due] of [['2026-02-01', '2026-02-20'], ['2026-03-01', '2026-03-20'], ['2026-03-30', '2026-04-18'], ['2026-04-28', '2026-05-17']]) await bill(ids.trash, s, due, 20);
});
after(async () => { if (!skip) await api.stop(); });

test('named by the month billed; two in one month told apart', { skip }, async () => {
  const sheet = await get('/bills');
  const stmts = sheet.properties.flatMap((p: any) => p.accounts).flatMap((a: any) => a.statements);
  const month = (id: string) => stmts.find((s: any) => s.id === id)?.billMonth;
  assert.equal(month(ids.nov), '2025-11'); // due in December, billed in November
  assert.equal(month(ids.d4), '2025-12');
  assert.equal(month(ids.d29), '2026-01'); // November has its bill: the later one is January's
  assert.equal(month(ids.w4), '2025-11'); // no November bill: the earlier one is November's
  assert.equal(month(ids.w29), '2025-12');
  const acct = await get(`/utilities/${ids.gas}`);
  assert.equal(acct.statements.find((s: any) => s.id === ids.d29).billMonth, '2026-01');
});

test('Costs charge each bill in its month', { skip }, async () => {
  const ledger = await get('/costs?from=2025-11&to=2026-01');
  const gas = ledger.lines.find((l: any) => l.key === `account:${ids.gas}`);
  assert.deepEqual([gas.months['2025-11'].charged, gas.months['2025-12'].charged, gas.months['2026-01'].charged], [40, 61, 55]);
});

test('two that cannot be told apart: both stay, the later is the 2nd, Needs you lists it', { skip }, async () => {
  const sheet = await get('/bills');
  const trash = sheet.properties.flatMap((p: any) => p.accounts).find((a: any) => a.id === ids.trash);
  const march = trash.statements.filter((s: any) => s.billMonth === '2026-03');
  assert.equal(march.length, 2);
  assert.deepEqual(march.map((s: any) => s.billNth).sort(), [2, null].sort());
  // Needs you looks back six months: the trash account's March is listed only while it is recent.
  const needs = await get('/dashboard/needs-you');
  const recent = new Date(Date.now() - 180 * DAY).toISOString().slice(0, 7) <= '2026-03';
  assert.equal(needs.sections.some((s: any) => s.key === 'bill-months'), recent);
});
