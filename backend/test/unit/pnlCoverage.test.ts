/**
 * Property tax and insurance counted by the months each covers: a calendar year holds half of each fiscal tax year,
 * a policy's premium by the day of its term, and what nothing on file covers estimated and named. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taxCoverage, insuranceCoverage, taxYearMonths, periodWords } from '../../src/lib/pnlCoverage';
import { applyPicks, DEFAULT_PICKS, cleanPicks, methodNotes, type PnlRaw } from '../../src/lib/pnlStatement';

const YEAR = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
const sum = (m: Record<string, number>) => Math.round(Object.values(m).reduce((t, v) => t + v, 0) * 100) / 100;

test('a tax year covers its own twelve months', () => {
  assert.deepEqual(taxYearMonths('2025-26')!.months.slice(0, 2), ['2025-07', '2025-08']);
  assert.equal(taxYearMonths('2025-2026')!.months[11], '2026-06');
  assert.deepEqual(taxYearMonths('2026')!.months.slice(0, 1), ['2026-01']);
  assert.equal(periodWords(['2026-01', '2026-02', '2026-06']), 'Jan – Jun 2026');
});

test('calendar 2026: half of 2025-26 and half of 2026-27; a missing year estimated at the cap and named', () => {
  const both = taxCoverage([{ id: 'a', taxYear: '2025-2026', annual: 588 }, { id: 'b', taxYear: '2026-2027', annual: 600 }], YEAR, { fiscal: true, capPct: 2 });
  assert.equal(both.gaps.length, 0);
  assert.deepEqual(both.lines.map(l => [l.label, sum(l.months)]), [['Tax year 2025-2026', 294], ['Tax year 2026-2027', 300]]);
  assert.equal(both.lines[0].months['2026-07'], 0);
  assert.equal(both.lines[1].months['2026-06'], 0);

  const one = taxCoverage([{ id: 'b', taxYear: '2026-2027', annual: 600 }], YEAR, { fiscal: true, capPct: 2 });
  assert.equal(one.gaps.length, 1);
  const g = one.gaps[0];
  assert.equal(g.label, 'Tax year 2025-2026');
  assert.equal(g.period, 'Jan – Jun 2026');
  assert.equal(g.estimatedFrom, '2026-2027');
  assert.equal(g.estimate, 294.12, '600 a year less the 2% cap, for six months');
  const est = one.lines.find(l => l.missing)!;
  assert.equal(est.label, 'Tax year 2025-2026 (estimated)');
  assert.equal(est.months['2026-01'], 49.02);

  // Bought in March: the months before are not missing.
  const bought = taxCoverage([{ id: 'b', taxYear: '2026-2027', annual: 600 }], YEAR, { fiscal: true, capPct: 2, since: '2026-03-15' });
  assert.equal(bought.gaps[0].period, 'Mar – Jun 2026');
});

test("a policy's premium by the day of its term, its finance charge on its own, and the days before it estimated", () => {
  const r = insuranceCoverage([{ key: 'p1', label: 'Harbor Mutual', from: '2026-05-15', to: '2027-05-15', premium: 730, financeCharge: 73, stands: ['account:x'] }], YEAR, {});
  const line = r.lines.find(l => !l.missing)!;
  assert.equal(line.months['2026-05'], 37.4, '17 days of premium and finance charge');
  assert.equal(line.months['2026-04'], 0);
  const prem = line.charges!.find(c => c.key === 'premium')!, fin = line.charges!.find(c => c.key === 'finance charge')!;
  assert.equal(prem.total, 462, '231 days at $2');
  assert.equal(fin.total, 46.2);
  assert.match(line.sub!, /May 15, 2026 – May 15, 2027 · \$730\.00 premium \+ \$73\.00 finance charge · 231 of 365 days/);
  assert.equal(r.gaps.length, 1);
  assert.equal(r.gaps[0].period, 'Jan 1, 2026 – May 14, 2026');
  assert.equal(r.gaps[0].estimate, 268, '134 days at the next policy’s $2 a day');
  assert.match(r.gaps[0].estimatedFrom!, /Harbor Mutual policy from May 15, 2026/);
  // No policy with a term: nothing to count that way.
  assert.equal(insuranceCoverage([], YEAR, {}).lines.length, 0);
});

test('the statement counts them by coverage on its own on the billed basis, and the owner can choose the records', () => {
  const tax = taxCoverage([{ id: 'b', taxYear: '2026-2027', annual: 600 }], YEAR, { fiscal: true, capPct: 2 });
  const zero = Object.fromEntries(YEAR.map(m => [m, 0]));
  const raw: PnlRaw = {
    months: YEAR,
    sections: [
      { key: 'RENT', label: 'Rent', kind: 'income', lines: [{ key: 'rent:1', label: 'Unit A', months: Object.fromEntries(YEAR.map(m => [m, 1000])) }] },
      { key: 'PROPERTY_TAX', label: 'Property tax', kind: 'expense', lines: [{ key: 'tax:b', label: 'County Tax Collector', months: { ...zero, '2026-11': 300 } }] },
    ],
    covered: { PROPERTY_TAX: tax.lines }, gaps: tax.gaps, defaultCount: { PROPERTY_TAX: 'covered' },
  };
  const s = applyPicks(raw, DEFAULT_PICKS);
  const sec = s.sections.find(x => x.key === 'PROPERTY_TAX')!;
  assert.equal(sec.how, 'covered');
  assert.equal(sec.total, 594.12, '2025-26 estimated for Jan–Jun, 2026-27 for Jul–Dec');
  assert.ok(sec.lines.every(l => l.countedBy === 'covered'));
  assert.equal(s.gaps.length, 1);
  assert.ok(methodNotes(s).some(n => /by the months each tax year covers/.test(n)));
  assert.ok(methodNotes(s).some(n => /estimated from the nearest one/.test(n)));

  // The estimate used as the figure: no longer a gap.
  const used = applyPicks(raw, { ...DEFAULT_PICKS, set: { 'cover:tax-missing:2025-2026': { amount: 294.12, per: 'total' } } });
  assert.equal(used.gaps.length, 0);
  // Records instead (kept as said, though coverage is the default).
  const rec = applyPicks(raw, cleanPicks({ ...DEFAULT_PICKS, count: { PROPERTY_TAX: 'actual' } }));
  assert.equal(rec.sections.find(x => x.key === 'PROPERTY_TAX')!.total, 300);
  assert.equal(rec.gaps.length, 0);
});
