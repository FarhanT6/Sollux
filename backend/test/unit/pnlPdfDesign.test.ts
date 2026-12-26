/**
 * The P&L's Sollux PDF (the owner's templates): each layout draws from the statement's rows, breaks over pages with
 * the footer on each, and names the period the way the templates do. Made-up figures.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { designPnlPdf, figureHeads, periodLabel, type DesignInput, type DesignRow } from '../../src/services/pnlPdfDesign';

const months = ['2026-07', '2026-08', '2026-09'];
const by = (a: number, b: number, c: number) => ({ '2026-07': a, '2026-08': b, '2026-09': c });
const rows = (lines: number): DesignRow[] => [
  { kind: 'heading', label: 'Income' },
  { kind: 'section', label: 'Rent' },
  ...Array.from({ length: lines }, (_, i) => ({ kind: 'line' as const, label: `Unit ${i + 1}`, months: by(1000, 1000, 1000), amount: 3000 })),
  { kind: 'subtotal', label: 'Total rent', months: by(1000 * lines, 1000 * lines, 1000 * lines), amount: 3000 * lines },
  { kind: 'total', label: 'Total income', months: by(1000 * lines, 1000 * lines, 1000 * lines), amount: 3000 * lines },
  { kind: 'heading', label: 'Operating expenses' },
  { kind: 'single', label: 'Insurance', months: by(100, 100, 100), amount: 300 },
  { kind: 'total', label: 'Total operating expenses', months: by(100, 100, 100), amount: 300 },
  { kind: 'grand', label: 'Net operating income', months: by(1000 * lines - 100, 1000 * lines - 100, 1000 * lines - 100), amount: 3000 * lines - 300 },
  { kind: 'section', label: 'Debt service' },
  { kind: 'line', label: 'Example Bank (••1234)', months: by(400, 400, 400), amount: 1200 },
  { kind: 'grand', label: 'Net cash flow', months: by(1000 * lines - 500, 1000 * lines - 500, 1000 * lines - 500), amount: 3000 * lines - 1500 },
];
const input = (layout: DesignInput['layout'], lines = 3, extra: Partial<DesignInput> = {}): DesignInput => ({
  layout, columns: 'total', title: 'Profit and loss statement',
  property: { name: '1200 Elm Grove Ln', address: '1200 Elm Grove Ln, Vista, CA', units: 3 },
  months, from: '2026-07', to: '2026-09', basis: 'paid', rows: rows(lines), income: 3000 * lines,
  noiMonths: by(1000 * lines - 100, 1000 * lines - 100, 1000 * lines - 100), belowLabel: 'Financing',
  prepared: 'Dec 25, 2026', ...extra,
});
const pages = async (d: DesignInput) => (await PDFDocument.load(await designPnlPdf([d]))).getPages();

test('the period as the templates name it', () => {
  assert.equal(periodLabel('2026-07', '2026-09'), 'Q3 2026');
  assert.equal(periodLabel('2026-01', '2026-12'), '2026');
  assert.equal(periodLabel('2026-07', '2026-07'), 'July 2026');
  assert.equal(periodLabel('2026-02', '2026-04'), 'Feb 2026 – Apr 2026');
  assert.equal(periodLabel('2025-10', '2026-09'), 'Oct 2025 – Sep 2026');
});

test('the figure columns: the period with a month of it beside; one month has only its amount', () => {
  assert.deepEqual(figureHeads({ months, from: '2026-07', to: '2026-09' }, 'total'), ['Q3 2026', 'Per month']);
  const year = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
  assert.deepEqual(figureHeads({ months: year, from: '2026-01', to: '2026-12' }, 'monthly'), ['2026', 'Per month', '% of income']);
  assert.deepEqual(figureHeads({ months: year, from: '2025-10', to: '2026-09' }, 'total'), ['12 months', 'Per month']);
  assert.deepEqual(figureHeads({ months: ['2026-07'], from: '2026-07', to: '2026-07' }, 'total'), ['Amount']);
});

test('an eight-unit statement stays on one page, its rows closer together; the months follow in the same file', async () => {
  assert.equal((await pages(input('classic', 12))).length, 1);
  const both = (await PDFDocument.load(await designPnlPdf([input('classic', 12), input('months', 12)]))).getPages();
  assert.ok(both.length >= 2);
});

test('each layout draws on one letter page when it fits', async () => {
  for (const layout of ['classic', 'summary', 'months'] as const) {
    const p = await pages(input(layout));
    assert.equal(p.length, 1, layout);
    assert.deepEqual([p[0].getWidth(), p[0].getHeight()], [612, 792], layout);
  }
  const monthly = await pages(input('classic', 3, { columns: 'monthly' }));
  assert.equal(monthly.length, 1);
});

test('a long statement breaks over pages; a column per month beyond four is landscape', async () => {
  assert.ok((await pages(input('classic', 40))).length >= 2);
  assert.ok((await pages(input('summary', 40))).length >= 2);
  const twelve = Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`);
  const flat = (v: number) => Object.fromEntries(twelve.map(m => [m, v]));
  const t12 = await pages(input('months', 30, {
    months: twelve, from: '2026-01', to: '2026-12', title: 'Trailing 12-month operating statement (T-12)',
    rows: rows(30).map(r => (r.months ? { ...r, months: flat((r.amount ?? 0) / 12) } : r)), noiMonths: flat(100),
  }));
  assert.ok(t12.length >= 2);
  assert.deepEqual([t12[0].getWidth(), t12[0].getHeight()], [792, 612]);
});

test('no income and nothing below net operating income still draws', async () => {
  const bare: DesignRow[] = [
    { kind: 'heading', label: 'Income' }, { kind: 'total', label: 'Total income', amount: 0, months: by(0, 0, 0) },
    { kind: 'heading', label: 'Operating expenses' }, { kind: 'total', label: 'Total operating expenses', amount: 0, months: by(0, 0, 0) },
    { kind: 'grand', label: 'Net operating income', amount: 0, months: by(0, 0, 0) },
  ];
  for (const layout of ['classic', 'summary', 'months'] as const) {
    assert.equal((await pages(input(layout, 0, { rows: bare, income: 0, noiMonths: by(0, 0, 0), belowLabel: null }))).length, 1, layout);
  }
});
