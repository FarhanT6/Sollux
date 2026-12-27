/**
 * A property's P&L with the owner's picks: a hauler's contamination charge left out while the rest of its bills stay,
 * every late fee and penalty left out at once, a line left out, utilities paid back by tenants as income, taken off
 * the utilities, left out, or left out with the bills they pay back, and debt service and capital only when asked
 * for; each section counted from one month (rent: its rent roll) or the average month, a figure set by hand, lines of
 * the owner's own, a lender's adjustments; and the files, which name units and never what was left out. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPicks, chargeKey, cleanPicks, DEFAULT_PICKS, fileSections, monthShare, statementTitle, type PnlRaw } from '../../src/lib/pnlStatement';

const m = (a: number, b: number) => ({ '2026-01': a, '2026-02': b });
const raw: PnlRaw = {
  months: ['2026-01', '2026-02'],
  sections: [
    { key: 'RENT', label: 'Rent', kind: 'income', lines: [
      { key: 'rent:a', label: 'Space 1', who: 'Jordan Rivera', months: m(800, 800), due: m(800, 800) },
      { key: 'rent:b', label: 'Space 2', who: 'Tomas Vela', months: m(750, 0), due: m(750, 750) },
    ] },
    { key: 'REIMBURSEMENTS', label: 'Utilities paid back by tenants', kind: 'income', lines: [
      { key: 'reimb:a', label: 'Space 1', months: m(60, 55) },
    ] },
    { key: 'UTILITIES', label: 'Utilities', kind: 'expense', lines: [
      { key: 'account:trash', label: 'Valley Disposal', sub: '••0934', kind: 'TRASH', months: m(400, 430), charges: [
        { key: 'contamination charge', label: 'Contamination Charge', months: m(50, 0), total: 50, bills: 1 },
        { key: 'late-fees-penalties', label: 'Late fees and penalties', months: m(0, 20), total: 20, bills: 1, fee: true },
        { key: 'commercial service', label: 'Commercial Service', months: m(350, 410), total: 760, bills: 2 },
      ] },
      { key: 'account:water', label: 'City Water', kind: 'WATER', billedBack: true, months: m(300, 300), charges: [
        { key: 'late-fees-penalties', label: 'Late fees and penalties', months: m(15, 0), total: 15, bills: 1, fee: true },
      ] },
    ] },
    { key: 'INSURANCE', label: 'Insurance', kind: 'expense', lines: [{ key: 'policy:1', label: 'Summit Mutual', months: m(0, 1200) }] },
    { key: 'MAINTENANCE', label: 'Repairs and maintenance', kind: 'expense', lines: [{ key: 'expense:x', label: 'Handyman', months: m(200, 0) }] },
    { key: 'CAPITAL', label: 'Capital improvements', kind: 'expense', lines: [{ key: 'expense:roof', label: 'Roof', months: m(0, 5000) }] },
    { key: 'DEBT_SERVICE', label: 'Debt service', kind: 'expense', lines: [{ key: 'loan:1', label: 'Lender', months: m(1000, 1000) }] },
  ],
  units: 2,
};

test('as it comes: rent and paid-back utilities as income, operating costs, debt service and capital left out', () => {
  const s = applyPicks(raw, DEFAULT_PICKS);
  assert.equal(s.totals.income, 800 + 800 + 750 + 60 + 55);
  assert.equal(s.totals.operating, 830 + 600 + 1200 + 200);
  assert.equal(s.totals.noi, 2465 - 2830);
  assert.equal(s.totals.net, s.totals.noi, 'capital and debt service left out');
  assert.equal(s.sections.find(x => x.key === 'DEBT_SERVICE')!.lines[0].leftOutBy, 'debt-service');
});

test('a hauler’s contamination charge left out; the rest of its bills stay', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, charges: { 'account:trash': ['contamination charge'] } });
  const trash = s.sections.find(x => x.key === 'UTILITIES')!.lines[0];
  assert.equal(trash.amount, 780);
  assert.equal(trash.counted['2026-01'], 350);
  assert.equal(trash.chargesOff, 50);
  assert.equal(s.totals.operating, 2830 - 50);
});

test('every late fee and penalty left out at once, on every account', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, noFees: true });
  const u = s.sections.find(x => x.key === 'UTILITIES')!;
  assert.deepEqual(u.lines.map(l => l.amount), [810, 585]);
  assert.equal(u.total, 1395);
  assert.equal(u.lines[0].charges!.find(c => c.fee)!.off, true);
});

test('a line left out by the owner', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, off: ['rent:b', 'expense:x'] });
  assert.equal(s.sections[0].lines[1].leftOutBy, 'owner');
  assert.equal(s.totals.income, 1600 + 115);
  assert.equal(s.totals.operating, 2630);
});

test('utilities paid back: income, taken off the utilities, or left out', () => {
  const offset = applyPicks(raw, { ...DEFAULT_PICKS, reimbursements: 'offset' });
  assert.equal(offset.totals.income, 2350);
  assert.equal(offset.sections.find(x => x.key === 'UTILITIES')!.total, 1430 - 115);
  assert.equal(offset.offset!.total, 115);
  assert.equal(offset.totals.noi, applyPicks(raw, DEFAULT_PICKS).totals.noi, 'the same NOI either way');
  const out = applyPicks(raw, { ...DEFAULT_PICKS, reimbursements: 'exclude' });
  assert.equal(out.totals.income, 2350);
  assert.equal(out.sections.find(x => x.key === 'UTILITIES')!.total, 1430);
});

test('debt service and capital when asked for: below NOI', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, debtService: true, capital: true });
  assert.equal(s.totals.debtService, 2000);
  assert.equal(s.totals.capital, 5000);
  assert.equal(s.totals.net, s.totals.noi - 7000);
  assert.equal(s.totals.operating, 2830, 'not operating costs');
});

test('a charge’s key, and picks made safe', () => {
  assert.equal(chargeKey('Contamination Fee (2)'), 'contamination fee');
  assert.equal(chargeKey('  CONTAMINATION   fee '), 'contamination fee');
  const p = cleanPicks({ off: ['a', 3], charges: { x: ['y', 1], z: 'no' }, reimbursements: 'weird', noFees: 'yes' });
  assert.deepEqual(p, { ...DEFAULT_PICKS, off: ['a'], charges: { x: ['y'] } });
  const q = cleanPicks({
    count: { RENT: 'month', UTILITIES: 'bogus', NOPE: 'average' }, countMonth: '2026-13x', set: { a: { amount: '12.345', per: 'total' }, b: { amount: 'x' } },
    added: [{ id: 'ok1', section: 'MAINTENANCE', label: ' Landscaping ', amount: 150 }, { id: 'bad id!', section: 'MAINTENANCE', label: 'x', amount: 1 }, { id: 'ok2', section: 'NOWHERE', label: 'x', amount: 1 }],
    adjust: { vacancyPct: 500, managementPct: '6', reservesPerUnit: -3 }, style: 'branded', detail: 'summary', columns: 'weird', reimbursements: 'neither',
  });
  assert.deepEqual(q.count, { RENT: 'month' });
  assert.equal(q.countMonth, null);
  assert.deepEqual(q.set, { a: { amount: 12.35, per: 'total' } });
  assert.deepEqual(q.added, [{ id: 'ok1', section: 'MAINTENANCE', label: 'Landscaping', amount: 150, per: 'month' }]);
  assert.deepEqual(q.adjust, { vacancyPct: null, managementPct: 6, reservesPerUnit: null });
  assert.deepEqual([q.style, q.detail, q.columns, q.reimbursements], ['branded', 'summary', 'total', 'neither']);
});

test('counted from one month: rent from its rent roll, the rest from that month — times the months shown', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, count: { RENT: 'month', UTILITIES: 'month' }, countMonth: '2026-02' });
  const rent = s.sections.find(x => x.key === 'RENT')!;
  assert.deepEqual(rent.lines.map(l => [l.amount, l.actual, l.countedBy]), [[1600, 1600, 'month'], [1500, 750, 'month']], 'Space 2 paid only January; its rent roll asks for February too');
  assert.deepEqual(rent.lines[1].counted, m(750, 750));
  const u = s.sections.find(x => x.key === 'UTILITIES')!;
  assert.deepEqual(u.lines.map(l => l.amount), [860, 600]);
  assert.equal(s.sections.find(x => x.key === 'MAINTENANCE')!.total, 200, 'a section not asked about counts its records');
  // The last month shown when none is picked.
  assert.equal(applyPicks(raw, { ...DEFAULT_PICKS, count: { RENT: 'month' } }).countMonth, '2026-02');
});

test('counted from the average month: the months with records only', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, count: { RENT: 'average', MAINTENANCE: 'average' } });
  assert.deepEqual(s.sections.find(x => x.key === 'RENT')!.lines.map(l => l.amount), [1600, 1500]);
  assert.equal(s.sections.find(x => x.key === 'MAINTENANCE')!.total, 400);
});

test('a figure set by hand, a month or in all; property tax and insurance spread evenly', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, set: { 'rent:b': { amount: 775, per: 'month' }, 'expense:x': { amount: 333.33, per: 'total' } }, spread: true });
  const b = s.sections[0].lines[1];
  assert.deepEqual([b.amount, b.countedBy, b.actual], [1550, 'set', 750]);
  const x = s.sections.find(q => q.key === 'MAINTENANCE')!.lines[0];
  assert.deepEqual(x.counted, { '2026-01': 166.67, '2026-02': 166.66 }, 'in all, spread, the cents on the last month');
  assert.deepEqual(s.sections.find(q => q.key === 'INSURANCE')!.lines[0].counted, m(600, 600));
});

test('lines of the owner’s own, in a section the records do not have; one left out', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, added: [
    { id: 'l1', section: 'MAINTENANCE', label: 'Landscaping', amount: 150, per: 'month' },
    { id: 'l2', section: 'OTHER_INCOME', label: 'Laundry', amount: 90, per: 'total' },
    { id: 'l3', section: 'MANAGEMENT', label: 'Bookkeeper', amount: 50, per: 'month' },
  ], off: ['added:l3'] });
  assert.equal(s.sections.find(x => x.key === 'MAINTENANCE')!.total, 500);
  assert.equal(s.sections.find(x => x.key === 'OTHER_INCOME')!.total, 90);
  assert.equal(s.sections.find(x => x.key === 'MANAGEMENT')!.total, 0);
  assert.equal(s.totals.income, 2465 + 90);
});

test('paid back by tenants left out with the bills they pay back', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, reimbursements: 'neither' });
  assert.equal(s.totals.income, 2350);
  const u = s.sections.find(x => x.key === 'UTILITIES')!;
  assert.equal(u.lines[1].leftOutBy, 'reimbursements');
  assert.equal(u.total, 830);
});

test('a lender’s adjustments: vacancy of the rent, management of the income, reserves for each unit', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, adjust: { vacancyPct: 5, managementPct: 6, reservesPerUnit: 300 } });
  assert.equal(s.sections.find(x => x.key === 'VACANCY')!.total, -117.5);
  assert.equal(s.totals.income, 2465 - 117.5);
  assert.equal(s.sections.find(x => x.key === 'MANAGEMENT')!.total, 140.85);
  assert.equal(s.sections.find(x => x.key === 'RESERVES')!.total, 100, '$300 a unit a year, 2 units, 2 months');
  assert.equal(s.totals.operating, 2830 + 140.85 + 100);
});

test('an adjustment left blank is not on the statement; 0 is, at $0, and management at 0 is self-managed', () => {
  assert.deepEqual(cleanPicks({ adjust: { vacancyPct: null, managementPct: '', reservesPerUnit: undefined } }).adjust, DEFAULT_PICKS.adjust, 'blank is not 0');
  const zero = { ...DEFAULT_PICKS, adjust: { vacancyPct: 0, managementPct: 0, reservesPerUnit: null } };
  assert.deepEqual(cleanPicks(JSON.parse(JSON.stringify(zero))).adjust, zero.adjust);
  const s = applyPicks(raw, zero), plain = applyPicks(raw, DEFAULT_PICKS);
  assert.deepEqual([s.totals.income, s.totals.operating, s.totals.noi], [plain.totals.income, plain.totals.operating, plain.totals.noi], 'it changes no figure');
  for (const detail of ['lines', 'summary'] as const) {
    const secs = fileSections({ ...applyPicks(raw, { ...zero, detail }), basis: 'billed' });
    assert.deepEqual(secs.find(x => x.key === 'MANAGEMENT')!.lines.map(l => [l.label, l.amount]), [['Property management (self-managed)', 0]]);
    assert.deepEqual(secs.find(x => x.key === 'VACANCY')!.lines.map(l => [l.label, l.amount]), [['Vacancy and credit loss (0% of rent)', 0]]);
  }
  assert.equal(fileSections({ ...plain, basis: 'billed' }).some(x => x.key === 'MANAGEMENT' || x.key === 'VACANCY'), false);
  // Not said of a property whose records hold a manager's fee.
  const managed: PnlRaw = { ...raw, sections: [...raw.sections, { key: 'MANAGEMENT', label: 'Property management', kind: 'expense', lines: [{ key: 'expense:fee', label: 'Management fee', months: m(90, 90) }] }] };
  assert.deepEqual(applyPicks(managed, zero).sections.find(x => x.key === 'MANAGEMENT')!.lines.map(l => l.label), ['Management fee']);
});

test('a utility tenants reimburse: at its full cost, taken off right under it, out of the profit and never counted twice', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, repaid: { 'account:water': 100, 'account:trash': 50, 'account:gone': 100 } });
  const u = s.sections.find(x => x.key === 'UTILITIES')!;
  assert.deepEqual(u.lines.map(l => [l.amount, l.repaid?.amount]), [[830, 415], [600, 600]]);
  assert.equal(u.total, 415);
  // Tenants' money on record (115) is not income as well.
  assert.equal(s.totals.income, 2350);
  assert.equal(s.sections.find(x => x.key === 'REIMBURSEMENTS')!.included, false);
  assert.equal(s.totals.operating, 415 + 1200 + 200);
  assert.equal(s.totals.noi, 2350 - 1815);
  for (const detail of ['lines', 'summary'] as const) {
    const secs = fileSections({ ...applyPicks(raw, { ...s.picks, detail }), basis: 'billed' });
    assert.deepEqual(secs.find(x => x.key === 'UTILITIES')!.lines.map(l => [l.label, l.amount]), [
      ['Trash', 830], ['Less: trash reimbursed by tenants (50%)', -415], ['Water', 600], ['Less: water reimbursed by tenants', -600],
    ]);
    assert.equal(secs.some(x => x.key === 'REIMBURSEMENTS'), false);
  }
  // However the money on record was counted before: neither taken off again, nor the bill left out with it.
  for (const reimbursements of ['offset', 'neither', 'exclude'] as const) {
    const o = applyPicks(raw, { ...DEFAULT_PICKS, reimbursements, repaid: { 'account:water': 100 } });
    assert.deepEqual([o.totals.income, o.sections.find(x => x.key === 'UTILITIES')!.total, o.offset], [2350, 830, null], reimbursements);
  }
  // What is left out of the bill is not reimbursed; a utility left out counts the records again.
  const part = applyPicks(raw, { ...DEFAULT_PICKS, noFees: true, repaid: { 'account:water': 100 } });
  assert.equal(part.sections.find(x => x.key === 'UTILITIES')!.lines[1].repaid!.amount, 585);
  assert.equal(applyPicks(raw, { ...DEFAULT_PICKS, off: ['account:water'], repaid: { 'account:water': 100 } }).totals.income, 2465);
  assert.deepEqual(cleanPicks({ repaid: { a: 100, b: 0, c: 140, d: 'x', e: '80' } }).repaid, { a: 100, e: 80 });
});

test('the files: units, never tenants; utilities by kind, never the company or an account number; nothing left out named', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, off: ['rent:b'], charges: { 'account:trash': ['contamination charge'] }, noFees: true, count: { RENT: 'month' }, countMonth: '2026-01' });
  const secs = fileSections({ ...s, basis: 'paid' });
  const words = JSON.stringify(secs);
  assert.doesNotMatch(words, /Jordan|Tomas|Rivera|Vela/);
  assert.doesNotMatch(words, /Space 2|[Cc]ontamination|[Ll]ate fee|left out/);
  assert.deepEqual(secs.find(x => x.key === 'UTILITIES')!.lines.map(l => [l.label, l.amount]), [['Trash', 760], ['Water', 585]]);
  assert.doesNotMatch(words, /••|Valley Disposal/);
  // Totals by kind: rent as one line, utilities by kind, each other section as one.
  const sum = fileSections({ ...applyPicks(raw, { ...DEFAULT_PICKS, detail: 'summary', added: [{ id: 'l1', section: 'MAINTENANCE', label: 'Landscaping', amount: 10, per: 'month' }] }), basis: 'paid' });
  assert.deepEqual(sum.find(x => x.key === 'RENT')!.lines.map(l => [l.label, l.amount]), [['Rent collected', 2350]]);
  assert.deepEqual(sum.find(x => x.key === 'UTILITIES')!.lines.map(l => l.label), ['Trash', 'Water']);
  assert.deepEqual(sum.find(x => x.key === 'MAINTENANCE')!.lines.map(l => [l.label, l.amount]), [['Repairs and maintenance', 200], ['Landscaping', 20]]);
  assert.equal(statementTitle(applyPicks(raw, { ...DEFAULT_PICKS, count: { RENT: 'month', REIMBURSEMENTS: 'month' } })), 'Projected operating statement');
});

test('one month of a bill not billed monthly: its share of its cycle', () => {
  const months = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'];
  const of = (v: Record<string, number>) => Object.fromEntries(months.map(m => [m, v[m] ?? 0]));
  // Every two months: December is November's bill halved, not nothing.
  assert.deepEqual(monthShare(of({ '2026-01': 120, '2026-03': 130, '2026-05': 120, '2026-07': 140, '2026-09': 150, '2026-11': 160 }), months, '2026-12'), { value: 80, cycle: 2 });
  // Once a year: a twelfth, not twelve of them.
  assert.deepEqual(monthShare(of({ '2026-12': 960 }), months, '2026-12'), { value: 80, cycle: 12 });
  // Monthly: the month's own.
  assert.deepEqual(monthShare(of(Object.fromEntries(months.map((m, i) => [m, 50 + i]))), months, '2026-12'), { value: 61, cycle: 1 });
  // A quarterly bill picked in its quiet month.
  assert.deepEqual(monthShare(of({ '2026-03': 300, '2026-06': 330, '2026-09': 300, '2026-12': 360 }), months, '2026-11'), { value: 100, cycle: 3 });
});

test('the files: insurance as Insurance, two accounts of a kind as one line, a tax year with the months it counts', () => {
  const year = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
  const over = (a: number, b: number, v: number) => Object.fromEntries(year.map((x, i) => [x, i + 1 >= a && i + 1 <= b ? v : 0]));
  const r: PnlRaw = {
    months: year,
    sections: [
      { key: 'RENT', label: 'Rent', kind: 'income', lines: [{ key: 'rent:1', label: 'Space 1', months: over(1, 12, 1000) }] },
      { key: 'UTILITIES', label: 'Utilities', kind: 'expense', lines: [
        { key: 'account:e1', label: 'Desert Power', sub: '••1111', kind: 'ELECTRIC', months: over(1, 12, 100) },
        { key: 'account:e2', label: 'Desert Power', sub: '••2222', kind: 'ELECTRIC', months: over(1, 12, 50) },
      ] },
      { key: 'INSURANCE', label: 'Insurance', kind: 'expense', lines: [] },
      { key: 'PROPERTY_TAX', label: 'Property tax', kind: 'expense', lines: [] },
      { key: 'DEBT_SERVICE', label: 'Debt service', kind: 'expense', lines: [{ key: 'loan:1', label: 'Example Bank (••1234)', months: over(1, 12, 10) }] },
    ],
    covered: {
      INSURANCE: [{ key: 'cover:policy:a', label: 'Harbor Premium Finance', months: over(1, 5, 60) }, { key: 'cover:policy:b', label: 'Sample Surplus', months: over(6, 12, 70) }],
      PROPERTY_TAX: [{ key: 'cover:tax:a', label: 'Tax year 2025-2026', months: over(1, 6, 50) }, { key: 'cover:tax-missing:2026-2027', label: 'Tax year 2026-2027 (estimated)', months: over(7, 12, 55), missing: true }],
    },
    defaultCount: { INSURANCE: 'covered', PROPERTY_TAX: 'covered' },
  };
  const secs = fileSections({ ...applyPicks(r, { ...DEFAULT_PICKS, debtService: true }), basis: 'billed' });
  const of = (k: string) => secs.find(x => x.key === k)!.lines.map(l => [l.label, l.amount]);
  assert.deepEqual(of('UTILITIES'), [['Electricity', 1800]]);
  assert.deepEqual(of('INSURANCE'), [['Insurance', 790]]);
  assert.deepEqual(of('PROPERTY_TAX'), [['Tax year 2025-2026 (Jan – Jun 2026 only)', 300], ['Tax year 2026-2027 (Jul – Dec 2026 only, estimated)', 330]]);
  assert.deepEqual(of('DEBT_SERVICE'), [['Example Bank', 120]]);
});
