/**
 * Every fetch checks its own result, and what Sollux learns is kept by portal software. Made-up portals.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyOutcome } from '../../src/lib/fetchOutcome';
import { vendorOf, routeLabels } from '../../src/lib/portalVendors';
import { playbookNote, exploreBeforePage } from '../../src/services/portalPlaybooks';

const now = new Date('2026-12-05T12:00:00Z');
const base = { runOk: true, error: null, agentSaid: null, filed: [], newest: null, expectedOn: null, now };

test('a run that failed says which way', () => {
  assert.equal(classifyOutcome({ ...base, runOk: false, error: 'The portal rejected the username or password.' }).code, 'SIGN_IN');
  assert.equal(classifyOutcome({ ...base, runOk: false, error: 'Sample Water turned Sollux’s browser away (bot protection, not your password)' }).code, 'BLOCKED');
  assert.equal(classifyOutcome({ ...base, runOk: false, error: 'The agent could not get to the statements. The billing page failed.' }).code, 'NOT_FOUND');
  assert.equal(classifyOutcome({ ...base, runOk: false, error: 'The portal does not list this account under the login it shares with ··1234' }).code, 'NOT_FOUND');
  assert.equal(classifyOutcome({ ...base, runOk: false, error: 'Navigation timeout of 45000 ms exceeded' }).code, 'ERROR');
  assert.equal(classifyOutcome({ ...base, runOk: false, error: 'Cancelled by you.' }).code, 'CANCELLED');
});

test('a run that said it was done is checked against what is on file', () => {
  assert.equal(classifyOutcome({ ...base, filed: [{ pageSaved: false, pdfToCome: false, identity: 'ok' }] }).code, 'GOT');
  assert.equal(classifyOutcome({ ...base, filed: [{ pageSaved: true, pdfToCome: true, identity: 'skipped' }] }).code, 'PAGE_ONLY');
  assert.equal(classifyOutcome({ ...base, filed: [{ pageSaved: true, pdfToCome: false, identity: 'skipped' }] }).code, 'GOT', 'a portal whose pages are the statement');
  assert.equal(classifyOutcome({ ...base, filed: [{ pageSaved: false, pdfToCome: false, identity: 'unsure' }] }).code, 'MISREAD');
  assert.equal(classifyOutcome({ ...base, agentSaid: 'not_listed' }).code, 'NOT_FOUND');
  // Nothing new: fine while the bill is not due; a miss once it is days overdue.
  const newest = { statementDate: new Date('2026-10-20T00:00:00Z'), pageSaved: false, pdfToCome: false };
  assert.equal(classifyOutcome({ ...base, newest, expectedOn: new Date('2026-12-03T00:00:00Z') }).code, 'NOTHING_DUE');
  const miss = classifyOutcome({ ...base, newest, expectedOn: new Date('2026-11-20T00:00:00Z') });
  assert.equal(miss.code, 'MISSING');
  assert.match(miss.detail, /16 days ago/);
  // The newest is still a page whose PDF never came.
  assert.equal(classifyOutcome({ ...base, newest: { statementDate: new Date('2026-11-01T00:00:00Z'), pageSaved: true, pdfToCome: true } }).code, 'PAGE_ONLY');
});

test('portal software by address, else by what the page prints, else the site', () => {
  assert.equal(vendorOf('sample.watersmart.com')?.key, 'watersmart');
  assert.equal(vendorOf('ipn2.paymentus.com')?.key, 'paymentus');
  assert.equal(vendorOf('billing.samplecity.gov', 'Pay your bill … © 2026 Powered by Paymentus')?.key, 'paymentus');
  assert.equal(vendorOf('www.samplewater.org', 'Welcome to Sample Water')?.key, 'site:samplewater.org');
  assert.equal(vendorOf(null), null);
});

test('only plain link texts are kept: no numbers, addresses, names or sign-in buttons', () => {
  assert.deepEqual(routeLabels(['Sign In', 'Billing', 'Billing', '1200 Elm Grove Ln, MFR', 'Hello, Jane', 'Pay Bill', 'Account 123456', 'View Bill PDF', 'jane@example.com']),
    ['Billing', 'Pay Bill', 'View Bill PDF']);
});

test('what the next run is told, and when it looks for a PDF before saving a page', () => {
  const pb = (o: object) => ({ key: 'watersmart', name: 'WaterSmart (VertexOne)', givesPdfs: null, pdfRoute: [], triedNoPdf: [], pdfRuns: 0, pageRuns: 0, failedRuns: 0, ...o });
  assert.equal(playbookNote(null), null);
  assert.match(playbookNote(pb({ pdfRoute: ['Billing', 'Pay Bill', 'View Bill'] }))!, /Billing → Pay Bill → View Bill\. Go that way first/);
  assert.match(playbookNote(pb({ triedNoPdf: ['View Bill'] }))!, /found only the bill's page after opening: View Bill/);
  assert.match(playbookNote(pb({ key: 'site:samplewater.org', pdfRoute: ['Statements'] }))!, /^On this site/);
  assert.equal(exploreBeforePage(null), true);
  assert.equal(exploreBeforePage(pb({ pageRuns: 3 })), false);
  assert.equal(exploreBeforePage(pb({ givesPdfs: false })), false);
});
