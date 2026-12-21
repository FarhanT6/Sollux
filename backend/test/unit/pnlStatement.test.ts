/**
 * A property's P&L with the owner's picks: a hauler's contamination charge left out while the rest of its bills stay,
 * every late fee and penalty left out at once, a line left out, utilities paid back by tenants as income, taken off
 * the utilities, or left out, and debt service and capital only when asked for. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPicks, chargeKey, cleanPicks, DEFAULT_PICKS, type PnlRaw } from '../../src/lib/pnlStatement';

const m = (a: number, b: number) => ({ '2026-01': a, '2026-02': b });
const raw: PnlRaw = {
  months: ['2026-01', '2026-02'],
  sections: [
    { key: 'RENT', label: 'Rent', kind: 'income', lines: [
      { key: 'rent:a', label: 'Space 1', months: m(800, 800) },
      { key: 'rent:b', label: 'Space 2', months: m(750, 0) },
    ] },
    { key: 'REIMBURSEMENTS', label: 'Utilities paid back by tenants', kind: 'income', lines: [
      { key: 'reimb:a', label: 'Space 1', months: m(60, 55) },
    ] },
    { key: 'UTILITIES', label: 'Utilities', kind: 'expense', lines: [
      { key: 'account:trash', label: 'Valley Disposal', months: m(400, 430), charges: [
        { key: 'contamination charge', label: 'Contamination Charge', months: m(50, 0), total: 50, bills: 1 },
        { key: 'late-fees-penalties', label: 'Late fees and penalties', months: m(0, 20), total: 20, bills: 1, fee: true },
        { key: 'commercial service', label: 'Commercial Service', months: m(350, 410), total: 760, bills: 2 },
      ] },
      { key: 'account:water', label: 'City Water', months: m(300, 300), charges: [
        { key: 'late-fees-penalties', label: 'Late fees and penalties', months: m(15, 0), total: 15, bills: 1, fee: true },
      ] },
    ] },
    { key: 'MAINTENANCE', label: 'Repairs and maintenance', kind: 'expense', lines: [{ key: 'expense:x', label: 'Handyman', months: m(200, 0) }] },
    { key: 'CAPITAL', label: 'Capital improvements', kind: 'expense', lines: [{ key: 'expense:roof', label: 'Roof', months: m(0, 5000) }] },
    { key: 'DEBT_SERVICE', label: 'Debt service', kind: 'expense', lines: [{ key: 'loan:1', label: 'Lender', months: m(1000, 1000) }] },
  ],
};

test('as it comes: rent and paid-back utilities as income, operating costs, debt service and capital left out', () => {
  const s = applyPicks(raw, DEFAULT_PICKS);
  assert.equal(s.totals.income, 800 + 800 + 750 + 60 + 55);
  assert.equal(s.totals.operating, 830 + 600 + 200);
  assert.equal(s.totals.noi, 2465 - 1630);
  assert.equal(s.totals.net, s.totals.noi, 'capital and debt service left out');
  assert.equal(s.sections.find(x => x.key === 'DEBT_SERVICE')!.lines[0].leftOutBy, 'debt-service');
});

test('a hauler’s contamination charge left out; the rest of its bills stay', () => {
  const s = applyPicks(raw, { ...DEFAULT_PICKS, charges: { 'account:trash': ['contamination charge'] } });
  const trash = s.sections.find(x => x.key === 'UTILITIES')!.lines[0];
  assert.equal(trash.amount, 780);
  assert.equal(trash.counted['2026-01'], 350);
  assert.equal(trash.chargesOff, 50);
  assert.equal(s.totals.operating, 1630 - 50);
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
  assert.equal(s.totals.operating, 1430);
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
  assert.equal(s.totals.operating, 1630, 'not operating costs');
});

test('a charge’s key, and picks made safe', () => {
  assert.equal(chargeKey('Contamination Fee (2)'), 'contamination fee');
  assert.equal(chargeKey('  CONTAMINATION   fee '), 'contamination fee');
  const p = cleanPicks({ off: ['a', 3], charges: { x: ['y', 1], z: 'no' }, reimbursements: 'weird', noFees: 'yes' });
  assert.deepEqual(p, { off: ['a'], charges: { x: ['y'] }, reimbursements: 'income', noFees: false, debtService: false, capital: false });
});
