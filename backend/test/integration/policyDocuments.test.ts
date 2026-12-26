/**
 * Insurance is insurance: a premium finance company's account made a loan account is put back as the insurance it
 * pays, its policy filled from the agreement; a policy document fills the policy part by part (premium, taxes and
 * fees, the agency's fee, limits, deductible, the document) and bills the term as the term — an earlier term kept as
 * the account's history; and a property's Documents tab lists the document once. Made-up policy and figures.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const policyDoc = (over: Record<string, unknown> = {}) => ({
  providerName: 'Sample Brokerage', documentKind: 'policy_document', statementDate: '2025-04-22', accountNumber: null,
  insurance: {
    policyNumber: 'SGL1234567', coverageStart: '2025-05-16', coverageEnd: '2026-05-16', termPremium: 1429.43, totalCost: 1504.43, agencyFee: 75,
    installment: null, serviceCharge: null, installmentsRemaining: null, renewedOn: null, insuranceType: 'LIABILITY', carrier: 'Sample Surplus Insurance Co',
    premiumLines: [{ label: 'Premium', amount: 1240 }, { label: 'Surplus Lines Tax', amount: 37.2 }, { label: 'Stamping Fee', amount: 2.23 }, { label: 'Policy Fee', amount: 150 }, { label: 'Agency fee', amount: 75 }],
    coverageLimits: [{ label: 'Each Occurrence', amount: 1_000_000 }, { label: 'General Aggregate', amount: 2_000_000 }], deductible: 1000,
  },
  ...over,
}) as any;

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  ids.user = me.id;
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  ids.property = p.id;
  // Added from a premium finance agreement as a LOAN account, its policy number the agreement's.
  const fin = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Capital Premium Financing', providerSlug: 'gmail-fallback', category: 'LOAN', accountNumber: '****4321' } });
  ids.finance = fin.id;
  await db.loan.create({ data: { userId: me.id, propertyId: p.id, utilityAccountId: fin.id, lender: 'Capital Premium Financing', loanType: 'INSTALLMENT_PLAN', accountLast4: '4321', originalAmount: 1100, downPayment: 500, monthlyPayment: 130, interestRate: 24, originationDate: day('2026-05-15'), isActive: true, notes: 'Premium finance agreement #7654321 — finance charge $90.00 over the term' } });
  // A plain insurance account with a policy that has no term yet.
  const plain = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample Mutual', providerSlug: 'gmail-fallback', category: 'INSURANCE' } });
  ids.plain = plain.id;
  await db.insurancePolicy.create({ data: { propertyId: p.id, utilityAccountId: plain.id, carrier: 'Sample Mutual', premiumAmount: 0 } });
});

after(async () => {
  if (skip) return;
  const queues = await import('../../src/workers/queues') as Record<string, any>;
  for (const q of Object.values(queues)) if (q && typeof q.disconnect === 'function') await Promise.resolve(q.disconnect()).catch(() => {});
  const { db } = await import('../../src/config/db');
  await db.$disconnect().catch(() => {});
  await api.stop();
});

test('a premium finance account made a loan is put back as insurance, its policy from the agreement', { skip }, async () => {
  const { db } = api;
  const { premiumFinanceAsInsurance } = await import('../../src/services/premiumFinanceAccounts');
  assert.deepEqual(await premiumFinanceAsInsurance(), { moved: 1, policies: 1 });
  assert.equal((await db.utilityAccount.findUnique({ where: { id: ids.finance } }))!.category, 'INSURANCE');
  const pol = await db.insurancePolicy.findUnique({ where: { utilityAccountId: ids.finance } });
  assert.equal(pol!.effectiveDate!.toISOString().slice(0, 10), '2026-05-15');
  assert.equal(Number(pol!.termPremium), 1100);
  assert.equal(Number(pol!.downPayment), 500);
  assert.equal(pol!.policyNumber, null);
  // Run again: nothing left to move.
  assert.deepEqual(await premiumFinanceAsInsurance(), { moved: 0, policies: 0 });
});

test('an earlier term on a financed account: kept as its history, its premium a bill a month of the term', { skip }, async () => {
  const { db } = api;
  const { applyPolicyDocument } = await import('../../src/services/pdfImportService');
  const filed = await applyPolicyDocument(ids.finance, policyDoc(), 'docs/earlier-term.pdf');
  assert.equal(filed, 12);
  // The financed term stays the account's; the document's term is history on it.
  const current = await db.insurancePolicy.findUnique({ where: { utilityAccountId: ids.finance } });
  assert.equal(current!.effectiveDate!.toISOString().slice(0, 10), '2026-05-15');
  const past = await db.insurancePolicy.findFirst({ where: { accountRef: ids.finance, utilityAccountId: null } });
  assert.ok(past, 'the earlier term is kept');
  assert.equal(past!.isActive, false);
  assert.equal(past!.carrier, 'Sample Surplus Insurance Co');
  assert.equal(past!.policyNumber, 'SGL1234567');
  assert.equal(Number(past!.termPremium), 1504.43);
  assert.equal(Number(past!.agencyFee), 75);
  assert.equal(Number(past!.liabilityLimit), 1_000_000);
  assert.equal(Number(past!.deductible), 1000);
  assert.equal((past!.premiumLinesJson as any[]).length, 5);
  assert.equal(past!.documentUrl, 'docs/earlier-term.pdf');
  // Long paid for: a bill a month of the term, each its share of every part, adding up to the term's cost.
  const bills = await db.statement.findMany({ where: { utilityAccountId: ids.finance, isScheduled: true }, orderBy: { statementDate: 'asc' } });
  const iso = (d: Date | null) => d!.toISOString().slice(0, 10);
  assert.equal(bills.length, 12);
  assert.equal(Math.round(bills.reduce((t, b) => t + Number(b.amountDue), 0) * 100), 150443);
  assert.deepEqual([iso(bills[0].billingPeriodStart), iso(bills[0].billingPeriodEnd), iso(bills[11].billingPeriodStart), iso(bills[11].billingPeriodEnd)], ['2025-05-16', '2025-06-16', '2026-04-16', '2026-05-16']);
  const raw = bills[8].rawDataJson as any;
  assert.deepEqual(raw.termPremium, { start: '2025-05-16', end: '2026-05-16', share: 9, of: 12, total: 1504.43 });
  assert.deepEqual([raw.chargeBreakdown['Agency fee'], raw.chargeBreakdown['Surplus Lines Tax']], [6.25, 3.1]);
  assert.ok(bills.every(b => Number(b.amountPaid) === Number(b.amountDue)));
  // The next year's costs have January to May of it, billed or paid.
  const { buildLedger } = await import('../../src/lib/costLedger');
  const { lines } = await buildLedger(ids.user, '2026-01', '2026-04', ids.property);
  const line = lines.find(l => l.key === `account:${ids.finance}`)!;
  assert.deepEqual([line.months['2026-02'].charged, line.months['2026-02'].paid], [Number(bills[9].amountDue), Number(bills[9].amountDue)]);
  // Read again: the same bills, the same history policy.
  await applyPolicyDocument(ids.finance, policyDoc(), 'docs/earlier-term.pdf');
  assert.equal(await db.statement.count({ where: { utilityAccountId: ids.finance, isScheduled: true } }), 12);
  assert.equal(await db.insurancePolicy.count({ where: { accountRef: ids.finance, utilityAccountId: null } }), 1);
});

test('the term its premium finance agreement pays gets no bill of its own', { skip }, async () => {
  const { db } = api;
  const { applyPolicyDocument } = await import('../../src/services/pdfImportService');
  const filed = await applyPolicyDocument(ids.finance, policyDoc({ statementDate: '2026-05-10', insurance: { ...policyDoc().insurance, policyNumber: 'SGL1234568', coverageStart: '2026-05-16', coverageEnd: '2027-05-16' } }), 'docs/financed-term.pdf');
  assert.equal(filed, 0);
  const current = await db.insurancePolicy.findUnique({ where: { utilityAccountId: ids.finance } });
  assert.equal(current!.policyNumber, 'SGL1234568');
  assert.equal(current!.documentUrl, 'docs/financed-term.pdf');
  assert.equal(await db.statement.count({ where: { utilityAccountId: ids.finance, isScheduled: true, dueDate: { gte: day('2026-05-01') } } }), 0);
});

test('a policy with no term yet takes the document; the Documents tab lists the file once', { skip }, async () => {
  const { db } = api;
  const { applyPolicyDocument } = await import('../../src/services/pdfImportService');
  await applyPolicyDocument(ids.plain, policyDoc({ insurance: { ...policyDoc().insurance, policyNumber: 'SMU5550001', carrier: null } }), 'docs/plain-policy.pdf');
  const pol = await db.insurancePolicy.findUnique({ where: { utilityAccountId: ids.plain } });
  assert.equal(pol!.policyNumber, 'SMU5550001');
  assert.equal(pol!.premiumFrequency, 'ANNUAL');
  assert.equal(Number(pol!.premiumAmount), 1504.43);
  const { listPropertyFiles } = await import('../../src/services/propertyFiles');
  let files = await listPropertyFiles(ids.user, ids.property);
  // The policy's document once — not again as each bill that carries it.
  assert.equal(files.filter(f => f.kind === 'policy').length, 3);
  assert.equal(files.filter(f => f.kind === 'statement').length, 0);
  // Uploaded on the Documents tab and read onto the policy: the upload stands for the policy.
  const doc = await db.document.create({ data: { userId: ids.user, propertyId: ids.property, category: 'INSURANCE', title: 'policy.pdf', s3Key: 'docs/plain-policy.pdf', linkedType: 'InsurancePolicy', linkedId: pol!.id, notes: 'Read: a liability policy document' } });
  files = await listPropertyFiles(ids.user, ids.property);
  const listed = files.filter(f => f.ref === `document:${doc.id}` || f.ref === `policy:${pol!.id}`);
  assert.deepEqual(listed.map(f => f.kind), ['document']);
  assert.match(listed[0].detail!, /Sample Mutual policy SMU5550001/);
  assert.equal(listed[0].readable, false);
});

test('a term premium still to pay is one bill; paid, it is a bill a month and one payment in parts', { skip }, async () => {
  const { db } = api;
  const { spreadPaidTerms, dropSharesFor } = await import('../../src/services/termPremium');
  const acct = await db.utilityAccount.create({ data: { propertyId: ids.property, providerName: 'Sample Annual Mutual', providerSlug: 'gmail-fallback', category: 'INSURANCE' } });
  const soon = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const end = `${Number(soon.slice(0, 4)) + 1}${soon.slice(4)}`;
  const bill = await db.statement.create({ data: { utilityAccountId: acct.id, statementDate: day(soon), dueDate: day(soon), amountDue: 1200, balance: 1200, isScheduled: true, sourceType: 'MANUAL', rawDataJson: { scheduled: true, chargeBreakdown: { Premium: 1200 }, termPremium: { start: soon, end } } } as any });
  assert.equal(await spreadPaidTerms({ utilityAccountId: acct.id }), 0);
  assert.equal(await db.statement.count({ where: { utilityAccountId: acct.id } }), 1);
  await db.payment.create({ data: { utilityAccountId: acct.id, statementId: bill.id, amount: 1200, paymentDate: day(soon), status: 'PAID' } as any });
  assert.equal(await spreadPaidTerms({ utilityAccountId: acct.id }), 1);
  const rows = await db.statement.findMany({ where: { utilityAccountId: acct.id }, include: { payments: true } });
  assert.equal(rows.length, 12);
  assert.ok(rows.every(r => Number(r.amountDue) === 100 && r.payments.length === 1 && Number(r.payments[0].amount) === 100));
  assert.equal(new Set(rows.map(r => r.payments[0].splitGroupId)).size, 1);
  // The insurer's own bill for the whole term comes: it stands for them all, the payment on it.
  const real = await db.statement.create({ data: { utilityAccountId: acct.id, statementDate: day(soon), dueDate: day(soon), amountDue: 1200, balance: 1200, sourceType: 'MANUAL' } as any });
  assert.equal(await dropSharesFor(real.id), 12);
  assert.equal(await db.payment.count({ where: { statementId: real.id } }), 12);
});
