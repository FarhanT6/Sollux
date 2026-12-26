/**
 * A payment the provider put on the wrong charge: found from the next bill as it is filed (its aging still counts the
 * month the payment was for as two months old) and from the provider's account activity page; the owner gets one
 * alert and one to-do for the payment however it was found; another owner's account is turned away. Made-up company,
 * amounts and confirmations.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const day = (n: number) => daysAgo(n).toISOString().slice(0, 10);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.property = p.id;
  const water = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Water District', providerSlug: 'gmail-fallback', category: 'WATER' } as any });
  ids.water = water.id;
  const bill = (issued: number, amountDue: number, pastDueCarried: number) =>
    db.statement.create({ data: { utilityAccountId: water.id, statementDate: daysAgo(issued), dueDate: daysAgo(issued - 20), amountDue, pastDueCarried } as any });
  await bill(92, 210, 0);
  await bill(62, 245.10, 0);
  // The bill before as it printed: the earlier month unpaid and carried, its own $300.
  await bill(32, 300, 245.10);
  const pay = (n: number, amount: number, confirmationNumber: string) =>
    db.payment.create({ data: { utilityAccountId: water.id, paymentDate: daysAgo(n), amount, confirmationNumber, paymentMethod: 'CARD', status: 'PAID' } as any });
  await pay(85, 210, '400000000010');
  ids.pay = (await pay(16, 245.10, '400000000011')).id;
  const other = await db.user.create({ data: { clerkUserId: 'user_other_credits', email: 'other-credits@example.com', fullName: 'Other Owner' } as any });
  const op = await db.property.create({ data: { userId: other.id, address: '9 Sample Way', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.otherAcct = (await db.utilityAccount.create({ data: { propertyId: op.id, providerName: 'Not Yours Water', providerSlug: 'gmail-fallback', category: 'WATER' } as any })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('the next bill still ages the paid month as two months old: the owner is alerted once, with a to-do and the words to send', { skip }, async () => {
  const { db } = api;
  const svc = await import('../../src/services/providerActivity');
  const s = await db.statement.create({
    data: {
      utilityAccountId: ids.water, statementDate: daysAgo(1), dueDate: daysAgo(-20), amountDue: 325, penaltiesFees: 25, pastDueCarried: 300,
      agingBuckets: { current: 325, days30: 54.90, days60: 245.10, days90plus: 0 },
    } as any,
  });
  const found = await svc.checkBillCredited(s.id);
  assert.deepEqual(found.map(f => [f.kind, f.amount, f.payment?.id]), [['misapplied', 245.10, ids.pay]]);
  const todos = await db.propertyTask.findMany({ where: { userId: ids.user, sourceRef: { startsWith: 'credit:' } } });
  assert.equal(todos.length, 1);
  assert.equal(todos[0].utilityAccountId, ids.water);
  assert.ok(todos[0].title.includes('$245.10'), todos[0].title);
  assert.ok(todos[0].detail?.includes('confirmation 400000000011'), todos[0].detail ?? '');
  const alert = await db.aIInsight.findFirst({ where: { dedupeKey: todos[0].sourceRef } });
  assert.equal(alert?.propertyId, ids.property);
  assert.equal(alert?.severity, 'ALERT');
  // Checked again (the bill read again): nothing new.
  await svc.checkBillCredited(s.id);
  assert.equal(await db.propertyTask.count({ where: { userId: ids.user, sourceRef: { startsWith: 'credit:' } } }), 1);
});

test('the provider\'s activity page shows the same payment on the newer charge: found, with the fee after it, and no second to-do', { skip }, async () => {
  const { db } = api;
  const svc = await import('../../src/services/providerActivity');
  const r = await svc.checkProviderActivity(ids.user, ids.water, {
    charges: [
      { date: day(92), description: 'Regular', amount: 210, balance: 0 },
      { date: day(62), description: 'Regular', amount: null, balance: 245.10 },
      { date: day(32), description: 'Regular', amount: null, balance: 54.90 },
      { date: day(1), description: 'Additional Service Charge', amount: null, balance: 25 },
    ],
    payments: [{ date: day(84), amount: 210 }, { date: day(15), amount: 245.10 }],
  }, { owedNow: 54.90 });
  assert.ok(r);
  const wrong = r.findings.find(f => f.kind === 'misapplied');
  assert.equal(wrong?.charge?.date, day(62));
  assert.equal(wrong?.wentTo?.date, day(32));
  assert.equal(wrong?.payment?.confirmation, '400000000011');
  assert.ok(r.findings.some(f => f.kind === 'fee_after' && f.amount === 25));
  assert.ok(r.message?.includes('Please remove it'));
  assert.equal(r.alerted, 0);
  assert.equal(await db.propertyTask.count({ where: { userId: ids.user, sourceRef: { startsWith: 'credit:' } } }), 1);
});

test('another owner\'s account: nothing', { skip }, async () => {
  const svc = await import('../../src/services/providerActivity');
  assert.equal(await svc.checkProviderActivity(ids.user, ids.otherAcct, { charges: [], payments: [] }), null);
  const res = await fetch(`${api.url}/api/utilities/${ids.otherAcct}/provider-activity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Payments 12/07/2026 $10.00' }) });
  assert.equal(res.status, 404);
});
