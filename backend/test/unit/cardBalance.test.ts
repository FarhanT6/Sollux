/** A card's balance between statements (lib/cardBalance.ts) and what its bank lines are (lib/cardFeed.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardNow, usualPace, type CardBalanceIn, type CardLine } from '../../src/lib/cardBalance';
import { cardsPaid, feedCategory, feedKind, pairUp, sameCard, type FeedLine } from '../../src/lib/cardFeed';

const at = (s: string) => Date.parse(s);
const line = (o: Partial<CardLine>): CardLine => ({ id: Math.random().toString(36), type: 'CHARGE', day: '2026-12-12', amount: 10, kind: 'PURCHASE', what: 'Shop', pending: false, fed: false, addedAt: at('2026-12-12T18:00:00Z'), ...o });
const pay = (day: string, amount: number, o: Partial<CardLine> = {}) => line({ type: 'PAYMENT', kind: 'PAYMENT', day, amount: -amount, addedAt: at(`${day}T18:00:00Z`), ...o });
const st: CardBalanceIn['statement'] = { day: '2026-12-05', balance: 1000, lines: [], linesRead: true };
const none = { entered: null, bank: null };

test('from the statement: purchases since raise it, payments and refunds lower it', () => {
  const r = cardNow({ statement: st, ...none, lines: [line({ amount: 80 }), line({ amount: -15.5, kind: 'CREDIT' }), pay('2026-12-20', 400)] });
  assert.equal(r.balance, 664.5);
  assert.equal(r.source, 'STATEMENT');
  assert.deepEqual([r.charges, r.credits, r.payments], [{ amount: 80, count: 1 }, { amount: 15.5, count: 1 }, { amount: 400, count: 1 }]);
  assert.equal(r.notItemized, 0);
});

test('made before the closing day it is on the statement, unless its last days and not among its lines', () => {
  assert.equal(cardNow({ statement: st, ...none, lines: [line({ day: '2026-11-20', amount: 50 })] }).balance, 1000);
  assert.equal(cardNow({ statement: st, ...none, lines: [pay('2026-12-04', 200)] }).balance, 800, 'paid the day before it closed: still on its way');
  assert.equal(cardNow({ statement: { ...st, linesRead: false }, ...none, lines: [pay('2026-12-04', 200)] }).balance, 1000, 'its lines never read: nothing says it is missing');
  assert.equal(cardNow({ statement: { ...st, lines: [{ day: '2026-12-03', amount: -200.1 }] }, ...none, lines: [pay('2026-12-04', 200)] }).balance, 1000, 'typed a few cents off');
  assert.equal(cardNow({ statement: { ...st, lines: [{ day: '2026-12-04', amount: 47 }] }, ...none, lines: [line({ day: '2026-12-03', amount: 40 })] }).balance, 1000, 'a dinner before its tip');
});

test('payments beyond what is listed: purchases are missing, not a card that owes the owner', () => {
  const r = cardNow({ statement: { ...st!, balance: 300 }, ...none, lines: [pay('2026-12-10', 300), pay('2026-12-28', 280), line({ amount: 40 })] });
  assert.deepEqual([r.balance, r.purchasesMissing, r.notItemized], [0, true, 240]);
  // A refund after paying in full is a real credit.
  const c = cardNow({ statement: { ...st!, balance: 300 }, ...none, lines: [pay('2026-12-10', 300), line({ amount: -45, kind: 'CREDIT' })] });
  assert.deepEqual([c.balance, c.purchasesMissing], [-45, false]);
});

test('a balance the owner set stands, with what is logged after it on top', () => {
  const entered = { amount: 1300, day: '2026-12-15', setAt: at('2026-12-15T20:00:00Z'), setDay: '2026-12-15' };
  const before = line({ day: '2026-12-10', amount: 100 }), sameDayBefore = line({ day: '2026-12-15', amount: 30, addedAt: at('2026-12-15T19:00:00Z') });
  const sameDayAfter = pay('2026-12-15', 250, { addedAt: at('2026-12-15T21:00:00Z') }), after = line({ day: '2026-12-18', amount: 45 });
  const r = cardNow({ statement: st, bank: null, entered, lines: [before, sameDayBefore, sameDayAfter, after] });
  assert.equal(r.balance, 1300 - 250 + 45);
  assert.equal(r.source, 'ENTERED');
  // 1000 + 175 charges − 250 paid = 925; the balance set says 170 more was charged than anyone listed.
  assert.equal(r.notItemized, 170);
  // Set for an earlier day: everything of that day is in it, whenever it was typed.
  const backdated = cardNow({ statement: st, bank: null, entered: { ...entered, setDay: '2026-12-16', setAt: at('2026-12-16T20:00:00Z') }, lines: [sameDayAfter, after] });
  assert.equal(backdated.balance, 1345);
  // A statement that closed since takes over.
  assert.equal(cardNow({ statement: { ...st, day: '2026-12-20' }, bank: null, entered, lines: [after] }).source, 'STATEMENT');
});

test("a connected card: the bank's balance, pending charges on top unless it holds them, a payment on its way counted", () => {
  const bank = { amount: 1180, day: '2026-12-20', at: at('2026-12-20T23:00:00Z'), available: 3785, limit: 5000, lists: true };
  const posted = line({ day: '2026-12-14', amount: 180, fed: true }), pending = line({ day: '2026-12-19', amount: 35, fed: true, pending: true });
  const r = cardNow({ statement: st, entered: null, bank, lines: [posted, pending, pay('2026-12-19', 500)] });
  assert.equal(r.balance, 1180 + 35 - 500);
  assert.deepEqual(r.pending, { amount: 35, count: 1, inBalance: true });
  assert.equal(r.lines.find(l => l.type === 'PAYMENT')!.seen, 'coming');
  assert.equal(r.notItemized, 0);
  // Limit less available is the balance itself: the pending charge is in it.
  assert.equal(cardNow({ statement: st, entered: null, bank: { ...bank, amount: 1215 }, lines: [posted, pending] }).balance, 1215);
  // Logged long ago and never on the card's list: not counted, and said so.
  const old = cardNow({ statement: st, entered: null, bank, lines: [posted, pay('2026-12-08', 90)] });
  assert.equal(old.balance, 1180);
  assert.equal(old.lines.find(l => l.type === 'PAYMENT')!.seen, 'no');
  assert.equal(old.payments.count, 0);
  // Its balance only, no lines from the bank: what was logged by its day is in it.
  assert.equal(cardNow({ statement: st, entered: null, bank: { ...bank, lists: false }, lines: [pay('2026-12-19', 500), pay('2026-12-22', 60)] }).balance, 1120);
});

test('the newest figure wins between a set balance and the bank', () => {
  const bank = { amount: 900, day: '2026-12-15', at: at('2026-12-15T10:00:00Z'), available: null, limit: null, lists: true };
  const entered = { amount: 950, day: '2026-12-15', setAt: at('2026-12-15T20:00:00Z'), setDay: '2026-12-15' };
  assert.equal(cardNow({ statement: st, entered, bank, lines: [] }).balance, 950);
  assert.equal(cardNow({ statement: st, entered, bank: { ...bank, at: at('2026-12-15T22:00:00Z') }, lines: [] }).balance, 900);
  assert.equal(cardNow({ statement: null, entered: null, bank: null, lines: [line({ amount: 12 })] }).balance, 12);
  assert.equal(cardNow({ statement: null, entered: null, bank: null, lines: [pay('2026-12-10', 500)] }).balance, 0, 'a payment alone does not make the card owe the owner');
});

test('the usual pace: what the card has usually been charged by now, less what is listed', () => {
  assert.deepEqual(usualPace([600, 620, 604], '2026-12-05', '2026-12-20', 100), { aMonth: 608, more: 200 });
  assert.equal(usualPace([600, 620], '2026-12-05', '2026-12-20', 0), null);
  assert.equal(usualPace([600, 620, 604], '2026-12-18', '2026-12-20', 0), null);
  assert.equal(usualPace([600, 620, 604], '2026-12-05', '2026-12-20', 400), null);
});

const feed = (name: string, amount: number, o: Partial<FeedLine> = {}): FeedLine => ({ id: name, day: '2026-12-12', amount, name, merchant: null, category: null, detailed: null, pending: false, ...o });
test("what a card's own line is", () => {
  assert.equal(feedKind(feed('PAYMENT THANK YOU - WEB', -200)), 'PAYMENT');
  assert.equal(feedKind(feed('ONLINE PMT RECEIVED', -200, { category: 'LOAN_PAYMENTS', detailed: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' })), 'PAYMENT');
  assert.equal(feedKind(feed('EXAMPLE STORE 0123', -20, { category: 'GENERAL_MERCHANDISE' })), 'CREDIT');
  assert.equal(feedKind(feed('AUTOPAY STATEMENT CREDIT', -20)), 'CREDIT');
  assert.equal(feedKind(feed('RETURNED PAYMENT', 200)), 'PAYMENT');
  assert.equal(feedKind(feed('RETURNED PAYMENT FEE', 29)), 'FEE');
  assert.equal(feedKind(feed('INTEREST CHARGE ON PURCHASES', 12.4)), 'INTEREST');
  assert.equal(feedKind(feed('CORNER CAFE', 8.5, { category: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' })), 'PURCHASE');
  assert.equal(feedCategory(feed('CORNER CAFE', 8.5, { category: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_COFFEE' })), 'Dining');
  assert.equal(feedCategory(feed('HARDWARE BARN', 80, { category: 'HOME_IMPROVEMENT', detailed: 'HOME_IMPROVEMENT_HARDWARE' })), 'Home improvement');
});

test('two equal purchases are two records; the one whose words match first', () => {
  const got = pairUp([{ id: 'a', day: '2026-12-12', amount: 20, what: 'CORNER CAFE' }, { id: 'b', day: '2026-12-13', amount: 20, what: 'FUEL STOP' }],
    [{ id: 'x', day: '2026-12-12', amount: 20, what: 'Fuel stop' }, { id: 'y', day: '2026-12-10', amount: 20, what: 'Lunch' }], 5, 5);
  assert.deepEqual([got.get('a'), got.get('b')], ['y', 'x']);
  assert.equal(pairUp([{ id: 'a', day: '2026-12-12', amount: 20 }], [{ id: 'x', day: '2026-12-01', amount: 20 }], 5, 5).size, 0);
});

test('which card a payment from checking paid', () => {
  const cards = [
    { id: 'v', name: 'Rewards Visa', issuer: 'Chase', last4: '1111' }, { id: 'w', name: 'Everyday Visa', issuer: 'Chase', last4: '2222' },
    { id: 'q', name: 'Quicksilver', issuer: 'Capital One', last4: '3333' }, { id: 'h', name: 'Home Depot Consumer Card', issuer: 'Citi', last4: '4444' },
  ];
  const ids = (name: string, o = {}) => cardsPaid({ name, ...o }, cards).map(c => c.id);
  assert.deepEqual(ids('ONLINE TRANSFER REF #AB12 TO VISA CARD XXXXXXXXXXXX2222 ON 12/05/26'), ['w']);
  assert.deepEqual(ids('ONLINE TRANSFER REF #AB12 TO VISA CARD XXXXXXXXXXXX9999 ON 12/05/26'), [], 'a card not on file');
  assert.deepEqual(ids('CAPITAL ONE CRCARDPMT 261205 ALEX MORGAN'), ['q']);
  assert.deepEqual(ids('CHASE CREDIT CRD AUTOPAY 261205'), ['v', 'w'], 'two of one bank: the payment on record decides');
  // A bank's own words fit one card's whole name better than another's: still either.
  assert.deepEqual(cardsPaid({ name: 'CHASE CREDIT CRD AUTOPAY 261205' }, [{ id: 'a', name: 'Business Cash Visa', issuer: 'Chase', last4: '1111' }, { id: 'b', name: 'Chase Business Cash', issuer: 'Chase', last4: '1111' }]).map(c => c.id), ['a', 'b']);
  assert.deepEqual(ids('HOME DEPOT ONLINE PMT 261205'), ['h']);
  assert.deepEqual(ids('PURCHASE AUTHORIZED ON 12/04 THE HOME DEPOT 612 ANYTOWN CA CARD 5555'), [], 'something bought there');
  assert.deepEqual(ids('CAPITAL ONE AUTO LOAN PMT'), []);
});

test('a connected account is the card with its last four, not another bank’s', () => {
  const card = { id: 'c', name: 'Rewards Visa', issuer: 'Chase', last4: '1111' };
  assert.equal(sameCard({ last4: '1111', bank: 'Chase', name: 'CREDIT CARD' }, card), true);
  assert.equal(sameCard({ last4: '1111', bank: 'Capital One', name: 'Quicksilver' }, card), false);
  assert.equal(sameCard({ last4: '2222', bank: 'Chase', name: 'CREDIT CARD' }, card), false);
  assert.equal(sameCard({ last4: '1111', bank: 'American Express', name: 'Gold' }, { ...card, issuer: 'Amex', name: 'Gold Card' }), true);
  assert.equal(sameCard({ last4: '1111', bank: 'Citibank Online', name: 'Home card' }, { ...card, issuer: 'Citi', name: 'Home Depot Consumer Card' }), true);
});
