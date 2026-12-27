/**
 * The demo portfolio (src/demo) loaded from the app the way the team's shared dev login does it
 * (routes/demo.ts, DEMO_LOGINS): every staged situation lands where the app looks for it, the account
 * becomes a demo that nothing fetches from real websites, starting over replaces it, and an account
 * with real records is never touched.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
let userId = '';
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const json = async (method: string, path: string) => (await send(method, path)).json() as Promise<any>;

async function load(): Promise<any> {
  const r = await send('POST', '/demo/load');
  assert.equal(r.status, 202, await r.text());
  for (let i = 0; i < 120; i++) {
    const d = await json('GET', '/demo');
    if (d.status?.state !== 'running') return d;
    await new Promise(res => setTimeout(res, 1000));
  }
  throw new Error('the demo did not finish loading');
}

before(async () => {
  if (skip) return;
  api = await startApi({ DEMO_LOGINS: OWNER.email });
  process.env.DATABASE_URL = TEST_DB;
  userId = (await api.db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } })).id;
});
after(async () => {
  if (skip) return;
  // The scheduler's queues hold Redis connections open: close them so the file ends.
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('the shared dev login loads the demo, and every staged situation is where the app looks', { skip }, async () => {
  const first = await json('GET', '/demo');
  assert.deepEqual([first.isDemo, first.allowed, first.canLoad], [false, true, true]);
  const d = await load();
  assert.equal(d.status.state, 'done', d.status.error);
  assert.ok(d.status.scenarios.length >= 33, `${d.status.scenarios.length} scenarios`);

  const u = await api.db.user.findUniqueOrThrow({ where: { id: userId } });
  assert.deepEqual([u.isDemo, u.subscriptionTier, u.subscriptionStatus], [true, 'PORTFOLIO', 'active']);
  assert.equal(await api.db.property.count({ where: { userId } }), 11);
  assert.equal(await api.db.aiUsage.count({ where: { userId } }), 0, 'no made-up AI spend in a hosted account');

  const needs = await json('GET', '/dashboard/needs-you');
  assert.deepEqual(needs.sections.map((s: any) => s.key).sort(), ['bill-months', 'blocked', 'bounced', 'conflicts', 'deposits', 'fetching', 'figures', 'loan-payments', 'logins', 'review', 'todos', 'transfers']);
  const fees = await json('GET', '/statements/carried-fees');
  assert.ok(fees.rows.filter((r: any) => r.provider === 'City of Imperial').length >= 2, 'the 10% folded into the next bill is found');
  // A payment on file the city had not received: the new bill keeps its past due, and the bill before has the 10%.
  const meter = await api.db.utilityAccount.findFirstOrThrow({ where: { property: { userId }, providerName: 'City of Imperial', serviceLabel: 'Irrigation meter' } });
  const [newest, before] = await api.db.statement.findMany({ where: { utilityAccountId: meter.id }, orderBy: { statementDate: 'desc' }, take: 2 });
  assert.deepEqual([Number(newest!.amountDue), Number(newest!.pastDueCarried)], [61.35, 70.51]);
  assert.equal(Number(before!.carriedFee), 6.41);
  // A water district's late notice is tracked as a shut-off notice, not filed as a bill.
  const vid = await api.db.utilityAccount.findFirstOrThrow({ where: { property: { userId, nickname: 'Quail Run Duplex + ADU' }, providerName: 'Vista Irrigation District' } });
  const notice = await api.db.serviceNotice.findFirst({ where: { utilityAccountId: vid.id, status: 'OPEN' } });
  assert.equal(notice?.kind, 'DISCONNECTION');
  assert.equal(await api.db.statement.count({ where: { utilityAccountId: vid.id, amountDue: 20, billingPeriodStart: null } }), 0, 'no fake bill of the penalty');
  const vidNewest = await api.db.statement.findFirstOrThrow({ where: { utilityAccountId: vid.id }, orderBy: { statementDate: 'desc' } });
  assert.equal(Number(vidNewest.carriedFee), 69, 'the fees charged since the newest bill, from the notice');
  // A bill that fell between two tenant invoices is on the next one.
  const seaD = await api.db.lease.findFirstOrThrow({ where: { unit: { unitLabel: 'D', property: { userId, nickname: 'Seaview Fourplex' } }, status: { not: 'ENDED' } } });
  const { draftInvoice } = await import('../../src/services/reimbursement');
  const today = new Date(); const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const draft = await draftInvoice(seaD.id, userId, monthStart.toISOString().slice(0, 10), today.toISOString().slice(0, 10));
  assert.ok(draft.lines.some(l => l.leftOff), 'the bill left off the last invoice');
  // The trailer park's electric bill against what its spaces paid back: only the newest is short a whole share.
  const payback = await json('GET', '/reimbursements/payback');
  assert.equal(payback.property.name, 'Date Palm Trailer Park');
  const billed = payback.property.months.filter((m: any) => m.billed != null);
  assert.deepEqual(billed.map((m: any) => m.verdict).filter((v: string) => v !== 'even'), ['short', 'short']);
  assert.equal(billed[0].tenants.find((t: any) => t.unit === 'Space 4').paid, 0);
  assert.equal(billed[3].difference, -85);
  const savings = await json('GET', '/insights/savings');
  const kinds = new Set((savings.items ?? savings.savings ?? []).map((s: any) => s.kind));
  for (const k of ['LATE_FEES', 'CARD_FEES', 'RISING_BILL', 'INSURANCE_UP', 'IDLE_SERVICE', 'DUPLICATE_SERVICE', 'HIGH_RATE_LOAN']) assert.ok(kinds.has(k), `savings: ${k}`);
  const loans = await api.db.loan.findMany({ where: { userId }, select: { lender: true, isActive: true, utilityAccountId: true } });
  assert.ok(loans.some(l => l.lender === 'Coastline Credit Union' && l.utilityAccountId), 'the credit-union statements made their loan');
  assert.ok(loans.some(l => l.lender === 'Harbor Premium Financing' && !l.isActive), 'the hand-typed copy of the billed loan is set aside');
});

test('a demo account is never fetched from a real website', { skip }, async () => {
  const { scheduleAllScrapes } = await import('../../src/services/fetchScheduler');
  const r = await scheduleAllScrapes(new Date());
  assert.equal(r.accounts, 0, 'the demo’s accounts with saved logins are left out of the schedule');
});

test('starting over replaces the demo; an account with real records is refused', { skip }, async () => {
  const before = await api.db.statement.count({ where: { utilityAccount: { property: { userId } } } });
  const d = await load();
  assert.equal(d.status.state, 'done', d.status.error);
  assert.equal(await api.db.property.count({ where: { userId } }), 11);
  assert.equal(await api.db.statement.count({ where: { utilityAccount: { property: { userId } } } }), before);
  // The same records, no longer marked as the demo: never cleared.
  await api.db.user.update({ where: { id: userId }, data: { isDemo: false } });
  const refused = await send('POST', '/demo/load');
  assert.equal(refused.status, 409);
  assert.equal(await api.db.property.count({ where: { userId } }), 11);
});
