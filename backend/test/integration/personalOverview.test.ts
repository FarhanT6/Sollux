/** Personal's Overview from real records: what is late and next, whose it is, bank accounts given to a person, and several card payments logged at once. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const TODAY = '2026-12-26';
const D = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const other = await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Someone Else' } });
  const mom = await db.householdMember.create({ data: { userId: me.id, name: 'Rosa' } });
  const home = await db.property.create({ data: { userId: me.id, address: '1200 Elm Grove Ln', city: 'Vista', state: 'CA', zip: '92084', type: 'PRIMARY' } });
  const bank = await db.bankAccount.create({ data: { userId: me.id, name: 'Personal Checking', last4: '6634' } });
  const theirBank = await db.bankAccount.create({ data: { userId: other.id, name: 'Not yours' } });
  const card = (name: string, over: object, st?: object) => db.creditCard.create({ data: { userId: me.id, name, ...over, ...(st ? { statements: { create: st as any } } : {}) } as any });
  const visa = await card('Travel Visa', { last4: '3140', creditLimit: 15_000 }, { closingDate: D('2026-12-01'), dueDate: D('2026-12-20'), newBalance: 14_206.18, minimumPayment: 412 });
  const mc = await card('Rewards Mastercard', { memberId: mom.id, autopay: 'STATEMENT_BALANCE', autopayFromBankAccountId: bank.id }, { closingDate: D('2026-12-11'), dueDate: D('2027-01-06'), newBalance: 823.33, minimumPayment: 35 });
  await card('Closed Card', { status: 'CLOSED' }, { closingDate: D('2026-12-01'), dueDate: D('2026-12-20'), newBalance: 50, minimumPayment: 25 });
  const theirs = await db.creditCard.create({ data: { userId: other.id, name: 'Not yours either' } });
  const auto = await db.loan.create({ data: { userId: me.id, memberId: mom.id, lender: 'Desert Auto Finance', loanType: 'AUTO', isPersonal: true, monthlyPayment: 484.53, currentBalance: 18_000, dueDay: 20, originationDate: D('2024-04-20') } });
  // Paid for November and December: January is next. Logged through the tracker's own rows.
  for (const m of ['2026-11', '2026-12']) await db.loanPayment.create({ data: { loanId: auto.id, date: D(`${m}-19`), periodDate: D(`${m}-01`), amount: 484.53, status: 'PAID' } });
  // The rentals' mortgage is not personal.
  await db.loan.create({ data: { userId: me.id, lender: 'Harborline', loanType: 'MORTGAGE', propertyId: home.id, monthlyPayment: 3000, dueDay: 1 } });
  const phone = await db.utilityAccount.create({ data: { propertyId: home.id, providerName: 'T-Mobile', providerSlug: 'gmail-fallback', category: 'PHONE', isPersonal: true, statements: { create: { statementDate: D('2026-12-14'), dueDate: D('2027-01-06'), amountDue: 186.4 } } } as any });
  await db.utilityAccount.create({ data: { propertyId: home.id, providerName: 'City Water', providerSlug: 'gmail-fallback', category: 'WATER', statements: { create: { statementDate: D('2026-12-14'), dueDate: D('2027-01-06'), amountDue: 80 } } } as any });
  Object.assign(ids, { user: me.id, mom: mom.id, home: home.id, bank: bank.id, theirBank: theirBank.id, visa: visa.id, mc: mc.id, theirs: theirs.id, auto: auto.id, phone: phone.id });
});
after(async () => { if (!skip) await api.stop(); });

const send = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() as any };
};
const overview = async () => (await send('GET', `/personal?today=${TODAY}`)).body;

test('what is due: the late card, then what is next, whose each is, and nothing of the rentals', { skip }, async () => {
  const o = await overview();
  assert.deepEqual(o.due.map((d: any) => [d.name, d.state, d.amount, d.due, d.memberId]), [
    ['Travel Visa', 'late', 412, '2026-12-20', null],
    ['Rewards Mastercard', 'autopay', 823.33, '2027-01-06', ids.mom],
    ['T-Mobile', 'next', 186.4, '2027-01-06', null],
    ['Desert Auto Finance', 'next', 484.53, '2027-01-20', ids.mom],
  ]);
  assert.equal(o.due[1].fromBankAccountId, ids.bank);
  assert.equal(o.due[3].month, '2027-01');
  assert.deepEqual(o.cards.map((c: any) => [c.name, c.limit]), [['Travel Visa', 15_000], ['Rewards Mastercard', null]], 'a closed card is not listed');
  assert.deepEqual(o.bills.map((b: any) => b.provider), ['T-Mobile']);
  assert.deepEqual(o.homes.map((h: any) => h.id), [ids.home]);
  assert.deepEqual([o.banks.length, o.banksNotMarked], [0, 1]);
});

test('a bank account given to a person is on Personal under them, and comes off again', { skip }, async () => {
  assert.equal((await send('POST', '/household/assign', { kind: 'bank', id: ids.theirBank, memberId: null })).status, 404, "someone else's account");
  assert.equal((await send('POST', '/household/assign', { kind: 'bank', id: ids.bank, memberId: ids.mom })).status, 200);
  let o = await overview();
  assert.deepEqual([o.banks.map((b: any) => [b.id, b.memberId]), o.banksNotMarked], [[[ids.bank, ids.mom]], 0]);
  assert.equal((await send('GET', '/household')).body.members[0].linked.banks, 1);
  assert.equal((await send('POST', '/household/assign', { kind: 'bank', id: ids.bank, memberId: ids.mom, personal: false })).status, 200);
  o = await overview();
  assert.deepEqual([o.banks.length, o.banksNotMarked], [0, 1]);
  assert.equal((await api.db.bankAccount.findUnique({ where: { id: ids.bank } }))!.memberId, null);
});

test('several card payments at once: each logged once, a repeat skipped, nothing written when one is not the owner\'s', { skip }, async () => {
  const pay = { cardId: ids.visa, amount: 412, date: TODAY, fromBankAccountId: ids.bank, method: 'ONLINE' };
  assert.equal((await send('POST', '/credit-cards/batch-payments', { items: [pay, { ...pay, cardId: ids.theirs }] })).status, 404);
  assert.equal((await send('POST', '/credit-cards/batch-payments', { items: [{ ...pay, fromBankAccountId: ids.theirBank }] })).status, 404);
  assert.equal(await api.db.cardPayment.count(), 0);
  const first = await send('POST', '/credit-cards/batch-payments', { items: [pay] });
  assert.deepEqual([first.status, first.body.logged.length, first.body.skipped.length], [201, 1, 0]);
  const again = await send('POST', '/credit-cards/batch-payments', { items: [pay] });
  assert.deepEqual([again.body.logged.length, again.body.skipped.length], [0, 1]);
  assert.equal(await api.db.cardPayment.count(), 1);
  assert.ok(!(await overview()).due.some((d: any) => d.id === ids.visa), 'the minimum is paid, so it is no longer late');
});
