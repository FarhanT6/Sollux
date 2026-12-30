/**
 * A card between statements: payments, transactions and statement figures edited and kept when the statement is read
 * again; purchases and payments since the last statement counted once, the next statement taking them over; a connected
 * card's own lines, and payments that left checking for a card.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, TEST_DB, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const DAY = 86_400_000;
const today = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
const ago = (n: number) => new Date(today.getTime() - n * DAY);
const day = (n: number) => ago(n).toISOString().slice(0, 10);
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
const get = async (path: string) => (await send('GET', path)).json() as Promise<any>;
const now = async (card: string) => (await get(`/credit-cards/${card}`)).position.now;
const statement = (card: string, closing: string, newBalance: number, transactions: unknown[]) => send('POST', `/credit-cards/${card}/statements`, { statement: { closingDate: closing, newBalance }, transactions });

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = TEST_DB;
  api = await startApi();
  const db = api.db;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * DAY) } });
  const other = await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Someone Else' } });
  ids.user = me.id;
  ids.checking = (await db.bankAccount.create({ data: { userId: me.id, name: 'Everyday Checking 7788', last4: '7788', bank: 'Example Bank', accountType: 'CHECKING' } })).id;
  ids.card = (await db.creditCard.create({ data: { userId: me.id, name: 'Store Card', issuer: 'Citi', last4: '1111', creditLimit: 5000 } })).id;
  ids.connected = (await db.creditCard.create({ data: { userId: me.id, name: 'Quicksilver', issuer: 'Capital One', last4: '3333' } })).id;
  ids.foreign = (await db.creditCard.create({ data: { userId: other.id, name: 'Not Yours' } })).id;
  ids.foreignPay = (await db.cardPayment.create({ data: { cardId: ids.foreign, date: ago(3), amount: 5 } })).id;
});
after(async () => { if (!skip) await api.stop(); });

const LINES = () => [
  { date: day(45), description: 'PAYMENT THANK YOU', amount: -100, kind: 'PAYMENT', reference: 'REF1234567' },
  { date: day(42), description: 'HARDWARE BARN', amount: 60, kind: 'PURCHASE', category: 'Shopping' },
  { date: day(40), description: 'CORNER CAFE', amount: 12, kind: 'PURCHASE' },
];

test('a payment read from a statement is edited, and reading the statement again keeps the edit and adds nothing', { skip }, async () => {
  assert.equal((await statement(ids.card, day(35), 500, LINES())).status, 201);
  let [p] = await api.db.cardPayment.findMany({ where: { cardId: ids.card } });
  assert.equal(p.method, 'On statement');
  const r = await send('PATCH', `/credit-cards/payments/${p.id}`, { date: day(47), amount: 101.5, fromBankAccountId: ids.checking, confirmation: 'C-99', notes: 'Paid by phone' });
  assert.equal(r.status, 200);
  assert.equal((await statement(ids.card, day(35), 500, LINES())).status, 201);
  const all = await api.db.cardPayment.findMany({ where: { cardId: ids.card } });
  assert.equal(all.length, 1);
  [p] = all;
  assert.deepEqual([Number(p.amount), p.date.toISOString().slice(0, 10), p.confirmation, p.notes, p.fromBankAccountId], [101.5, day(47), 'C-99', 'Paid by phone', ids.checking]);
  assert.ok(p.postedStatementId);
  const shown = (await get(`/credit-cards/${ids.card}`)).payments[0];
  assert.equal(shown.fromBankAccountName, 'Everyday Checking 7788', 'its last four said once');
  // Not a payment of someone else's, and not an amount of nothing.
  assert.equal((await send('PATCH', `/credit-cards/payments/${ids.foreignPay}`, { amount: 1 })).status, 404);
  assert.equal((await send('PATCH', `/credit-cards/payments/${p.id}`, { amount: 0 })).status, 400);
});

test('a transaction and a statement figure are edited, and a second reading leaves them', { skip }, async () => {
  const txns = await api.db.cardTransaction.findMany({ where: { cardId: ids.card, kind: 'PURCHASE' }, orderBy: { date: 'asc' } });
  await send('PATCH', `/credit-cards/transactions/${txns[0].id}`, { category: 'Home improvement' });
  assert.equal((await send('PATCH', `/credit-cards/transactions/${txns[1].id}`, { amount: 14.4, description: 'Corner Cafe with a tip' })).status, 200);
  await statement(ids.card, day(35), 500, LINES());
  const again = await api.db.cardTransaction.findMany({ where: { cardId: ids.card, kind: 'PURCHASE' }, orderBy: { date: 'asc' } });
  assert.deepEqual(again.map(t => [t.id, Number(t.amount), t.category]), [[txns[0].id, 60, 'Home improvement'], [txns[1].id, 14.4, null]]);

  const st = await api.db.cardStatement.findFirst({ where: { cardId: ids.card } });
  const r = await send('PATCH', `/credit-cards/statements/${st!.id}`, { newBalance: 520, minimumPayment: 40, dueDate: day(10) });
  assert.equal(r.status, 200);
  process.env.REDIS_URL ??= 'redis://localhost:6379';
  const { fileCardStatement } = await import('../../src/services/cardIntake');
  await fileCardStatement(ids.user, { creditCard: { last4: '1111', closingDate: day(35), newBalance: 500, minimumPayment: 25, transactions: LINES().map(l => ({ postDate: null, merchant: null, category: null, reference: null, ...l })) } } as any, null, 'again.pdf');
  const kept = await api.db.cardStatement.findUnique({ where: { id: st!.id } });
  assert.deepEqual([Number(kept!.newBalance), Number(kept!.minimumPayment)], [520, 40]);
});

test('between statements: a purchase, a refund and a payment move the balance; the next statement takes them over', { skip }, async () => {
  await send('POST', `/credit-cards/${ids.card}/transactions`, { date: day(20), description: 'Lamp', amount: 90, category: 'Shopping' });
  await send('POST', `/credit-cards/${ids.card}/transactions`, { date: day(18), description: 'Lamp returned', amount: -30, kind: 'CREDIT' });
  await send('POST', `/credit-cards/${ids.card}/payments`, { date: day(15), amount: 200, fromBankAccountId: ids.checking });
  let n = await now(ids.card);
  assert.equal(n.balance, 520 + 90 - 30 - 200);
  assert.deepEqual([n.charges.count, n.credits.count, n.payments.count], [1, 1, 1]);
  const card = (await get('/credit-cards')).cards.find((c: any) => c.id === ids.card);
  assert.equal(card.position.balance, 380, 'the list says the same');
  assert.equal(card.live, undefined);

  // Set from the card's app, then used again.
  await send('PATCH', `/credit-cards/${ids.card}`, { currentBalance: 450, balanceAsOf: day(8) });
  await send('POST', `/credit-cards/${ids.card}/transactions`, { date: day(6), description: 'Fuel', amount: 40 });
  n = await now(ids.card);
  assert.deepEqual([n.source, n.balance, n.notItemized], ['ENTERED', 490, 70]);
  assert.equal((await send('PATCH', `/credit-cards/${ids.card}`, { currentBalance: 1, balanceAsOf: new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10) })).status, 400);

  // The next statement lists them under its own words: the same records, and its balance is the balance.
  const lamp = await api.db.cardTransaction.findFirst({ where: { cardId: ids.card, description: 'Lamp' } });
  await statement(ids.card, day(4), 505, [
    { date: day(19), description: 'LIGHTING STORE #12', amount: 90, kind: 'PURCHASE', category: 'Home improvement' }, { date: day(18), description: 'LIGHTING STORE REFUND', amount: -30, kind: 'CREDIT' },
    { date: day(14), description: 'PAYMENT THANK YOU', amount: -200, kind: 'PAYMENT' }, { date: day(6), description: 'FUEL STOP', amount: 40, kind: 'PURCHASE' }, { date: day(5), description: 'BOOKS', amount: 85, kind: 'PURCHASE' },
  ]);
  n = await now(ids.card);
  assert.deepEqual([n.source, n.balance, n.lines.length], ['STATEMENT', 505, 0]);
  const was = await api.db.cardTransaction.findUnique({ where: { id: lamp!.id } });
  assert.deepEqual([was!.description, was!.category, !!was!.statementId], ['LIGHTING STORE #12', 'Shopping', true]);
  assert.equal(await api.db.cardTransaction.count({ where: { cardId: ids.card, statementId: { not: null }, kind: { not: 'PAYMENT' } } }), 6);
  assert.equal(await api.db.cardPayment.count({ where: { cardId: ids.card } }), 2);
});

test('a connected card: tied by its last four, its lines counted once, a pending one followed, one deleted stays deleted', { skip }, async () => {
  const db = api.db;
  await db.cardStatement.create({ data: { cardId: ids.connected, closingDate: ago(12), newBalance: 300, creditLimit: 4000 } });
  await send('POST', `/credit-cards/${ids.connected}/transactions`, { date: day(9), description: 'Groceries', amount: 55.2 });
  const item = await db.plaidItem.create({ data: { userId: ids.user, plaidItemId: 'item-card', accessTokenEnc: 'x', institutionId: 'ins', institutionName: 'Capital One' } });
  ids.account = (await db.bankAccount.create({ data: { userId: ids.user, plaidItemId: item.id, plaidAccountId: 'acc-card', name: 'Quicksilver', bank: 'Capital One', last4: '3333', accountType: 'CREDIT_CARD' } })).id;
  const { keepBankLines } = await import('../../src/services/bankLines');
  const { syncCards } = await import('../../src/services/cardFeed');
  const map = new Map([['acc-card', ids.account]]);
  const L = (id: string, amount: number, n: number, name: string, o = {}) => ({ transaction_id: id, account_id: 'acc-card', amount, date: day(n), name, pending: false, ...o });
  await keepBankLines(ids.user, map, [
    L('t1', 55.2, 8, 'EXAMPLE MARKET', { personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_GROCERIES' } }), L('t2', 20, 6, 'CORNER CAFE'),
    L('t3', -150, 5, 'CAPITAL ONE MOBILE PYMT', { personal_finance_category: { primary: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } }),
    L('t4', 30, 1, 'DINNER PLACE', { pending: true }), L('t0', 77, 14, 'ON THE STATEMENT ALREADY'),
  ]);
  const r = await syncCards(ids.user);
  assert.equal(r.linked, 1);
  await syncCards(ids.user);
  const rows = async () => (await db.cardTransaction.findMany({ where: { cardId: ids.connected }, orderBy: { date: 'asc' } })).map(t => [t.description, Number(t.amount), t.pending, t.category]);
  assert.deepEqual(await rows(), [['Groceries', 55.2, false, 'Groceries'], ['CORNER CAFE', 20, false, null], ['DINNER PLACE', 30, true, null]]);
  let n = await now(ids.connected);
  assert.deepEqual([n.source, n.balance], ['STATEMENT', 300 + 55.2 + 20 + 30 - 150]);
  await db.bankBalance.create({ data: { bankAccountId: ids.account, balance: 231.5, available: 3738.5, creditLimit: 4000, asOfDate: today, source: 'plaid', syncedAt: new Date() } });
  n = await now(ids.connected);
  assert.deepEqual([n.source, n.balance, n.notItemized, n.pending.amount], ['BANK', 261.5, 6.3, 30]);
  assert.equal((await get(`/credit-cards/${ids.connected}`)).connection.bank, 'Capital One');

  // The dinner posts with its tip, under a new id: the same record. The cafe, deleted, does not come back.
  const cafe = await db.cardTransaction.findFirst({ where: { cardLineId: 't2' } });
  assert.equal((await send('DELETE', `/credit-cards/transactions/${cafe!.id}`)).status, 204);
  await keepBankLines(ids.user, map, [L('t5', 36, 0, 'DINNER PLACE', { pending_transaction_id: 't4' })], ['t4']);
  await syncCards(ids.user);
  assert.deepEqual(await rows(), [['Groceries', 55.2, false, 'Groceries'], ['DINNER PLACE', 36, false, null]]);
  assert.equal(await db.cardPayment.count({ where: { cardId: ids.connected } }), 1);
});

test('a payment that leaves checking for a card: on file it gets its account, otherwise it is logged, once', { skip }, async () => {
  const db = api.db;
  const { syncCards } = await import('../../src/services/cardFeed');
  const bl = (id: string, amount: number, n: number, name: string) => db.bankLine.create({ data: { userId: ids.user, bankAccountId: ids.checking, plaidTransactionId: id, amount, date: ago(n), name } });
  await bl('c1', 150, 4, 'CAPITAL ONE CRCARDPMT 5521 ALEX MORGAN');
  await bl('c2', 75, 1, 'CITI CARD ONLINE PAYMENT 5522 ALEX MORGAN');
  await bl('c3', 75, 1, 'PURCHASE AUTHORIZED ON 12/01 STORE CARD SHOP ANYTOWN CA CARD 7788');
  await syncCards(ids.user); await syncCards(ids.user);
  const paid = await db.cardPayment.findMany({ where: { cardId: ids.connected } });
  assert.deepEqual(paid.map(p => [Number(p.amount), p.cardLineId, p.paidLineId, p.fromBankAccountId]), [[150, 't3', 'c1', ids.checking]]);
  const store = await db.cardPayment.findMany({ where: { cardId: ids.card, amount: 75 } });
  assert.deepEqual(store.map(p => [p.method, p.paidLineId]), [['Seen at the bank', 'c2']]);
  assert.equal((await now(ids.card)).balance, 430);
  // The owner logs it as well: that one is filled in. Deleted, it is not made again.
  const r = await send('POST', `/credit-cards/${ids.card}/payments`, { date: day(2), amount: 75, confirmation: 'WEB-1' });
  assert.equal(((await r.json()) as any).id, store[0].id);
  await send('DELETE', `/credit-cards/payments/${store[0].id}`);
  await syncCards(ids.user);
  assert.equal(await db.cardPayment.count({ where: { cardId: ids.card, amount: 75 } }), 0);
});


test('frozen cards retain utilization but do not add spendable credit', { skip }, async () => {
  const { cardPosition, portfolio } = await import('../../src/services/creditCards');
  const cards = ['ACTIVE', 'FROZEN', 'CLOSED'].map(status => ({
    status, position: cardPosition({ status, currentBalance: 150, creditLimit: 500, balanceAsOf: today, balanceSetAt: today }),
  }));
  assert.deepEqual(cards.map(c => c.position.available), [350, 0, 0]);
  assert.equal(cards[1].position.utilization, 30);
  const totals = portfolio(cards);
  assert.deepEqual([totals.available, totals.limits, totals.debt], [350, 1000, 300]);
});
