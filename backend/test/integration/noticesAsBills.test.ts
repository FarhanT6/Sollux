/**
 * Late notices filed as bills (made-up water district, account and figures): taken off the bills,
 * tracked as notices with their shut-off date, what was filed against them moved to the bill before.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';
import { lateNoticeText } from '../fixtures/lateNotice';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00Z`);
const TEXTS: Record<string, string> = {
  'n/aug.pdf': lateNoticeText({ mailed: '08/25/2026', cutoff: '9/15/2026', ending: '400.00', penalty: '20.00', total: '420.00' }),
  'n/nov.pdf': lateNoticeText({ mailed: '11/10/2026', cutoff: '12/2/2026', ending: '380.10', penalty: '20.00', total: '400.10' }),
  'b/sep.pdf': 'Current Reading Prior Reading TOTAL CURRENT CHARGES 61.00 www.vidwater.org',
};

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const a = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Vista Irrigation District', providerSlug: 'gmail-fallback', category: 'WATER', billingCadence: 'BIMONTHLY' } });
  const bill = (date: string, amountDue: number, carried: number | null, stated: number, extra: Record<string, unknown> = {}) => db.statement.create({ data: {
    utilityAccountId: a.id, statementDate: d(date), dueDate: d(date), amountDue, pastDueCarried: carried, rawDataJson: { source: 'pdf_import', statedTotalDue: stated }, ...extra,
  } });
  const period = (s: string, e: string) => ({ billingPeriodStart: d(s), billingPeriodEnd: d(e) });
  ids.aug = (await bill('2026-07-29', 400, null, 400, period('2026-05-12', '2026-07-14'))).id;
  // The old way: each late notice a "bill" of its $20 penalty with the past due carried in.
  ids.augNotice = (await bill('2026-08-25', 20, 400, 420, { pdfS3Key: 'n/aug.pdf' })).id;
  await db.payment.create({ data: { utilityAccountId: a.id, statementId: ids.augNotice, amount: 420, paymentDate: d('2026-09-10'), status: 'PAID' } });
  ids.oct = (await bill('2026-09-30', 380.1, null, 380.1, period('2026-07-14', '2026-09-15'))).id;
  ids.novNotice = (await bill('2026-11-10', 20, 380.1, 400.1, { pdfS3Key: 'n/nov.pdf' })).id;
  // A bill that printed no service period, with its PDF: not a notice, left alone.
  ids.other = (await bill('2026-09-05', 61, null, 61, { pdfS3Key: 'b/sep.pdf' })).id;
  Object.assign(ids, { user: me.id, acct: a.id });
});
after(async () => { if (!skip) await api.stop(); });

test('late notices filed as bills are put back as notices; an open one keeps its shut-off date', { skip }, async () => {
  const { repairNoticesFiledAsBills } = await import('../../src/services/noticesAsBills');
  const r = await repairNoticesFiledAsBills({ textOf: async key => TEXTS[key] ?? '', today: d('2026-11-30') });
  assert.deepEqual([r.checked, r.converted], [3, 2], JSON.stringify(r));
  const left = await api.db.statement.findMany({ where: { utilityAccountId: ids.acct }, orderBy: { statementDate: 'asc' }, select: { id: true } });
  assert.deepEqual(left.map(s => s.id), [ids.aug, ids.other, ids.oct]);
  // What was filed against the August notice pays the bill before it now.
  const pay = await api.db.payment.findFirstOrThrow({ where: { utilityAccountId: ids.acct } });
  assert.equal(pay.statementId, ids.aug, 'the bill before the notice');
  const notices = await api.db.serviceNotice.findMany({ where: { userId: ids.user }, orderBy: { noticeDate: 'asc' } });
  assert.equal(notices.length, 2);
  assert.deepEqual(notices.map(n => [n.kind, n.status, n.cutoffDate?.toISOString().slice(0, 10), Number(n.amountDemanded)]), [
    ['DISCONNECTION', 'RESOLVED', '2026-09-15', 420],
    ['DISCONNECTION', 'OPEN', '2026-12-02', 400.1],
  ]);
  // The open notice's shut-off date is on the bill it is about.
  const oct = await api.db.statement.findUniqueOrThrow({ where: { id: ids.oct } });
  assert.equal(oct.penaltyDate?.toISOString().slice(0, 10), '2026-12-02');
  assert.ok(((oct.rawDataJson as any).alerts as string[]).some(a => /discontinued/.test(a)));
  // Once is enough.
  const again = await repairNoticesFiledAsBills({ textOf: async key => TEXTS[key] ?? '', today: d('2026-11-30') });
  assert.equal(again.converted, 0);
});
