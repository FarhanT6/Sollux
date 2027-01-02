/**
 * To-dos: a check names only the owner's own things, says in words how Sollux will know, two reminders of
 * one thing are one to-do, one Sollux cannot check is put to the owner once its date has passed (and not
 * again for a week after a no), the email reader's answer is made safe, and only emails that touch the
 * owner's things or ask for something are read. Made-up ids and names.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askOwnerNow, checkWords, cleanCheck, cleanEmailTodos, DUE_PASSED, sameTodo, saysNotDone, type KnownIds } from '../../src/lib/todoChecks';
import { todoPrompt, worthReading, type MailContext } from '../../src/lib/todoMail';

const known: KnownIds = {
  properties: new Set(['p1']), accounts: new Set(['a1']), leases: new Set(['l1']), loans: new Set(['n1']),
  policies: new Set(['y1']), notices: new Set(['o1']), repairs: new Set(['r1']), taxYears: new Set(['t1']),
};
const TODAY = '2026-12-11';

test("a check names only the owner's things, with its dates and amounts as they must be", () => {
  assert.deepEqual(cleanCheck({ kind: 'account_paid', utilityAccountId: 'a1', amount: '120.5', since: '2026-12-01T10:00' }, known, TODAY), { kind: 'account_paid', utilityAccountId: 'a1', amount: 120.5, since: '2026-12-01' });
  assert.deepEqual(cleanCheck({ kind: 'account_paid', utilityAccountId: 'a1' }, known, TODAY), { kind: 'account_paid', utilityAccountId: 'a1', amount: null, since: TODAY });
  assert.equal(cleanCheck({ kind: 'account_paid', utilityAccountId: 'someone-elses' }, known, TODAY), null);
  assert.equal(cleanCheck({ kind: 'loan_paid', loanId: 'n1' }, known, TODAY), null, 'a month is needed');
  assert.deepEqual(cleanCheck({ kind: 'rent_received', leaseId: 'l1', month: '2026-12' }, known, TODAY), { kind: 'rent_received', leaseId: 'l1', month: '2026-12', amount: null });
  assert.deepEqual(cleanCheck({ kind: 'document_added', propertyId: 'p1', words: ['permit', 'x', 7] }, known, TODAY), { kind: 'document_added', propertyId: 'p1', since: TODAY, words: ['permit'] });
  assert.equal(cleanCheck({ kind: 'delete_everything' }, known, TODAY), null);
});

test('how Sollux will know, in words', () => {
  const name = (k: string, id: string) => ({ account: 'Sample Water', lease: 'Unit B', loan: 'Sample Bank', policy: 'the Sample Mutual policy', repair: 'Fix the gate', tax: 'the 2026-27 property tax', notice: 'the Sample Water notice' } as Record<string, string>)[k] ?? id;
  assert.equal(checkWords({ kind: 'account_paid', utilityAccountId: 'a1', amount: 85, since: TODAY }, name), 'Done when a payment of $85.00 to Sample Water is logged');
  assert.equal(checkWords({ kind: 'rent_received', leaseId: 'l1', month: '2026-12' }, name), 'Done when December 2026 rent for Unit B is received');
  assert.equal(checkWords({ kind: 'tax_paid', taxAssessmentId: 't1', installment: 2 }, name), 'Done when installment 2 of the 2026-27 property tax is paid');
  assert.equal(checkWords({ kind: 'repair_closed', repairId: 'r1' }, name), 'Done when the repair "Fix the gate" is completed');
});

test('two reminders of one thing are one to-do; different things are not', () => {
  assert.ok(sameTodo('Schedule the backflow test with the City by Jan 15', 'Schedule backflow test with City by Jan 15'));
  assert.ok(!sameTodo('Schedule the backflow test', 'Pay the water bill'));
  assert.ok(!sameTodo('Renew the policy', 'Renew the business license'));
});

test("one Sollux can't check is put to the owner after its date, not again for a week after a no", () => {
  const now = new Date('2026-12-11T12:00:00Z');
  const base = { status: 'OPEN', checkJson: null, dueDate: new Date('2026-12-09T00:00:00Z'), deniedAt: null, deniedEvidence: null };
  assert.equal(askOwnerNow(base, now), true);
  assert.equal(askOwnerNow({ ...base, dueDate: new Date('2026-12-11T00:00:00Z') }, now), false, 'a day of grace');
  assert.equal(askOwnerNow({ ...base, checkJson: { kind: 'repair_closed', repairId: 'r1' } }, now), false, 'one it can check is checked instead');
  assert.equal(askOwnerNow({ ...base, deniedEvidence: DUE_PASSED, deniedAt: new Date('2026-12-08T00:00:00Z') }, now), false);
  assert.equal(askOwnerNow({ ...base, deniedEvidence: DUE_PASSED, deniedAt: new Date('2026-12-01T00:00:00Z') }, now), true);
  assert.equal(askOwnerNow({ ...base, dueDate: null }, now), false);
});

test("the email reader's answer is made safe", () => {
  const raw = {
    tasks: [
      { email: 1, propertyId: 'p1', title: '  Call the city about the permit  ', dueDate: '2026-12-20', priority: 'URGENT!', category: 'LEGAL', utilityAccountId: 'a1', check: { kind: 'account_paid', utilityAccountId: 'not-mine' } },
      { email: 9, title: 'From an email that was not sent' },
      { email: 2, propertyId: 'someone-elses', title: 'Pay the HOA fine', check: { kind: 'document_added', propertyId: 'p1', words: ['receipt'] } },
    ],
    done: [
      { email: 2, taskId: 'open-1', evidence: 'Payment received, thank you', finished: true }, { email: 1, taskId: 'not-open', evidence: 'x', finished: true },
      // Listed as done, and not: its own answer says so, or its evidence does.
      { email: 1, taskId: 'open-1', evidence: 'A second alert about the same leak', finished: false },
      { email: 1, taskId: 'open-1', evidence: 'The same use as before, no closure shown, kept open instead', finished: true },
    ],
  };
  const r = cleanEmailTodos(raw, 2, known, new Set(['open-1']), TODAY);
  assert.equal(r.tasks.length, 2);
  assert.deepEqual({ ...r.tasks[0], detail: undefined }, { email: 1, propertyId: 'p1', title: 'Call the city about the permit', detail: undefined, dueDate: '2026-12-20', priority: 'NORMAL', category: 'LEGAL', check: null, links: { utilityAccountId: 'a1' } });
  assert.equal(r.tasks[1].propertyId, null, "a property that is not the owner's is dropped");
  assert.deepEqual(r.tasks[1].check, { kind: 'document_added', propertyId: 'p1', since: TODAY, words: ['receipt'] });
  assert.deepEqual(r.done, [{ email: 2, taskId: 'open-1', evidence: 'Payment received, thank you' }]);
});

test("only emails that touch the owner's things or ask for something are read", () => {
  const ctx: MailContext = {
    properties: [{ id: 'p1', name: 'Seaview', address: '1200 Elm Grove Ln', city: 'Riverside' }],
    accounts: [{ id: 'a1', provider: 'Sample Water District', category: 'WATER', last4: '4321', propertyId: 'p1' }],
    leases: [{ id: 'l1', propertyId: 'p1', unit: 'A', tenants: ['Jordan Sample'], tenantEmails: ['jordan@example.com'] }],
    loans: [], policies: [], taxYears: [], repairs: [], open: [{ id: 't1', propertyId: 'p1', title: 'Fix the gate', due: null }],
  };
  assert.ok(worthReading({ from: 'Jordan Sample <jordan@example.com>', subject: 'hi', text: 'the gate is stuck again' }, ctx), 'a tenant');
  assert.ok(worthReading({ from: 'noreply@city.example', subject: 'Notice of inspection at 1200 Elm Grove', text: '' }, ctx), 'the address');
  assert.ok(worthReading({ from: 'clerk@county.example', subject: 'Action required: business license renewal', text: 'Please renew by Jan 31.' }, ctx), 'asks for something');
  assert.ok(!worthReading({ from: 'deals@shop.example', subject: 'New arrivals — 30% off', text: 'Shop the sale. Sale ends Sunday.' }, ctx), 'an offer');
  assert.ok(!worthReading({ from: 'friend@example.com', subject: 'Photos from the trip', text: 'Here they are!' }, ctx), 'nothing of the owner\'s');
  const prompt = todoPrompt(ctx, [{ n: 1, from: 'a', subject: 'b', date: TODAY, text: 'c' }], TODAY);
  assert.match(prompt, /p1: Seaview — 1200 Elm Grove Ln, Riverside/);
  assert.match(prompt, /a1: Sample Water District \(water, ending 4321\) at p1/);
  assert.match(prompt, /t1: Fix the gate/);
  assert.match(prompt, /--- email 1 ---/);
});

test('evidence that says a thing is not done is not evidence that it is', () => {
  for (const e of [
    'A continuation, not new evidence of resolution — no closure shown, kept open instead', 'The leak has not been repaired yet', 'The permit is still pending',
    'The balance remains unpaid', 'No confirmation that the payment was received', 'The city says it isn’t resolved',
  ]) assert.ok(saysNotDone(e), e);
  for (const e of ['Thank you, the violation is closed', 'Payment received Dec 3, confirmation 1042', 'The plumber writes that the leak is fixed and nothing else is leaking', 'Your permit was approved'])
    assert.ok(!saysNotDone(e), e);
});
