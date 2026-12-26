/**
 * A notice said the way its debt works, and a "sender" that is really the owner. Made-up names and addresses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noticeAccountKind, pastDueSince, ownSender, replacedNotices, TENANT_NOTICE, type NoticeOrder } from '../../src/lib/noticeFacts';
import { noticeLabel, noticeLine } from '../../../frontend/src/lib/noticeWords';

const d = (s: string) => new Date(`${s}T12:00:00Z`);

test('the kind of debt a notice is about', () => {
  assert.equal(noticeAccountKind({ category: 'LOAN', providerName: 'Sample Student Loan Servicing', loanType: null }), 'STUDENT_LOAN');
  assert.equal(noticeAccountKind({ category: 'LOAN', providerName: 'Harbor Mortgage Servicing', loanType: null }), 'MORTGAGE');
  assert.equal(noticeAccountKind({ category: 'LOAN', providerName: 'Elm Credit Union', loanType: 'AUTO' }), 'LOAN');
  assert.equal(noticeAccountKind({ category: 'LOAN', providerName: 'Elm Credit Union', loanType: 'MORTGAGE' }), 'MORTGAGE');
  assert.equal(noticeAccountKind({ category: 'CREDIT_CARD', providerName: 'Sample Bank' }), 'CREDIT_CARD');
  assert.equal(noticeAccountKind({ category: 'ELECTRIC', providerName: 'Sample Power' }), 'UTILITY');
  assert.equal(noticeAccountKind(null), 'UTILITY');
});

test('past due since the oldest bill the newest still carries', () => {
  const bills = [
    { dueDate: d('2026-12-01'), amountDue: 500, pastDueCarried: 1000 },
    { dueDate: d('2026-11-01'), amountDue: 500, pastDueCarried: 500 },
    { dueDate: d('2026-10-01'), amountDue: 500, pastDueCarried: 0 },
    { dueDate: d('2026-09-01'), amountDue: 500, pastDueCarried: 0 },
  ];
  assert.equal(pastDueSince(bills)?.toISOString().slice(0, 10), '2026-10-01');
  assert.equal(pastDueSince([{ ...bills[0], pastDueCarried: 0 }, ...bills.slice(1)]), null);
});

const owner = {
  fullName: 'Alex Morgan', payableTo: 'Elm Grove Holdings',
  properties: [{ id: 'p1', label: 'Elm Grove', address: '1200-1210 Elm Grove Ln', ownerEntity: 'Grove Street Partners LLC' }],
};

test("a sender that is really the owner: the property's company, its address as a company, the payee, their name", () => {
  assert.equal(ownSender('Grove Street Partners, LLC', owner)?.why, 'entity');
  const byAddress = ownSender('1200-1210 Elm Grove Ln LLC', owner);
  assert.equal(byAddress?.why, 'address');
  assert.equal(byAddress?.propertyId, 'p1');
  assert.equal(ownSender('1204 ELM GROVE LANE LLC', owner)?.why, 'address');
  assert.equal(ownSender('Elm Grove Holdings', owner)?.why, 'payable-to');
  assert.equal(ownSender('ALEX MORGAN', owner)?.why, 'owner');
  // Real senders.
  assert.equal(ownSender('Sample Power & Gas', owner), null);
  assert.equal(ownSender('1300 Oak Ave LLC', owner), null);
  assert.equal(ownSender(null, owner), null);
});

test("a landlord's notice to a tenant is the owner's own paper", () => {
  assert.ok(TENANT_NOTICE.test('3-Day Notice to Pay Rent or Quit'));
  assert.ok(TENANT_NOTICE.test('THREE DAY NOTICE TO PAY RENT OR QUIT'));
  assert.ok(TENANT_NOTICE.test('Notice of termination of tenancy'));
  assert.ok(!TENANT_NOTICE.test('Final notice: service will be disconnected'));
});

test('said the way each debt works: how late and what comes next, not a shut-off', () => {
  const base = { id: 'n', status: 'OPEN' as const, provider: 'X', accountLast4: null, utilityAccountId: 'a', propertyId: 'p', property: 'Elm Grove', noticeDate: '2026-11-20', cutoffDate: null, amountDemanded: 900, summary: null, resolvedAt: null, resolvedReason: null };
  const mortgage = { ...base, kind: 'PAST_DUE' as const, accountKind: 'MORTGAGE' as const, pastDueSince: '2026-11-01' };
  assert.equal(noticeLabel(mortgage), 'Missed mortgage payment');
  assert.match(noticeLine(mortgage, '2026-12-11').text, /^40 days late · foreclosure can't start until it is over 120 days late \(81 days left\)/);
  const student = { ...base, kind: 'PAST_DUE' as const, accountKind: 'STUDENT_LOAN' as const, pastDueSince: '2026-11-01' };
  assert.match(noticeLine(student, '2026-12-11').text, /reported to the credit bureaus at 90 days late/);
  const card = { ...base, kind: 'PAST_DUE' as const, accountKind: 'CREDIT_CARD' as const, pastDueSince: '2026-10-01' };
  assert.match(noticeLine(card, '2026-12-11').text, /^71 days late · cards are usually charged off at 180 days/);
  // A pay-by date on a loan is a pay-by date, not a shut-off.
  assert.equal(noticeLine({ ...mortgage, cutoffDate: '2026-12-15' }, '2026-12-11').text, 'Pay by Dec 15: in 4 days');
  // No date at all: when it was noticed, not "no cut-off date stated".
  assert.equal(noticeLine({ ...mortgage, pastDueSince: null }, '2026-12-11').text, 'Past due as of the notice of Nov 20');
  // A utility keeps its shut-off.
  const util = { ...base, kind: 'DISCONNECTION' as const, accountKind: 'UTILITY' as const, cutoffDate: '2026-12-11' };
  assert.equal(noticeLabel(util), 'Disconnection');
  assert.equal(noticeLine(util, '2026-12-11').text, 'Shut-off today');
});

test('the newest notice of an account stands; the ones before it are replaced', () => {
  const today = d('2026-12-26');
  const n = (id: string, sent: string, cutoff: string | null, p: Partial<NoticeOrder> = {}): NoticeOrder =>
    ({ id, utilityAccountId: 'a1', provider: 'Sample Power', accountLast4: '7788', kind: 'DISCONNECTION', noticeDate: d(sent), cutoffDate: cutoff ? d(cutoff) : null, createdAt: d(sent), ...p });
  const ids = (list: NoticeOrder[]) => replacedNotices(list, today).map(r => [r.id, r.by.id]);
  // One passed two days ago, one five days ahead: the later letter is the one to answer.
  assert.deepEqual(ids([n('first', '2026-12-10', '2026-12-24'), n('final', '2026-12-21', '2026-12-31')]), [['first', 'final']]);
  // Both passed: the newest still stands.
  assert.deepEqual(ids([n('first', '2026-12-02', '2026-12-16'), n('final', '2026-12-13', '2026-12-23')]), [['first', 'final']]);
  // A newer letter with a nearer date stands, though the older one's is later.
  assert.deepEqual(ids([n('old', '2026-12-01', '2026-12-30'), n('new', '2026-12-20', '2026-12-28')]), [['old', 'new']]);
  // Another account of the same company at the same place keeps its own.
  assert.deepEqual(ids([n('one', '2026-12-10', '2026-12-24'), n('two', '2026-12-21', '2026-12-31', { utilityAccountId: 'a2' })]), []);
  // A past-due reminder does not replace a shut-off notice; a shut-off notice replaces the reminder before it.
  assert.deepEqual(ids([n('shutoff', '2026-12-10', '2026-12-31'), n('reminder', '2026-12-20', null, { kind: 'PAST_DUE' })]), []);
  assert.deepEqual(ids([n('reminder', '2026-12-01', null, { kind: 'PAST_DUE' }), n('shutoff', '2026-12-10', '2026-12-31')]), [['reminder', 'shutoff']]);
  // A newer one that states no date does not hide a date still ahead.
  assert.deepEqual(ids([n('dated', '2026-12-10', '2026-12-31'), n('undated', '2026-12-20', null)]), []);
  // Not on an account yet: the same company and last 4.
  const loose = { utilityAccountId: null };
  assert.deepEqual(ids([n('x', '2026-12-10', '2026-12-24', loose), n('y', '2026-12-21', '2026-12-31', { ...loose, provider: 'SAMPLE POWER' }), n('z', '2026-12-22', '2026-12-31', { ...loose, accountLast4: null })]), [['x', 'y']]);
});
