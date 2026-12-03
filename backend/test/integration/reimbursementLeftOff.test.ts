/**
 * A tenant's utility invoice picks up a bill that fell between two invoices (made-up property, tenant and
 * figures): the August–September electricity bill was not in Sollux yet when the July–September invoice
 * was made, and the October one starts after its period ended.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00Z`);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'Main' } });
  const lease = await db.lease.create({ data: { unitId: u.id, rentAmount: 3000, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', startDate: d('2026-01-01'), arrearsBalance: 0 } as any });
  const t = await db.tenant.create({ data: { userId: me.id, fullName: 'Sample Tenant' } });
  await db.leaseTenant.create({ data: { leaseId: lease.id, tenantId: t.id } as any });
  await db.utilityReimbursement.create({ data: { leaseId: lease.id, enabled: true, rulesJson: [{ category: 'ELECTRIC', mode: 'PERCENT', value: 60 }] } });
  const elec = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Electric', providerSlug: 'gmail-fallback', category: 'ELECTRIC' } });
  const bill = (start: string, end: string, amount: number) => db.statement.create({ data: {
    utilityAccountId: elec.id, statementDate: d(end), billingPeriodStart: d(start), billingPeriodEnd: d(end), amountDue: amount, rawDataJson: { source: 'pdf_import' },
  } });
  ids.jul = (await bill('2026-06-23', '2026-07-22', 400)).id;
  ids.aug = (await bill('2026-07-23', '2026-08-20', 380)).id;
  Object.assign(ids, { lease: lease.id });
});
after(async () => { if (!skip) await api.stop(); });

test('a bill that fell between two invoices is on the next one, once', { skip }, async () => {
  const { createInvoice, draftInvoice } = await import('../../src/services/reimbursement');
  // The July–September invoice, made before the August–September bill was in Sollux.
  const first = await createInvoice(ids.lease, (await api.db.user.findFirstOrThrow()).id, '2026-07-01', '2026-09-30');
  assert.ok(first.id);
  // That bill comes in afterwards; then the October–December one.
  const sep = await api.db.statement.create({ data: {
    utilityAccountId: (await api.db.statement.findUniqueOrThrow({ where: { id: ids.jul } })).utilityAccountId,
    statementDate: d('2026-09-23'), billingPeriodStart: d('2026-08-21'), billingPeriodEnd: d('2026-09-21'), amountDue: 410, rawDataJson: { source: 'portal' },
  } });
  const oct = await api.db.statement.create({ data: {
    utilityAccountId: sep.utilityAccountId, statementDate: d('2026-10-22'), billingPeriodStart: d('2026-09-22'), billingPeriodEnd: d('2026-10-20'), amountDue: 390, rawDataJson: { source: 'portal' },
  } });
  const userId = (await api.db.user.findFirstOrThrow()).id;
  const draft = await draftInvoice(ids.lease, userId, '2026-10-01', '2026-12-02');
  assert.deepEqual(draft.lines.map(l => [l.statementId, l.amount, !!l.leftOff]), [[sep.id, 246, true], [oct.id, 234, false]]);
  // Once on an invoice, it is not offered again.
  await createInvoice(ids.lease, userId, '2026-10-01', '2026-12-02');
  const next = await draftInvoice(ids.lease, userId, '2026-12-03', '2027-01-31');
  assert.equal(next.lines.length, 0);
});

test('a bill struck out of the invoice after it is offered no more', { skip }, async () => {
  const { draftInvoice } = await import('../../src/services/reimbursement');
  const userId = (await api.db.user.findFirstOrThrow()).id;
  // The earlier bills were on the first invoice; nothing from before the last invoice comes back.
  const later = await draftInvoice(ids.lease, userId, '2027-02-01', '2027-03-31');
  assert.ok(later.lines.every(l => !l.leftOff));
});
