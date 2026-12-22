/**
 * The saved route to a statement: detours taken out of what the agent did, and when the bill the route brought in
 * is all there was to fetch (the run then needs no AI step). Made-up pages and dates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withoutDetours, cycleDaysOf, routeGotTheBill, type RouteStep } from '../../src/lib/fetchRoute';

const click = (label: string, href?: string): RouteStep => ({ tool: 'click', target: { label, href } });
const HOME = 'https://billing.example-water.org/utilities';

test('a detour that left the page and came back is taken out; the way on is kept', () => {
  // Replayed sign-in (2 steps), then the agent: the services menu, Add or remove accounts, back Home, View bill.
  const steps = [{ tool: 'fill_login' }, click('Log in'), click('Member services'), click('Add or remove accounts'), click('Home'), click('View bill')];
  const urls = ['', '', HOME, `${HOME}/accounts/manage`, HOME, `${HOME}/accounts/viewbill/current`];
  const kept = withoutDetours(steps, urls, 2, HOME);
  assert.deepEqual(kept.map(s => s.target?.label ?? s.tool), ['fill_login', 'Log in', 'View bill']);
});

test('a menu opened on the same page is not a detour', () => {
  const steps = [click('Billing'), click('Billing history')];
  const urls = [HOME, `${HOME}/billing/history`];
  assert.equal(withoutDetours(steps, urls, 0, HOME).length, 2);
});

test('a second visit to a menu after a detour keeps the second one', () => {
  const steps = [click('Account'), click('Profile'), click('Back'), click('Account'), click('Billing history')];
  const urls = [HOME, `${HOME}/profile`, HOME, HOME, `${HOME}/billing/history`];
  assert.deepEqual(withoutDetours(steps, urls, 0, HOME).map(s => s.target?.label), ['Account', 'Billing history']);
});

test('a loop that picked an account or typed something is kept', () => {
  const steps = [click('Switch account'), click('Account 1234567'), click('Billing')];
  const urls = [`${HOME}/switch`, HOME, `${HOME}/billing`];
  assert.equal(withoutDetours(steps, urls, 0, HOME).length, 3);
  const typed = [{ tool: 'type', target: { label: 'Search' }, text: 'x' }, click('Home'), click('Billing')];
  assert.equal(withoutDetours(typed, [`${HOME}/search`, HOME, `${HOME}/billing`], 0, HOME).length, 3);
});

test("an account's cycle is the middle gap between its bills", () => {
  const d = (s: string) => new Date(`${s}T12:00:00Z`);
  assert.equal(cycleDaysOf([d('2026-11-24'), d('2026-10-24'), d('2026-09-24'), d('2026-08-25')]), 30);
  assert.equal(cycleDaysOf([d('2026-11-20'), d('2026-09-20'), d('2026-07-21'), d('2026-05-20')]), 61);
  assert.equal(cycleDaysOf([d('2026-11-20')]), 31);
});

test('the bill the route brought in finishes the run only when it is the one due and nothing is missing', () => {
  // The next monthly bill after the one on file: done.
  assert.equal(routeGotTheBill({ since: '2026-10-24', got: '2026-11-24', was: 'new', cycleDays: 31 }), true);
  // Already on file: the route may have opened last month's bill — the agent checks.
  assert.equal(routeGotTheBill({ since: '2026-10-24', got: '2026-11-24', was: 'on-file', cycleDays: 31 }), false);
  // Two bills since the one on file: the one between is missing.
  assert.equal(routeGotTheBill({ since: '2026-09-24', got: '2026-11-24', was: 'new', cycleDays: 31 }), false);
  // Older than what is on file, or nothing on file to judge by.
  assert.equal(routeGotTheBill({ since: '2026-10-24', got: '2026-10-24', was: 'updated', cycleDays: 31 }), false);
  assert.equal(routeGotTheBill({ since: null, got: '2026-11-24', was: 'new', cycleDays: 31 }), false);
  // A bimonthly bill two months on.
  assert.equal(routeGotTheBill({ since: '2026-09-20', got: '2026-11-20', was: 'new', cycleDays: 61 }), true);
});

test('accounts a shared sign-in never got to are the ones followed up', async () => {
  const { notReachedOf } = await import('../../src/lib/fetchRoute');
  const also = [{ id: 'a', last4: '1111' }, { id: 'b', last4: '2222' }, { id: 'c', last4: '3333' }, { id: 'd', last4: '4444' }, { id: 'e', last4: '' }];
  const r = { ok: true, filedFor: { a: 1 }, accountResults: { '2222': 'nothing_new', '3333': 'not_listed', '4444': 'not_checked' } };
  assert.deepEqual(notReachedOf(r, also).map(o => o.id), ['d', 'e']);
  assert.deepEqual(notReachedOf({ ...r, ok: false }, also), []);
});

test('what the agent said is read by account id, so two accounts sharing a last 4 keep their own', async () => {
  const { notReachedOf, agentSaid } = await import('../../src/lib/fetchRoute');
  const also = [{ id: 'x', last4: '2001' }, { id: 'y', last4: '2001' }];
  const r = { ok: true, resultsById: { x: 'nothing_new' }, accountResults: { '2001': 'nothing_new' } };
  assert.equal(agentSaid(r, also[0]), 'nothing_new');
  assert.deepEqual(notReachedOf(r, also).map(o => o.id), ['y']);
  // A run from before ids were kept: by last 4.
  assert.equal(agentSaid({ accountResults: { '1111': 'downloaded' } }, { id: 'q', last4: '1111' }), 'downloaded');
});

test('a recent bill known only from its email still wants its PDF; an old one, or one saved as figures, does not', async () => {
  const { pdfStillWanted } = await import('../../src/lib/fetchRoute');
  const now = Date.parse('2026-12-22T12:00:00Z');
  const d = (s: string) => new Date(`${s}T12:00:00Z`);
  assert.equal(pdfStillWanted({ statementDate: d('2026-10-29'), pdfS3Key: null, rawDataJson: { emailNotice: true } }, now), true);
  assert.equal(pdfStillWanted({ statementDate: d('2026-06-29'), pdfS3Key: null, rawDataJson: { emailNotice: true } }, now), false, 'over four months old');
  assert.equal(pdfStillWanted({ statementDate: d('2026-10-29'), pdfS3Key: null, rawDataJson: { scraped: true } }, now), false, 'figures from an old connector');
  assert.equal(pdfStillWanted({ statementDate: d('2026-10-29'), pdfS3Key: 'k', rawDataJson: { emailNotice: true } }, now), false, 'its PDF is on file');
  assert.equal(pdfStillWanted({ statementDate: d('2026-10-29'), pdfS3Key: 'k', rawDataJson: { pageSaved: true, pdfToCome: true } }, now), true, 'a saved page standing in');
  assert.equal(pdfStillWanted({ statementDate: d('2026-10-29'), pdfS3Key: 'k', rawDataJson: { pageSaved: true } }, now), false, 'a page that is the statement');
});
