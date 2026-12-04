/**
 * Every fetch checks its own result, and Sollux learns by portal software (made-up accounts and portals):
 * a run that saved only the bill's page is PAGE_ONLY and the software's playbook keeps the links it tried;
 * a run that downloaded the PDF on another utility's portal on the same software teaches the route, which
 * the next run on any of them is told; failures group by software and kind for the auditor; the account
 * shows how its bills come in, and Needs you asks the owner only for what only they can do.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } });
  const p = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Riverside', state: 'CA', zip: '92501', type: 'RESIDENTIAL_SINGLE' } });
  const water = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Sample City Water', providerSlug: 'gmail-fallback', category: 'WATER', loginUrl: 'https://samplecity.watersmart.com/', usernameEnc: 'x', passwordEnc: 'x' } });
  const other = await db.utilityAccount.create({ data: { propertyId: p.id, providerName: 'Other Town Water', providerSlug: 'gmail-fallback', category: 'WATER', loginUrl: 'https://othertown.watersmart.com/', usernameEnc: 'x', passwordEnc: 'x' } });
  for (const [a, n] of [[water.id, 70], [water.id, 40], [other.id, 45]] as const) await db.statement.create({ data: { utilityAccountId: a, statementDate: daysAgo(n), dueDate: daysAgo(n - 20), amountDue: 80, pdfS3Key: `k/${a}/${n}.pdf`, rawDataJson: { source: 'portal', statedTotalDue: 80 } } });
  await db.gmailToken.create({ data: { userId: me.id, accessToken: 'x', refreshToken: 'x', expiresAt: new Date(Date.now() + DAY), email: 'owner-inbox@example.com' } });
  Object.assign(ids, { user: me.id, water: water.id, other: other.id });
});
after(async () => { if (!skip) await api.stop(); });

const vendor = { key: 'watersmart', name: 'WaterSmart (VertexOne)' };

test('a run that saved only the page: PAGE_ONLY, and the software keeps the links it tried', { skip }, async () => {
  const { recordRunOutcomes, expectedBefore } = await import('../../src/services/fetchOutcomes');
  const page = await api.db.statement.create({ data: { utilityAccountId: ids.water, statementDate: daysAgo(10), dueDate: daysAgo(-10), amountDue: 82, pdfS3Key: 'k/page.pdf', rawDataJson: { source: 'portal', pageSaved: true, pdfToCome: true } } });
  const expected = await expectedBefore([ids.water]);
  const out = await recordRunOutcomes({
    accounts: [{ id: ids.water, last4: '' }], expected,
    run: { ok: true, filed: 1, review: 0, applied: 0, downloads: 1, summary: '', filedList: [{ accountId: ids.water, statementDate: page.statementDate.toISOString().slice(0, 10) }], vendor, host: 'samplecity.watersmart.com', via: 'COMPUTER', route: { toPdf: null, clicked: ['Billing', 'View Bill', '1200 Elm Grove Ln'] }, gotPdf: false, savedPage: true },
  });
  assert.deepEqual(out.map(o => o.code), ['PAGE_ONLY']);
  const pb = await api.db.portalPlaybook.findUniqueOrThrow({ where: { key: 'watersmart' } });
  assert.deepEqual(pb.triedNoPdf, ['Billing', 'View Bill'], 'link texts only, no address');
  assert.equal(pb.pageRuns, 1);
});

test('the PDF found on another utility on the same software teaches the route every run is told', { skip }, async () => {
  const { recordRunOutcomes } = await import('../../src/services/fetchOutcomes');
  const pdf = await api.db.statement.create({ data: { utilityAccountId: ids.other, statementDate: daysAgo(12), dueDate: daysAgo(-8), amountDue: 64, pdfS3Key: 'k/real.pdf', rawDataJson: { source: 'portal', statedTotalDue: 64 } } });
  const out = await recordRunOutcomes({
    accounts: [{ id: ids.other, last4: '' }], expected: new Map(),
    run: { ok: true, filed: 1, review: 0, applied: 0, downloads: 1, summary: '', filedList: [{ accountId: ids.other, statementDate: pdf.statementDate.toISOString().slice(0, 10) }], vendor, host: 'othertown.watersmart.com', via: 'CLOUD', route: { toPdf: ['Billing', 'Pay Bill', 'View Statement'], clicked: ['Billing', 'Pay Bill', 'View Statement'] }, gotPdf: true },
  });
  assert.deepEqual(out.map(o => o.code), ['GOT']);
  const { playbookFor, playbookNote, softwareGivesPdfs } = await import('../../src/services/portalPlaybooks');
  const pb = await playbookFor(vendor);
  assert.equal(pb?.givesPdfs, true);
  assert.match(playbookNote(pb)!, /Billing → Pay Bill → View Statement/);
  assert.equal(await softwareGivesPdfs('anothercity.watersmart.com'), true);
});

test('failures group by software and kind; the account shows its fallback; Needs you asks only for what the owner can do', { skip }, async () => {
  const { recordRunOutcomes, outcomeGroups } = await import('../../src/services/fetchOutcomes');
  for (let k = 0; k < 2; k++) await recordRunOutcomes({ accounts: [{ id: ids.water, last4: '' }], expected: new Map(), run: { ok: false, filed: 0, review: 0, applied: 0, downloads: 0, summary: '', error: 'The agent could not get to the statements. The billing page failed.', vendor, host: 'samplecity.watersmart.com', via: 'COMPUTER', route: { toPdf: null, clicked: [] } } });
  const g = await outcomeGroups({ property: { userId: ids.user } });
  assert.deepEqual(g.groups.map(x => [x.vendor, x.code, x.accounts]), [['watersmart', 'NOT_FOUND', 1]]);
  assert.equal(g.groups[0].software, 'WaterSmart (VertexOne)');
  const counts = await outcomeGroups({ property: { userId: ids.user } }, 14, false);
  assert.equal((counts.groups[0] as any).providers, undefined, 'numbers only for every owner');

  const acct = await fetch(`${api.url}/api/utilities/${ids.water}`).then(r => r.json() as Promise<any>);
  assert.equal(acct.lastOutcome.code, 'NOT_FOUND');
  assert.equal(acct.fetchLadder.rung, 'EMAIL');
  assert.equal(acct.fetchLadder.action.kind, 'paperless');
  const ny = await fetch(`${api.url}/api/dashboard/needs-you`).then(r => r.json() as Promise<any>);
  const fetching = ny.sections.find((s: any) => s.key === 'fetching');
  assert.ok(fetching && fetching.items.some((i: any) => /Sample City Water/.test(i.title) && /paperless/.test(i.detail)), JSON.stringify(ny.sections.map((s: any) => s.key)));
  // The other utility on the same software is fine: not asked about.
  assert.ok(!fetching.items.some((i: any) => /Other Town Water/.test(i.title)));
});
