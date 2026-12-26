/** The bank check and paid each month: bank lines placed against records, own accounts paired, the rest named, balances squared. Made-up figures. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeLines, accountBalances, summarizeTrail, groupFromWords, nameFit, payeeKey, stripLocation, BETWEEN, TO_CASH, type BankLineIn, type RecordIn, type Known } from '../../src/lib/bankTrail';
import { paidByMonth, monthsBack, type MonthLine } from '../../src/lib/moneyFlow';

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
  const r1 = rec({ ref: 'loanpay:1', amount: 1850, out: true, group: 'Mortgages & loans', date: '2026-12-01' });
  const r2 = rec({ ref: 'loanpay:2', amount: 1850, out: true, group: 'Mortgages & loans', date: '2026-12-19' });
  const { lines, used } = placeLines([a, b], [r1, r2], known());
  assert.deepEqual(lines.map(l => l.recorded), ['loanpay:1', 'loanpay:2']);
  assert.equal(used.size, 2);
});

test('a record paid from another account, or weeks before the line (not a check), is not that line', () => {
  const l = line({ amount: 240, out: true, name: 'CITY WATER', date: '2026-12-12' });
  const other = rec({ ref: 'payment:1', amount: 240, out: true, group: 'Utilities', accountId: 'sav', date: '2026-12-12' });
  const early = rec({ ref: 'payment:2', amount: 240, out: true, group: 'Utilities', date: '2026-11-20' });
  assert.equal(placeLines([l], [other, early], known()).lines[0].recorded, null);
  // A check can take weeks to reach the bank.
  const check = rec({ ref: 'payment:3', amount: 240, out: true, group: 'Utilities', date: '2026-11-20', check: true });
  assert.equal(placeLines([l], [check], known()).lines[0].recorded, 'payment:3');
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
  assert.deepEqual([lines[0].group, lines[0].kind, lines[0].what, lines[0].how], ['Projects', 'oneTime', 'Second floor slab', 'you']);
  assert.deepEqual([lines[1].recorded, lines[1].what, lines[1].how], ['rent:9', 'Elm Grove · A', 'linked']);
});

test('lines with no record are named from the owner\'s accounts, then the bank\'s words', () => {
  const k = known({
    bills: [{ name: 'San Diego Gas & Electric', group: 'Utilities', kind: 'regular', what: 'San Diego Gas & Electric' }, { name: 'Coastal Mutual Insurance', group: 'Insurance', kind: 'regular', what: 'Coastal Mutual Insurance' }],
    lenders: [{ name: 'Harbor Home Loans', what: 'Harbor Home Loans' }],
  });
  const g = (name: string, extra: Partial<BankLineIn> = {}) => groupFromWords(line({ amount: 100, out: true, name, ...extra }), k).group;
  assert.equal(g('SDGE WEB PAYMENT'), 'Utilities');
  assert.equal(g('COASTAL MUTUAL INS PREM'), 'Insurance');
  assert.equal(g('HARBOR HOME LOANS ACH'), 'Mortgages & loans');
  assert.equal(g('CHASE CREDIT CRD AUTOPAY'), 'Credit cards');
  assert.equal(g('Zelle payment to Sam R'), 'Sent to people');
  assert.equal(g('TAPTAP SEND'), 'Sent abroad');
  assert.equal(g('CHECK 1042', { check: '1042' }), 'Checks written');
  assert.equal(g('ATM WITHDRAWAL 1200 ELM'), TO_CASH);
  assert.equal(g('THE HOME DEPOT #1234'), 'Materials & supplies');
  assert.equal(g('ONLINE TRANSFER TO BROKERAGE'), 'Transfers out');
  assert.equal(g('SOME DINER', { category: 'FOOD_AND_DRINK' }), 'Living costs');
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
    line({ amount: 1850, out: true, name: 'LOAN', date: '2026-12-01' }),
    line({ amount: 3000, out: true, name: 'ATM WITHDRAWAL', date: '2026-12-02' }),
    line({ amount: 700, out: true, name: 'Zelle payment to Sam', date: '2026-12-03' }),
    line({ amount: 5000, out: true, name: 'TRANSFER TO SAV', accountId: 'chk', date: '2026-12-04' }),
    line({ amount: 5000, out: false, name: 'TRANSFER FROM CHK', accountId: 'sav', date: '2026-12-04' }),
  ], [rec({ ref: 'loanpay:1', amount: 1850, out: true, group: 'Mortgages & loans', date: '2026-12-01' })], k);
  const s = summarizeTrail(lines, []);
  assert.deepEqual([s.out, s.between, s.toCash, s.outRecorded.total, s.outUnrecorded.total], [5550, 5000, 3000, 1850, 700]);
  assert.deepEqual(s.outUnrecorded.groups.map(g => g.group), ['Sent to people']);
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
  assert.deepEqual(r.rows.map(x => x.group), ['Utilities', 'Credit cards', 'Improvements & demolition']);
  assert.deepEqual(r.rows[0].byMonth, { '2026-10': 0, '2026-11': 120, '2026-12': 215 });
  assert.deepEqual(r.rows[0].items.map(i => [i.what, i.total]), [['City Water', 255], ['Gas Co', 80]]);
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
  assert.equal(g('TST*HARBOR GRILL Seaport CA 12/18', { merchant: 'Harbor Grill', category: 'FOOD_AND_DRINK' }).group, 'Living costs');
  assert.equal(g('EXPRESS FUEL SEAPORT CA 239442 12/18', { merchant: 'Express Fuel' }).group, 'Living costs');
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
