/**
 * A shut-off notice after the newest bill (made-up water district and figures): its balance is that
 * bill's checkpoint, so fees charged since (a door-hanger fee, the notice's penalty) are found before the
 * next bill shows them; and a notice closed by a payment that is later deleted opens again.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
// The dates below are written as the account stood on Dec 1, 2026, the day before the notice's cut-off, and
// moved to today by whole days, so every gap between them stays as written. A closed notice opens again only
// while its cut-off is not long past (`reopenUncoveredNotices`, 14 days), so with the dates fixed the second
// test went red two weeks after Dec 2, 2026.
const DAY = 86_400_000;
const shift = Math.floor(Date.now() / DAY) * DAY - Date.UTC(2026, 11, 1);
const d = (s: string) => new Date(Date.parse(`${s}T00:00:00Z`) + shift);
const ymd = (s: string) => d(s).toISOString().slice(0, 10);
const long = (s: string) => d(s).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const a = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Water District', providerSlug: 'gmail-fallback', category: 'WATER', billingCadence: 'BIMONTHLY' } });
  const bill = (date: string, amountDue: number, carried: number | null, stated: number, extra: Record<string, unknown> = {}) => db.statement.create({ data: {
    utilityAccountId: a.id, statementDate: d(date), dueDate: d(date), amountDue, pastDueCarried: carried, billingPeriodStart: d(date), billingPeriodEnd: d(date),
    rawDataJson: { source: 'pdf_import', statedTotalDue: stated, currentCharges: amountDue, previousBalance: carried, ...extra },
  } });
  // July asked $400; unpaid, its $20 penalty went onto September's bill: $420 carried + $380 = $800.
  ids.jul = (await bill('2026-07-29', 400, null, 400, { paymentsReceived: 0 })).id;
  ids.sep = (await bill('2026-09-30', 380, 420, 800, { paymentsReceived: 0 })).id;
  // The $420 past due paid in October.
  await db.payment.create({ data: { utilityAccountId: a.id, statementId: ids.jul, amount: 420, paymentDate: d('2026-10-20'), status: 'PAID' } });
  Object.assign(ids, { user: me.id, acct: a.id });
});
after(async () => { if (!skip) await api.stop(); });

test("a notice's balance finds the fees charged since the newest bill", { skip }, async () => {
  const { recordNotice } = await import('../../src/services/noticeTracker');
  // The November notice: $380 left of September + a $49 door-hanger fee + its own $20 penalty = $449, shut-off Dec 2.
  const n = await recordNotice(ids.user, ids.acct, {
    documentKind: 'past_due_notice', statementDate: ymd('2026-11-12'), penaltyDate: ymd('2026-12-02'), previousBalance: 449, statedTotalDue: 449, lateFee: 20,
    providerName: 'Sample Water District', alerts: [`Late notice: $449.00 due by 5 PM ${long('2026-12-02')} or water service is discontinued`],
  } as any, { quiet: true });
  assert.equal(n?.status, 'OPEN');
  const sep = await api.db.statement.findUniqueOrThrow({ where: { id: ids.sep } });
  assert.equal(Number(sep.carriedFee), 69, 'the $49 door hanger and the $20 penalty, on the bill they came after');
  const jul = await api.db.statement.findUniqueOrThrow({ where: { id: ids.jul } });
  assert.equal(Number(jul.carriedFee), 20, "July's own penalty, from September's bill");
});

test('a notice closed by a payment that is deleted opens again', { skip }, async () => {
  // Marked paid: a payment dated after the notice covers it, and it closes.
  const marked = await api.db.payment.create({ data: { utilityAccountId: ids.acct, statementId: ids.sep, amount: 1_200, paymentDate: d('2026-11-30'), status: 'PAID', notes: 'Marked paid' } });
  const { resolveAccountNotices } = await import('../../src/services/noticeTracker');
  await resolveAccountNotices(ids.acct);
  assert.equal((await api.db.serviceNotice.findFirstOrThrow({ where: { utilityAccountId: ids.acct } })).status, 'RESOLVED');
  // The mark taken off: the notice is open again.
  const r = await fetch(`${api.url}/api/payments/${marked.id}`, { method: 'DELETE' });
  assert.equal(r.status, 204, await r.text());
  const n = await api.db.serviceNotice.findFirstOrThrow({ where: { utilityAccountId: ids.acct } });
  assert.deepEqual([n.status, n.resolvedReason], ['OPEN', null]);
});
