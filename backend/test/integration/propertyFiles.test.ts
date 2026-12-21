/**
 * A property's Documents tab lists every file Sollux holds for it, wherever it was filed — tax bills, its
 * accounts' bill PDFs and notices, the lease and its 3-day notice, a receipt, a citation's pages, a repair
 * photo and its uploads — not the uploads alone; the owner's personal bills, other properties' files and a
 * tax year with no bill stay out. Each opens through a signed link only for its own property. Made-up details.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const get = (path: string) => fetch(`${api.url}/api${path}`);

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const other = await db.property.create({ data: { userId: me.id, address: '77 Sample Ave', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.p = p.id; ids.other = other.id;

  ids.tax = (await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: '2025-26', annualTaxAmount: 1734.56, installment1Due: d('2025-12-10'), documentS3Key: 'u/taxes/p/2025-26.pdf', sourceNote: "the county's tax bill PDF" } })).id;
  await db.taxAssessment.create({ data: { propertyId: p.id, taxYear: '2024-25', annualTaxAmount: 1700, installment1Due: d('2024-12-10') } });

  const power = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Power', providerSlug: 'sample', category: 'ELECTRIC', accountNumber: '4321' } });
  ids.bill = (await db.statement.create({ data: { utilityAccountId: power.id, statementDate: d('2026-10-20'), dueDate: d('2026-11-10'), amountDue: 123.45, pdfS3Key: 'u/statements/power-nov.pdf' } })).id;
  await db.statement.create({ data: { utilityAccountId: power.id, statementDate: d('2026-09-20'), dueDate: d('2026-10-10'), amountDue: 99 } }); // from an email: no PDF
  ids.notice = (await db.serviceNotice.create({ data: { userId: me.id, utilityAccountId: power.id, kind: 'DISCONNECTION', noticeDate: d('2026-11-15'), cutoffDate: d('2026-11-25'), amountDemanded: 222.45, pdfS3Key: 'u/notices/power.pdf' } })).id;
  const ins = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Mutual', providerSlug: 'sample-ins', category: 'INSURANCE' } });
  await db.statement.create({ data: { utilityAccountId: ins.id, statementDate: d('2026-08-01'), dueDate: d('2026-08-20'), amountDue: 640, pdfS3Key: 'u/statements/ins.pdf' } });
  const mine = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'My Phone Co', providerSlug: 'phone', category: 'PHONE', isPersonal: true } });
  ids.personal = (await db.statement.create({ data: { utilityAccountId: mine.id, statementDate: d('2026-11-01'), amountDue: 80, pdfS3Key: 'u/statements/phone.pdf' } })).id;
  const theirs = await db.utilityAccount.create({ data: { propertyId: other.id, providerName: 'Sample Water', providerSlug: 'water', category: 'WATER' } });
  ids.otherBill = (await db.statement.create({ data: { utilityAccountId: theirs.id, statementDate: d('2026-11-01'), amountDue: 50, pdfS3Key: 'u/statements/water.pdf' } })).id;

  const unit = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A' } });
  const tenant = await db.tenant.create({ data: { userId: me.id, fullName: 'Pat Sample' } as any });
  const lease = await db.lease.create({ data: { unitId: unit.id, status: 'ACTIVE', leaseType: 'MONTH_TO_MONTH', rentAmount: 1400, startDate: d('2025-03-01'), documentUrl: 'u/leases/a.pdf', leaseTenants: { create: { tenantId: tenant.id } } } as any });
  ids.rentNotice = (await db.rentNotice.create({ data: { leaseId: lease.id, noticeDate: d('2026-11-06'), lineItems: [], totalDue: 1400, signedByName: 'Owner' } })).id;
  await db.document.create({ data: { userId: me.id, propertyId: p.id, category: 'APPLICATION', title: 'Rental application', s3Key: 'u/docs/app.pdf', linkedType: 'Lease', linkedId: lease.id } });
  ids.upload = (await db.document.create({ data: { userId: me.id, propertyId: p.id, category: 'HOA', title: 'HOA rules', s3Key: 'u/docs/hoa.pdf' } })).id;
  await db.document.create({ data: { userId: me.id, propertyId: other.id, category: 'TAX', title: 'Other property tax letter', s3Key: 'u/docs/other.pdf' } });

  await db.expense.create({ data: { userId: me.id, propertyId: p.id, category: 'REPAIRS_MAINTENANCE', amount: 185, date: d('2026-10-30'), vendor: 'Sample Lock & Key', description: 'Rekey', documentUrl: 'u/expenses/rekey.pdf' } });
  await db.expense.create({ data: { userId: me.id, propertyId: p.id, category: 'REPAIRS_MAINTENANCE', amount: 40, date: d('2026-10-31'), vendor: 'No Receipt Co' } });
  await db.complianceItem.create({ data: { userId: me.id, propertyId: p.id, kind: 'CODE_VIOLATION', title: 'Weeds citation', documents: [{ key: 'u/compliance/1.pdf', name: 'citation.pdf' }] } as any });
  await db.maintenanceRequest.create({ data: { ownerUserId: me.id, propertyId: p.id, title: 'Leaky faucet', description: 'Kitchen', photoKeys: ['u/maint/1.jpg', 'u/maint/2.jpg'] } as any });
});
after(async () => { if (!skip) await api.stop(); });

test("every file of the property, in its drawer; personal bills and other properties' files left out", { skip }, async () => {
  const r = await get(`/properties/${ids.p}/files`);
  assert.equal(r.status, 200, await r.clone().text());
  const { files, counts } = await r.json() as { files: any[]; counts: Record<string, number> };
  const byTitle = (t: string | RegExp) => files.find(f => (typeof t === 'string' ? f.title === t : t.test(f.title)));

  const tax = byTitle('Property tax bill 2025-26');
  assert.ok(tax, 'the tax bill the lookup kept');
  assert.deepEqual([tax.kind, tax.category, tax.tab, tax.uploaded], ['tax-bill', 'TAX', 'Tax', false]);
  assert.match(tax.detail, /\$1,734\.56 · from the county's tax bill PDF/);
  assert.ok(!files.some(f => f.title === 'Property tax bill 2024-25'), 'a year with no bill is not a file');

  const bill = byTitle('Sample Power bill · Oct 2026'); // billed Oct 20 (due Nov 10): named by the month billed
  assert.deepEqual([bill.kind, bill.category, bill.group, bill.detail], ['statement', 'UTILITY', 'Sample Power ···4321', '$123.45 · due Nov 10, 2026']);
  assert.equal(files.filter(f => f.kind === 'statement' && f.group === 'Sample Power ···4321').length, 1, 'a bill known from its email has no file');
  assert.equal(byTitle(/^Sample Mutual bill/).category, 'INSURANCE');
  assert.equal(byTitle(/^Shut-off notice · Sample Power/).category, 'UTILITY');
  assert.ok(!files.some(f => /My Phone Co|Sample Water|Other property/.test(f.title)), 'personal bills and other properties stay out');

  assert.equal(byTitle('Lease agreement · Pat Sample').category, 'LEASE');
  assert.deepEqual([byTitle('3-day notice · Pat Sample').category, byTitle('3-day notice · Pat Sample').kind], ['LEGAL', 'rent-notice']);
  const app = byTitle('Rental application');
  assert.deepEqual([app.category, app.uploaded, app.tab], ['APPLICATION', false, 'Tenants'], "a lease's attachment is the lease's, deleted there");
  assert.equal(byTitle('HOA rules').uploaded, true);
  assert.equal(byTitle('Sample Lock & Key').category, 'EXPENSE_RECEIPT');
  assert.ok(!byTitle('No Receipt Co'), 'an expense with nothing attached is not a file');
  assert.equal(byTitle('Weeds citation').category, 'LEGAL');
  assert.deepEqual(files.filter(f => f.kind === 'repair-photo').map(f => f.title), ['Leaky faucet · photo 1', 'Leaky faucet · photo 2']);

  assert.deepEqual(counts, { TAX: 1, UTILITY: 2, INSURANCE: 1, LEASE: 1, LEGAL: 2, APPLICATION: 1, HOA: 1, EXPENSE_RECEIPT: 1, MAINTENANCE: 2 });
  assert.deepEqual(files.map(f => f.date), [...files.map(f => f.date)].sort().reverse(), 'newest first');
});

test('each file opens through a signed link, and only for its own property', { skip }, async () => {
  const open = (propertyId: string, ref: string) => get(`/properties/${propertyId}/files/open?ref=${encodeURIComponent(ref)}`);
  const tax = await (await open(ids.p, `tax-bill:${ids.tax}`)).json() as any;
  assert.match(tax.url, /u\/taxes\/p\/2025-26\.pdf\?.*(sig|X-Amz-Signature)=/, 'a signed link, never the bare key');
  assert.match(((await (await open(ids.p, `statement:${ids.bill}`)).json()) as any).url, /power-nov\.pdf/);
  assert.match(((await (await open(ids.p, `service-notice:${ids.notice}`)).json()) as any).url, /notices\/power\.pdf/);
  assert.deepEqual(await (await open(ids.p, `rent-notice:${ids.rentNotice}`)).json(), { notice: ids.rentNotice }, 'a 3-day notice is drawn when opened');

  assert.equal((await open(ids.other, `tax-bill:${ids.tax}`)).status, 404, 'not through another property');
  assert.equal((await open(ids.p, `statement:${ids.otherBill}`)).status, 404, "not another property's bill");
  assert.equal((await open(ids.p, `statement:${ids.personal}`)).status, 404, 'not a personal bill');
  assert.equal((await open(ids.p, 'nonsense')).status, 404);
  assert.equal((await open(ids.p, `../etc:${ids.tax}`)).status, 404);
});
