/** The bank check and paid each month: bank lines placed against records, own accounts paired, the rest named, balances squared. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeLines, accountBalances, summarizeTrail, groupFromWords, nameFit, payeeKey, stripLocation, BETWEEN, TO_CASH, type BankLineIn, type RecordIn, type Known } from '../../src/lib/bankTrail';
import { paidByMonth, monthsBack, type MonthLine } from '../../src/lib/moneyFlow';
import { couldBe, mixedPayee, payeeName, whatItIs } from '../../src/lib/lineWords';
import { categoryOf } from '../../src/lib/spendCategories';

let n = 0;
const line = (p: Partial<BankLineIn> & { amount: number; out: boolean; name: string }): BankLineIn => ({
  id: `l${++n}`, accountId: 'chk', date: '2026-12-10', merchant: null, category: null, detailed: null, check: null, ownerKind: null, ownerNote: null, ...p,
});
const rec = (p: Partial<RecordIn> & { ref: string; amount: number; out: boolean; group: string }): RecordIn => ({
  date: '2026-12-10', accountId: null, kind: p.out ? 'regular' : 'in', what: p.group, ...p,
});
const known = (p: Partial<Known> = {}): Known => ({ direct: new Map(), bills: [], lenders: [], cards: [], cardCredits: [], ...p });

test('a line is the record of its amount and day; a record is used once, the closest day first', () => {
  const a = line({ amount: 1850, out: true, name: 'ONLINE PMT HARBOR HOME LOANS', date: '2026-12-02' });
  const b = line({ amount: 1850, out: true, name: 'ONLINE PMT HARBOR HOME LOANS', date: '2026-12-20' });
  const r1 = rec({ ref: 'loanpay:1', amount: 1850, out: true, group: 'Mortgages & loans', what: 'Harbor Home Loans', date: '2026-12-01' });
  const r2 = rec({ ref: 'loanpay:2', amount: 1850, out: true, group: 'Mortgages & loans', what: 'Harbor Home Loans', date: '2026-12-19' });
  const { lines, used } = placeLines([a, b], [r1, r2], known({ lenders: [{ name: 'Harbor Home Loans', what: 'Harbor Home Loans' }] }));
  assert.deepEqual(lines.map(l => l.recorded), ['loanpay:1', 'loanpay:2']);
  assert.equal(used.size, 2);
});

test('a round amount paid from another account, or weeks before the line (not a check), is not that line', () => {
  const l = line({ amount: 240, out: true, name: 'ONLINE PMT 88121', date: '2026-12-12' });
  const other = rec({ ref: 'payment:1', amount: 240, out: true, group: 'Utilities', accountId: 'sav', date: '2026-12-12' });
  const early = rec({ ref: 'payment:2', amount: 240, out: true, group: 'Utilities', date: '2026-11-20' });
  assert.equal(placeLines([l], [other, early], known()).lines[0].recorded, null);
  // A check can take weeks to reach the bank.
  const check = rec({ ref: 'payment:3', amount: 240, out: true, group: 'Utilities', date: '2026-11-20', method: 'CHECK' });
  const paper = line({ amount: 240, out: true, name: 'CHECK 1042', check: '1042', date: '2026-12-12' });
  assert.equal(placeLines([paper], [check], known()).lines[0].recorded, 'payment:3');
});

test('money out of one account and into another the same days is between the owner\'s accounts; a card account\'s payment received makes a card payment', () => {
  const o = line({ amount: 5000, out: true, name: 'ONLINE TRANSFER TO SAV', accountId: 'chk', date: '2026-12-05' });
  const i = line({ amount: 5000, out: false, name: 'ONLINE TRANSFER FROM CHK', accountId: 'sav', date: '2026-12-06' });
  const c = line({ amount: 2412.55, out: true, name: 'ONLINE PAYMENT 8812', accountId: 'chk', date: '2026-12-08' });
  const { lines } = placeLines([o, i, c], [], known({ cardCredits: [{ id: 'k1', accountId: 'card', accountName: 'Rewards card ····1234', date: '2026-12-09', amount: 2412.55 }] }));
  assert.deepEqual(lines.map(l => [l.group, l.kind]), [[BETWEEN, 'move'], [BETWEEN, 'move'], ['Credit cards', 'regular']]);
  assert.equal(lines[2].what, 'Rewards card ····1234');
});

test('what the owner says a line was stands; a line Sollux tied to a record keeps the record', () => {
  const said = line({ amount: 15_000, out: true, name: 'WIRE TYPE:INTL OUT', ownerKind: 'Projects', ownerNote: 'Second floor slab' });
  const tied = line({ amount: 1600, out: false, name: 'ZELLE FROM A TENANT' });
  const { lines } = placeLines([said, tied], [rec({ ref: 'rent:9', amount: 1600, out: false, group: 'Rent', what: 'Elm Grove · A' })],
    known({ direct: new Map([[tied.id, { refs: ['rent:9'], group: 'Rent', kind: 'in', what: 'ZELLE FROM A TENANT' }]]) }));
  assert.deepEqual([lines[0].main, lines[0].group, lines[0].kind, lines[0].what, lines[0].how], ['Projects & money abroad', 'Projects', 'oneTime', 'Second floor slab', 'you']);
  assert.deepEqual([lines[1].recorded, lines[1].what, lines[1].how], ['rent:9', 'Elm Grove · A', 'linked']);
});

test('lines with no record are named from the owner\'s accounts, then the bank\'s words', () => {
  const k = known({
    bills: [{ name: 'San Diego Gas & Electric', group: 'Utilities', kind: 'regular', what: 'San Diego Gas & Electric' }, { name: 'Coastal Mutual Home Insurance', group: 'Insurance', kind: 'regular', what: 'Coastal Mutual Home Insurance' }],
    lenders: [{ name: 'Harbor Home Loans', what: 'Harbor Home Loans' }],
  });
  const g = (name: string, extra: Partial<BankLineIn> = {}) => groupFromWords(line({ amount: 100, out: true, name, ...extra }), k).group;
  assert.equal(g('SDGE WEB PAYMENT'), 'Utilities');
  assert.equal(g('COASTAL MUTUAL INS PREM'), 'Property insurance');
  assert.equal(g('HARBOR HOME LOANS ACH'), 'Mortgages & loans');
  assert.equal(g('CHASE CREDIT CRD AUTOPAY'), 'Credit cards');
  assert.equal(g('Zelle payment to Sam R'), 'Sent to people');
  assert.equal(g('TAPTAP SEND'), 'Sent abroad, not sorted');
  assert.equal(g('CHECK 1042', { check: '1042' }), 'Checks written');
  assert.equal(g('ATM WITHDRAWAL 1200 ELM'), TO_CASH);
  assert.equal(g('THE HOME DEPOT #1234'), 'Materials & supplies');
  assert.equal(g('ONLINE TRANSFER TO BROKERAGE'), 'Transfers out');
  assert.equal(g('SOME PLACE', { category: 'FOOD_AND_DRINK' }), 'Restaurants & takeout');
  assert.equal(groupFromWords(line({ amount: 60_000, out: false, name: 'MOBILE DEPOSIT' }), k).group, 'Deposits');
  assert.ok(nameFit('Imperial Irrigation District', 'IID PAYMENT') > 0);
  assert.equal(nameFit('Harbor Home Loans', 'SDGE WEB PAYMENT'), 0);
});

test('the start balance is the balance now less what moved since; start + in − out = end', () => {
  const lines = [
    { date: '2026-12-01', amount: 60_000, out: false }, { date: '2026-12-03', amount: 9000, out: true },
    { date: '2026-12-15', amount: 2500, out: true }, { date: '2027-01-02', amount: 400, out: true },
  ];
  const b = accountBalances({ id: 'chk', name: 'Checking', balance: 58_100, balanceOn: '2027-01-03' }, lines, '2026-12-01', '2026-12-31');
  assert.deepEqual(b, { start: 10_000, end: 58_500, in: 60_000, out: 11_500 });
  assert.equal(b.start! + b.in - b.out, b.end);
  // A balance from before the period carries forward.
  const old = accountBalances({ id: 'chk', name: 'Checking', balance: 10_000, balanceOn: '2026-11-30' }, lines, '2026-12-01', '2026-12-31');
  assert.deepEqual([old.start, old.end], [10_000, 58_500]);
});

test('the summary keeps moves apart and splits what went out by recorded and not', () => {
  const k = known({ cardCredits: [] });
  const { lines } = placeLines([
    line({ amount: 1850, out: true, name: 'ONLINE PMT HARBOR HOME LOANS', date: '2026-12-01' }),
    line({ amount: 3000, out: true, name: 'ATM WITHDRAWAL', date: '2026-12-02' }),
    line({ amount: 700, out: true, name: 'Zelle payment to Sam', date: '2026-12-03' }),
    line({ amount: 5000, out: true, name: 'TRANSFER TO SAV', accountId: 'chk', date: '2026-12-04' }),
    line({ amount: 5000, out: false, name: 'TRANSFER FROM CHK', accountId: 'sav', date: '2026-12-04' }),
  ], [rec({ ref: 'loanpay:1', amount: 1850, out: true, group: 'Mortgages & loans', date: '2026-12-01', what: 'Harbor Home Loans', names: ['Harbor Home Loans'] })], k);
  const s = summarizeTrail(lines, []);
  assert.deepEqual([s.out, s.between, s.toCash, s.outRecorded, s.outUnrecorded, s.spent], [5550, 5000, 3000, 1850, 700, 2550]);
  assert.deepEqual(lines.filter(l => l.kind !== 'move' && !l.recorded).map(l => [l.main, l.group]), [['People, checks & transfers', 'Sent to people']]);
});

test('paid each month: each kind by month with its companies, and what only the bank shows', () => {
  const months = monthsBack('2026-12', 3);
  assert.deepEqual(months, ['2026-10', '2026-11', '2026-12']);
  const l = (date: string, amount: number, group: string, kind: 'regular' | 'oneTime', what: string, source: 'sollux' | 'bank' = 'sollux'): MonthLine => ({ date, amount, group, kind, what, for: null, source, ref: `${what}${date}` });
  const r = paidByMonth([
    l('2026-11-05', 120, 'Utilities', 'regular', 'City Water'), l('2026-12-05', 135, 'Utilities', 'regular', 'City Water'),
    l('2026-12-09', 80, 'Utilities', 'regular', 'Gas Co'), l('2026-12-12', 2400, 'Credit cards', 'regular', 'Rewards card', 'bank'),
    l('2026-12-20', 4500, 'Improvements & demolition', 'oneTime', 'Demolition'), l('2026-09-01', 999, 'Utilities', 'regular', 'Too early'),
  ], months);
  assert.deepEqual(r.categories.map(x => x.name), ['Bills & utilities', 'Property work', 'Credit card payments']);
  const util = r.categories[0].subs[0];
  assert.deepEqual([util.group, util.byMonth], ['Utilities', { '2026-10': 0, '2026-11': 120, '2026-12': 215 }]);
  assert.deepEqual(util.items.map(i => [i.what, i.total]), [['City Water', 255], ['Gas Co', 80]]);
  assert.deepEqual([r.totals.regular['2026-12'], r.totals.oneTime['2026-12'], r.totals.all['2026-12'], r.totals.bankOnly['2026-12']], [2615, 4500, 7115, 2400]);
});

test('a place in a shop\'s line is not the city\'s water bill; a payment to the county is property tax', () => {
  const bills = [
    { name: 'City of Seaport', group: 'Utilities', kind: 'regular' as const, what: 'City of Seaport' },
    { name: 'City of Palmas', group: 'Utilities', kind: 'regular' as const, what: 'City of Palmas' },
    { name: 'Palmas Irrigation District', group: 'Utilities', kind: 'regular' as const, what: 'Palmas Irrigation District' },
    { name: 'San Diego Gas & Electric', group: 'Utilities', kind: 'regular' as const, what: 'San Diego Gas & Electric' },
  ];
  const k = known({ bills, places: ['Seaport', 'Palmas', 'San Diego'] });
  const g = (name: string, extra: Partial<BankLineIn> = {}) => groupFromWords(line({ amount: 100, out: true, name, ...extra }), k);
  assert.equal(stripLocation('TST*HARBOR GRILL Seaport CA 12/18'), 'TST*HARBOR GRILL');
  assert.equal(stripLocation('EXPRESS FUEL SEAPORT CA 239442 12/18'), 'EXPRESS FUEL');
  // Shops in the city, with and without Plaid's category.
  assert.equal(g('TST*HARBOR GRILL Seaport CA 12/18', { merchant: 'Harbor Grill', category: 'FOOD_AND_DRINK' }).group, 'Restaurants & takeout');
  assert.equal(g('EXPRESS FUEL SEAPORT CA 239442 12/18', { merchant: 'Express Fuel' }).group, 'Gas');
  // A payment to the county: not the city's bill nor the irrigation district.
  assert.equal(g('PALMAS COUNTY Palmas C 121126 Sam Owner', { merchant: 'Palmas County' }).group, 'Property tax');
  // An online bill payment that only shares the city's name, with no account of its own here.
  assert.equal(g('Seaport Terrac OnlinePay 564532 Sam Owner', { merchant: 'Seaport Terrac Onlinepay' }).group, 'Other bills');
  // The bills themselves still match.
  assert.deepEqual(g('CITY OF SEAPORT UTIL BILLPAY'), { group: 'Utilities', what: 'City of Seaport' });
  assert.deepEqual(g('PALMAS IRRIGATION DIST'), { group: 'Utilities', what: 'Palmas Irrigation District' });
  assert.deepEqual(g('SAN DIEGO GAS & ELEC WEB PMT'), { group: 'Utilities', what: 'San Diego Gas & Electric' });
  assert.equal(nameFit('City of Seaport', 'SEAPORT TERRAC ONLINEPAY', new Set(['seaport'])), 0);
  // A word the bank cut short still names the account: "TERRAC" is the HOA's "Terrace".
  const hoa = known({ bills: [...bills, { name: 'Seaport Terrace HOA', group: 'HOA', kind: 'regular', what: 'Seaport Terrace HOA' }], places: ['Seaport'] });
  assert.deepEqual(groupFromWords(line({ amount: 410, out: true, name: 'Seaport Terrac OnlinePay 564532 Sam Owner' }), hoa), { group: 'HOA', what: 'Seaport Terrace HOA' });
});

test('what the owner says of one line from a payee is said of the next from them', () => {
  const a = line({ amount: 1500, out: true, name: 'Zelle payment to Sam R 8KX2AB' });
  const b = line({ amount: 900, out: true, name: 'Zelle payment to Sam R 9QF1ZZ' });
  const c = line({ amount: 50, out: true, name: 'Zelle payment to Pat Q 1AA2BB' });
  assert.equal(payeeKey(a), payeeKey(b));
  assert.notEqual(payeeKey(a), payeeKey(c));
  assert.equal(payeeKey(line({ amount: 1, out: true, name: 'PALMAS COUNTY Palmas C 121126 Sam Owner' })), payeeKey(line({ amount: 2, out: true, name: 'PALMAS COUNTY Palmas C 121403 Sam Owner' })));
  const { lines } = placeLines([b, c], [], known({ learned: new Map([[payeeKey(a), 'Projects']]) }));
  assert.deepEqual(lines.map(l => [l.group, l.how]), [['Projects', 'learned'], ['Sent to people', 'words']]);
});

test('a debit card purchase is what the shop is, never a credit card payment', () => {
  const g = (name: string, extra: Partial<BankLineIn> = {}) => groupFromWords(line({ amount: 40, out: true, name, ...extra }), known()).group;
  const buy = (shop: string) => `PURCHASE AUTHORIZED ON 12/18 ${shop} VISTA CA S586350012345678 CARD 4321`;
  assert.equal(g(buy('PATREON* MEMBERSHIP')), 'Subscriptions');
  assert.equal(g(buy('CORNER COFFEE')), 'Coffee');
  assert.equal(g(buy('WAL-MART #1234')), 'Shopping & clothes');
  assert.equal(g(buy('MARSHALLS #0222')), 'Shopping & clothes');
  assert.equal(g(buy('ACE PARKING 3411')), 'Parking, tolls & rides');
  assert.equal(g(buy('ATT*BILL PAYMENT')), 'Phone & internet');
  assert.equal(g(buy('AMAZON MKTPL*2K4')), 'Amazon & online shopping');
  assert.equal(g(buy('LOWE\'S #1111')), 'Materials & supplies');
  assert.equal(g(buy('UNKNOWN PLACE')), 'Miscellaneous');
  // Paying the card itself.
  assert.equal(g('ONLINE TRANSFER REF #IB0 TO REWARDS VISA CARD XXXXXXXXXXXX7228 ON 12/02/26'), 'Credit cards');
  assert.equal(g('CHASE CREDIT CRD AUTOPAY PPD ID: 4760039224'), 'Credit cards');
  // A company's own debit that says nothing more is a bill, not something bought.
  assert.equal(g('NORTHWAY EX SAMPLETOWN PPD ID: 1234567890', { category: 'GENERAL_SERVICES' }), 'Other bills');
  assert.equal(categoryOf('Coffee'), 'Living costs');
  assert.equal(categoryOf('HOA'), 'Bills & utilities');
  assert.equal(payeeName(line({ amount: 1, out: true, name: buy('CORNER COFFEE') })), 'Corner Coffee');
});

test('the amount alone is never the record: a purchase or a card payment is not the loan payment of the same amount', () => {
  const loan = rec({ ref: 'loanpay:1', amount: 500, out: true, group: 'Mortgages & loans', what: 'Harbor Home Loans', names: ['Harbor Home Loans', 'Sam Rivera Trust'], usual: 'chk' });
  const place = (name: string, extra: Partial<BankLineIn> = {}) => placeLines([line({ amount: 500, out: true, name, ...extra })], [loan], known()).lines[0];
  assert.equal(place('PURCHASE AUTHORIZED ON 12/09 LOWES #1111 VISTA CA S586350012345678 CARD 4321').recorded, null);
  assert.equal(place('ONLINE TRANSFER TO REWARDS VISA CARD XXXXXXXXXXXX7228').recorded, null);
  assert.equal(place('Zelle to Pat Quinn on 12/10 Ref # AB12').recorded, null);
  assert.equal(place('Zelle to Sam Rivera on 12/10 Ref # AB12').recorded, 'loanpay:1');
  assert.equal(place('CHECK 1042', { check: '1042' }).recorded, 'loanpay:1');
  assert.equal(couldBe({ name: 'PURCHASE AUTHORIZED ON 12/09 LOWES #1111 VISTA CA S586350012345678 CARD 4321' }, { names: ['Harbor Home Loans'], category: 'Mortgages & loans', amount: 500 }), false);
});

test('two checks of a loan payment, months apart, are each month\'s payment; none left says so', () => {
  const pay = (ref: string, date: string) => rec({ ref, amount: 4166.67, out: true, group: 'Mortgages & loans', what: 'Harbor Home Loans', names: ['Harbor Home Loans'], date, method: 'CHECK' });
  const chk = (no: string, date: string) => line({ amount: 4166.67, out: true, name: `CHECK ${no}`, check: no, date });
  const k = known({ loans: [{ id: 'L1', what: 'Harbor Home Loans', monthly: 4166.67 }] });
  // November's check came late: the day-by-day closest would give December's payment to it and leave one out.
  const { lines } = placeLines([chk('1041', '2026-12-08'), chk('1042', '2026-12-28')], [pay('nov', '2026-11-05'), pay('dec', '2026-12-10')], k);
  assert.deepEqual(lines.map(l => l.recorded), ['nov', 'dec']);
  const third = placeLines([chk('1041', '2026-12-08'), chk('1042', '2026-12-28')], [pay('dec', '2026-12-10')], k).lines.find(l => !l.recorded)!;
  assert.deepEqual([third.main, third.link], ['Mortgages & loans', '/loans/L1']);
  assert.match(third.note!, /no payment logged for it/);
});

test('one debit to a servicer that covers a manager\'s statement, or two loans of one lender, is those payments', () => {
  const a = rec({ ref: 'loanpay:a', amount: 3100.1, out: true, group: 'Mortgages & loans', what: 'Bayline Exchange — Elm Grove', names: ['Bayline Exchange'], family: 'via:p1', method: 'DEDUCTED' });
  const b = rec({ ref: 'loanpay:b', amount: 2020.2, out: true, group: 'Mortgages & loans', what: 'Bayline Exchange — Mesquite', names: ['Bayline Exchange'], family: 'via:p1', method: 'DEDUCTED' });
  const ach = line({ amount: 5120.3, out: true, name: 'Bayline Ex SAMPLETOWN PPD ID: 1234567890', merchant: 'Bayline Ex Sampletown' });
  const both = placeLines([ach], [a, b], known()).lines[0];
  assert.deepEqual([both.main, both.recorded], ['Mortgages & loans', 'loanpay:a']);
  assert.match(both.note!, /2 payments/);
  // What the owner paid in to the manager, as its statement shows it.
  const paidIn = rec({ ref: 'mgr:s1:in0', amount: 5120.3, out: true, group: 'Mortgages & loans', what: "Bayline's December 2026 statement", names: ['Bayline'], method: 'DEDUCTED' });
  assert.equal(placeLines([ach], [paidIn], known()).lines[0].what, "Bayline's December 2026 statement");
  // Still waiting for review: said, not counted as on record.
  const hint = groupFromWords(ach, { bills: [], lenders: [], cards: [], drafts: [{ amount: 5120.3, date: '2026-12-01', out: true, names: ['Bayline'], what: "Bayline's December 2026 statement", link: '/finances?tab=income' }] });
  assert.deepEqual([hint.group, hint.link], ['Mortgages & loans', '/finances?tab=income']);
});

test('a payment Sollux logged from a line that says otherwise is pointed out, not counted', () => {
  const buy = line({ amount: 500, out: true, name: 'PURCHASE AUTHORIZED ON 12/09 LOWES #1111 VISTA CA S586350012345678 CARD 4321' });
  const loan = rec({ ref: 'loanpay:1', amount: 500, out: true, group: 'Mortgages & loans', what: 'Harbor Home Loans', names: ['Harbor Home Loans'] });
  const direct = new Map([[buy.id, { refs: ['loanpay:1'], group: 'Mortgages & loans', kind: 'regular' as const, what: 'LOWES', logged: true }]]);
  const l = placeLines([buy], [loan], known({ direct })).lines[0];
  assert.deepEqual([l.main, l.group, l.recorded, l.wrong], ['Property work', 'Materials & supplies', null, { ref: 'loanpay:1', what: 'Harbor Home Loans' }]);
  // Told it is not that payment: nothing left to point out.
  assert.equal(placeLines([{ ...buy, notRefs: ['loanpay:1'] }], [], known({ direct })).lines[0].wrong, null);
});

test('money to an account left out only moved; two strangers\' round amounts are not a transfer', () => {
  const o = line({ amount: 900, out: true, name: 'ONLINE TRANSFER TO SAVINGS', accountId: 'chk' });
  const i = line({ amount: 900, out: false, name: 'ONLINE TRANSFER FROM CHECKING', accountId: 'biz' });
  const { lines } = placeLines([o, i], [], known({ leftOut: new Set(['biz']) }));
  assert.deepEqual([lines[0].group, lines[0].kind, lines[1].group], ['To accounts you left out', 'move', 'Between your accounts']);
  const sent = line({ amount: 500, out: true, name: 'Zelle to Pat Quinn on 12/10 Ref # AB12', accountId: 'chk' });
  const got = line({ amount: 500, out: false, name: 'Zelle from Lee Ortiz on 12/10 Ref # CD34', accountId: 'biz' });
  assert.deepEqual(placeLines([sent, got], [], known()).lines.map(l => l.group), ['Sent to people', 'Zelle & apps in']);
});

test('what is said of Amazon, a check or a money app is that line\'s only; a person or a coffee shop, theirs always', () => {
  const m = (name: string, check?: string) => mixedPayee({ name, check });
  assert.equal(m('PURCHASE AUTHORIZED ON 12/18 AMAZON MKTPL*2K4 SEATTLE WA S586350012345678 CARD 4321'), true);
  assert.equal(m('CHECK 1042', '1042'), true);
  assert.equal(m('TAPTAP SEND LONDON'), true);
  assert.equal(m('Zelle to Sam Rivera on 12/10 Ref # AB12'), false);
  assert.equal(m('PURCHASE AUTHORIZED ON 12/18 CORNER COFFEE VISTA CA S586350012345678 CARD 4321'), false);
  assert.equal(whatItIs({ name: 'BLUE SHIELD CA PREMIUM' }).sub, 'Health insurance');
});

test('a debit that names the manager who collects the loans is a loan payment, its name cut short by the bank', () => {
  // A company's name on a debit is its first 16 characters.
  assert.equal(nameFit('Bayshore Lake Executive Realty', 'Bayshore Lake Ex SAMPLETOWN PPD ID: 1234567890'), 4);
  const k = known({ lenders: [{ name: 'Bayshore Lake Executive Realty', what: 'Bayshore Lake Executive Realty (property manager)' }] });
  const l = line({ amount: 5170.3, out: true, name: 'Bayshore Lake Ex SAMPLETOWN PPD ID: 1234567890', merchant: 'Bayshore Lake Ex Sampletown', category: 'GENERAL_SERVICES' });
  const none = placeLines([l], [], k).lines[0];
  assert.deepEqual([none.main, none.what, none.recorded], ['Mortgages & loans', 'Bayshore Lake Executive Realty (property manager)', null]);
  // The loan's payment logged without the manager's fee: that payment, and by how much it differs.
  const pay = rec({ ref: 'loanpay:9', amount: 5116.67, out: true, group: 'Mortgages & loans', what: 'Harbor Home Loans — Elm Grove', names: ['Harbor Home Loans', 'Bayshore Lake Executive Realty'] });
  const near = placeLines([l], [pay], k).lines[0];
  assert.equal(near.recorded, 'loanpay:9');
  assert.match(near.note!, /Logged as \$5,116\.67 — the bank took \$5,170\.30/);
});

test('labels from before the categories were split still count: living costs by the shop, insurance by the company', () => {
  const coffee = line({ amount: 6, out: true, name: 'CORNER COFFEE VISTA CA 12/18', ownerKind: 'Living costs' });
  const zelle = line({ amount: 60, out: true, name: 'Zelle to Pat Quinn on 12/10 Ref # AB12', ownerKind: 'Living costs' });
  const health = line({ amount: 300, out: true, name: 'BLUE SHIELD CA PREMIUM', ownerKind: 'Insurance' });
  assert.deepEqual(placeLines([coffee, zelle, health], [], known()).lines.map(l => [l.main, l.group]), [['Living costs', 'Coffee'], ['Living costs', 'Miscellaneous'], ['Insurance', 'Health insurance']]);
});
