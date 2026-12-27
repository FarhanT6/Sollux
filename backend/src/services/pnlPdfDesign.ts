/**
 * The P&L statement's Sollux PDF, drawn to the owner's own templates: the Sollux mark and a tag top right, the
 * statement's title, the property, income and operating expenses in boxed tables, net operating income, what is
 * below it, and a dark band with the result — on a cream page, footed with the period and the page.
 *
 * Three layouts, each from the same statement (services/pnlStatement.ts builds the rows: the owner's picks, counting,
 * hand-set and added lines, adjustments, every line or totals by kind — nothing here decides a figure):
 * - classic: the property statement — the period and a month of it beside, and each line's share of income when asked;
 *   on one page, its rows closer together, whenever they fit;
 * - months: a column per month and the total (portrait to four months, landscape beyond, a T-12);
 * - summary: the owner summary — net operating income large with each month's (or quarter's), income, operating
 *   expenses and the margin, income and expenses side by side with the share of income, then what is below it.
 */
import { PDFDocument, StandardFonts, rgb, setCharacterSpacing, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import { printable, wrap } from './rentLedger';

export interface DesignRow { kind: 'heading' | 'section' | 'single' | 'line' | 'subtotal' | 'total' | 'grand'; label: string; months?: Record<string, number>; amount?: number }
export interface DesignInput {
  layout: 'classic' | 'summary' | 'months';
  /** classic: the period and a month of it, or those with the share of income. */
  columns: 'total' | 'monthly';
  title: string;
  property: { name: string; address: string; units?: number | null };
  months: string[];
  from: string; to: string; basis: 'paid' | 'billed';
  rows: DesignRow[];
  income: number;
  /** Net operating income by month. */
  noiMonths: Record<string, number>;
  /** What the rows below net operating income are (debt service, capital), when there are any. */
  belowLabel: string | null;
  prepared: string;
}

// The templates' colours (px figures ×0.75 = points throughout).
const PAGE = rgb(1, 0.996, 0.98);
const INK = rgb(0.137, 0.145, 0.18);
const MUTED = rgb(0.408, 0.404, 0.416);
const ACCENT = rgb(0.71, 0.384, 0.251);
const ACCENT_TEXT = rgb(0.682, 0.349, 0.224);
const TINT = rgb(0.941, 0.922, 0.898);
const HEAD = rgb(0.937, 0.918, 0.894);
const BORDER = rgb(0.894, 0.878, 0.859);
const RULE = rgb(0.922, 0.91, 0.894);
const TOTAL = rgb(0.973, 0.965, 0.949);
const LEDGER_TOTAL = rgb(0.945, 0.922, 0.894);
const DARK = rgb(0.149, 0.161, 0.2);
const HERO = rgb(0.141, 0.153, 0.192);
const PEACH = rgb(1, 0.812, 0.706);
const HERO_LABEL = rgb(1, 0.808, 0.702);
const META_RULE = rgb(0.867, 0.843, 0.816);
const FOOT_RULE = rgb(0.863, 0.847, 0.827);
const WHITE = rgb(1, 1, 1);

const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const mi = (m: string) => Number(m.slice(5)) - 1;
const money = (n: number, cents = true) => {
  const s = `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`;
  return n < -0.004 ? `(${s})` : s;
};
const pct = (part: number, whole: number) => (Math.abs(whole) > 0.004 ? `${((part / whole) * 100).toFixed(1)}%` : '—');

/** The period as the templates put it: "Q3 2026", "2026", "July 2026", else "Jul 2026 – Sep 2027". */
export function periodLabel(from: string, to: string): string {
  const [fy, fm] = [Number(from.slice(0, 4)), mi(from)];
  const [ty, tm] = [Number(to.slice(0, 4)), mi(to)];
  if (from === to) return `${MONTHS_LONG[fm]} ${fy}`;
  if (fy === ty && fm === 0 && tm === 11) return String(fy);
  if (fy === ty && fm % 3 === 0 && tm === fm + 2) return `Q${fm / 3 + 1} ${fy}`;
  return `${MONTHS_SHORT[fm]} ${fy} – ${MONTHS_SHORT[tm]} ${ty}`;
}

/** The figure columns' headings: the period ("2026", "12 months"), a month of it (÷ 12 for a year), the share of income. */
export function figureHeads(d: { months: string[]; from: string; to: string }, columns: 'total' | 'monthly'): string[] {
  const n = d.months.length;
  if (n <= 1) return columns === 'monthly' ? ['Amount', 'Per month', '% of income'] : ['Amount'];
  const period = periodLabel(d.from, d.to);
  const head = /^(\d{4}|Q\d \d{4})$/.test(period) ? period : `${n} months`;
  return [head, 'Per month', ...(columns === 'monthly' ? ['% of income'] : [])];
}

/** The pages, the cursor and the drawing helpers. */
class Sheet {
  pages: PDFPage[] = [];
  page!: PDFPage;
  y = 0;
  readonly M = 43.5;
  readonly top: number;
  readonly bottom = 54;
  constructor(readonly doc: PDFDocument, readonly W: number, readonly H: number, readonly reg: PDFFont, readonly bold: PDFFont, readonly serif: PDFFont, private runningHead: string) {
    this.top = H - 36.75;
  }
  get right() { return this.W - this.M; }
  get width() { return this.W - 2 * this.M; }
  newPage(first = false) {
    this.page = this.doc.addPage([this.W, this.H]);
    this.pages.push(this.page);
    this.page.drawRectangle({ x: 0, y: 0, width: this.W, height: this.H, color: PAGE });
    this.y = this.top;
    if (!first) { this.text(this.runningHead, this.M, this.y - 8, 7.5, this.reg, MUTED); this.y -= 22; }
  }
  /** Room for h more points on this page, else a new one (true when it broke). */
  need(h: number): boolean {
    if (this.y - h >= this.bottom) return false;
    this.newPage();
    return true;
  }
  w(t: string, size: number, font: PDFFont, spacing = 0) {
    const p = printable(font, t);
    return font.widthOfTextAtSize(p, size) + Math.max(0, p.length - 1) * spacing;
  }
  text(t: string, x: number, baseline: number, size: number, font: PDFFont, color: RGB = INK, spacing = 0) {
    const p = printable(font, t);
    if (!p) return;
    if (spacing) this.page.pushOperators(setCharacterSpacing(spacing));
    this.page.drawText(p, { x, y: baseline, size, font, color });
    if (spacing) this.page.pushOperators(setCharacterSpacing(0));
  }
  rtext(t: string, xr: number, baseline: number, size: number, font: PDFFont, color: RGB = INK, spacing = 0) {
    this.text(t, xr - this.w(t, size, font, spacing), baseline, size, font, color, spacing);
  }
  /** Small spaced capitals, as the templates' labels. */
  caps(t: string, x: number, baseline: number, color: RGB = MUTED, size = 7.5, right = false) {
    const s = t.toUpperCase();
    if (right) this.rtext(s, x, baseline, size, this.bold, color, size * 0.155);
    else this.text(s, x, baseline, size, this.bold, color, size * 0.155);
  }
  /** A rectangle with its top-left at (x, top), rounded on the corners asked. */
  rect(x: number, top: number, w: number, h: number, o: { r?: number; fill?: RGB; stroke?: RGB; strokeW?: number; corners?: 'all' | 'top' | 'bottom' | 'none' }) {
    const r = Math.min(o.r ?? 0, h / 2, w / 2);
    const c = o.corners ?? 'all';
    const tl = c === 'all' || c === 'top' ? r : 0, tr = tl;
    const bl = c === 'all' || c === 'bottom' ? r : 0, br = bl;
    if (!tl && !bl) {
      this.page.drawRectangle({ x, y: top - h, width: w, height: h, ...(o.fill ? { color: o.fill } : {}), ...(o.stroke ? { borderColor: o.stroke, borderWidth: o.strokeW ?? 0.75 } : {}) });
      return;
    }
    // SVG coordinates from the top-left, y downward.
    const d = [
      `M ${tl} 0`, `H ${w - tr}`, tr ? `Q ${w} 0 ${w} ${tr}` : `L ${w} 0`,
      `V ${h - br}`, br ? `Q ${w} ${h} ${w - br} ${h}` : `L ${w} ${h}`,
      `H ${bl}`, bl ? `Q 0 ${h} 0 ${h - bl}` : `L 0 ${h}`,
      `V ${tl}`, tl ? `Q 0 0 ${tl} 0` : 'L 0 0', 'Z',
    ].join(' ');
    this.page.drawSvgPath(d, { x, y: top, ...(o.fill ? { color: o.fill } : {}), ...(o.stroke ? { borderColor: o.stroke, borderWidth: o.strokeW ?? 0.75 } : {}) });
  }
  line(x1: number, y1: number, x2: number, y2: number, color: RGB, thickness = 0.75) {
    this.page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness, color });
  }
  /** Text sized down until it fits the width. */
  fit(t: string, max: number, size: number, font: PDFFont, spacing = 0): number {
    let s = size;
    while (s > 9 && this.w(t, s, font, spacing * (s / size)) > max) s -= 0.5;
    return s;
  }
}

/** The page's head: the Sollux mark, and the tag top right with its accent rule. */
function brandHead(sh: Sheet, tag: string) {
  const y = sh.y;
  sh.page.drawSvgPath('M3 25V11L13.5 3 24 11V25M9 25V16H18V25', { x: sh.M, y, scale: 0.75, borderColor: ACCENT, borderWidth: 2.6 });
  sh.text('SOLLUX', sh.M + 28, y - 16.5, 18, sh.bold, INK, 3.75);
  sh.caps(tag, sh.right, y - 13.5, INK, 7.5, true);
  sh.line(sh.right - 60, y - 21.75, sh.right, y - 21.75, ACCENT, 1.5);
  sh.y -= 21 + 22.5;
}

/** The footer on every page: when it was prepared, the period, and the page of them all. */
function footers(sh: Sheet, d: DesignInput, before: number, all: number) {
  const period = periodLabel(d.from, d.to);
  sh.pages.forEach((pg, i) => {
    sh.page = pg;
    const y = 28.5 + 11.25;
    sh.line(sh.M, y, sh.right, y, FOOT_RULE, 0.75);
    sh.caps(`Prepared with Sollux · ${d.prepared}`, sh.M, 28.5, MUTED, 6.75);
    sh.caps(`${period}${all > 1 ? `   /   Page ${before + i + 1} of ${all}` : ''}`, sh.right, 28.5, MUTED, 6.75, true);
  });
}

/** The address line: the street and, for more than one unit, how many. */
const addressLine = (d: DesignInput) => {
  const parts = [d.property.address && d.property.address !== d.property.name ? d.property.address : null, d.property.units && d.property.units > 1 ? `${d.property.units} units` : null].filter(Boolean);
  return parts.join('  •  ');
};

/** The rows the statement gives, cut into income, operating expenses, net operating income, what is below it, the result. */
function partsOf(rows: DesignRow[]) {
  const income: DesignRow[] = [], expenses: DesignRow[] = [], below: DesignRow[] = [];
  let incomeTotal: DesignRow | null = null, expenseTotal: DesignRow | null = null, noi: DesignRow | null = null, net: DesignRow | null = null;
  let part: 'income' | 'expenses' | 'below' = 'income';
  for (const r of rows) {
    if (r.kind === 'heading') { part = /income/i.test(r.label) ? 'income' : 'expenses'; continue; }
    if (r.kind === 'total') { if (part === 'income') incomeTotal = r; else expenseTotal = r; continue; }
    if (r.kind === 'grand') { if (!noi) { noi = r; part = 'below'; } else net = r; continue; }
    (part === 'income' ? income : part === 'expenses' ? expenses : below).push(r);
  }
  // Below net operating income, a part with one line is one row ("Debt service · Example Bank (••1234)"), as the
  // templates' "Mortgage interest".
  const folded: DesignRow[] = [];
  for (let i = 0; i < below.length; i++) {
    const r = below[i], next = below[i + 1], after = below[i + 2];
    if (r.kind === 'section' && next?.kind === 'line' && after?.kind !== 'line' && after?.kind !== 'subtotal') {
      folded.push({ ...next, kind: 'single', label: `${r.label} · ${next.label}` }); i++;
    } else folded.push(r);
  }
  return { income, expenses, below: folded, incomeTotal, expenseTotal, noi, net };
}

// ── Boxed tables (classic and summary) ────────────────────────────────────────────────────────────

interface Cols { heads: string[]; widths: number[]; values: (r: DesignRow) => string[] }
/** How close the rows of a boxed table are: the row's height, its text, and the space around the text. */
interface Density { base: number; size: number; around: number }
const density = (base: number, size: number): Density => ({ base, size, around: base - size - 3.5 });
const ROOMY = density(27, 10.5);
const DENSITIES: Density[] = [ROOMY, density(23.5, 10.25), density(20.5, 9.75), density(18.5, 9.5), density(17, 9)];

function boxRowHeight(sh: Sheet, r: DesignRow, labelW: number, { base, size, around }: Density) {
  const font = r.kind === 'line' ? sh.reg : sh.bold;
  const indent = r.kind === 'line' ? 9 : 0;
  const n = wrap(font, r.label, size, labelW - indent).length;
  return Math.max(r.kind === 'total' ? base + 3 : r.kind === 'section' ? base - 4 : base, n * (size + 3.5) + around - (r.kind === 'section' ? 4 : 0));
}

/** A boxed table with its header row; it breaks over pages, the header again at the top of each. */
function box(sh: Sheet, x: number, w: number, head: string, rows: DesignRow[], cols: Cols, dn: Density = ROOMY) {
  const { base, size } = dn, pad = 14.25;
  const valuesW = cols.widths.reduce((t, c) => t + c, 0);
  const labelW = w - 2 * pad - valuesW - 6;
  const headH = 25.5;
  const heights = rows.map(r => boxRowHeight(sh, r, labelW, dn));
  let segTop = 0;
  const drawHead = () => {
    segTop = sh.y;
    sh.rect(x, sh.y, w, headH, { r: 6, fill: HEAD, corners: 'top' });
    const b = sh.y - headH / 2 - 2.6;
    sh.caps(head, x + pad, b);
    let xr = x + w - pad;
    for (let i = cols.heads.length - 1; i >= 0; i--) { if (cols.heads[i]) sh.caps(cols.heads[i], xr, b, MUTED, 7.5, true); xr -= cols.widths[i]; }
    sh.line(x, sh.y - headH, x + w, sh.y - headH, RULE);
    sh.y -= headH;
  };
  const closeSeg = () => sh.rect(x, segTop, w, segTop - sh.y, { r: 6, stroke: BORDER, strokeW: 0.75 });
  sh.need(headH + (heights[0] ?? base));
  drawHead();
  let firstInSeg = true;
  // A heading stays with its first line, and a total with the line above it: never alone at the top of a page.
  const keep = (i: number): number => heights[i] + (i + 1 < rows.length && (rows[i].kind === 'section' || rows[i + 1].kind === 'subtotal' || rows[i + 1].kind === 'total') ? keep(i + 1) : 0);
  rows.forEach((r, i) => {
    const h = heights[i];
    if (sh.y - keep(i) < sh.bottom) { closeSeg(); sh.newPage(); drawHead(); firstInSeg = true; }
    const lastInSeg = i === rows.length - 1 || sh.y - h - keep(i + 1) < sh.bottom;
    const fill = r.kind === 'total' ? TOTAL : WHITE;
    sh.rect(x, sh.y, w, h, { r: 6, fill, corners: lastInSeg ? 'bottom' : 'none' });
    if (!firstInSeg) sh.line(x, sh.y, x + w, sh.y, RULE);
    firstInSeg = false;
    // A part of one line ("Insurance") is named as the parts are, its figure as a line's.
    const font = r.kind === 'line' ? sh.reg : sh.bold, figure = r.kind === 'single' ? sh.reg : font;
    const color = r.kind === 'subtotal' ? MUTED : INK;
    const indent = r.kind === 'line' ? 9 : 0;
    const lines = wrap(font, r.label, size, labelW - indent);
    const first = sh.y - (h - lines.length * (size + 3.5) + 3.5) / 2 - size * 0.78;
    lines.forEach((ln, k) => sh.text(ln, x + pad + indent, first - k * (size + 3.5), size, font, color));
    if (r.kind !== 'section') {
      const vals = cols.values(r);
      let xr = x + w - pad;
      for (let k = vals.length - 1; k >= 0; k--) { sh.rtext(vals[k], xr, first, size, figure, color); xr -= cols.widths[k]; }
    }
    sh.y -= h;
  });
  closeSeg();
}

/** A row on the page, outside a box (net operating income with what is below it). */
function looseRow(sh: Sheet, r: DesignRow, cols: Cols, o: { fill?: RGB; bold?: boolean } = {}, dn: Density = ROOMY) {
  const pad = 14.25, { size, base } = dn;
  const valuesW = cols.widths.reduce((t, c) => t + c, 0);
  const labelW = sh.width - 2 * pad - valuesW - 6;
  const h = boxRowHeight(sh, r, labelW, o.fill ? { ...dn, base: base + 3 } : dn);
  sh.need(h + (r.kind === 'section' ? base : 0));
  if (o.fill) sh.rect(sh.M, sh.y, sh.width, h, { fill: o.fill });
  const font = o.bold || r.kind === 'section' || r.kind === 'subtotal' ? sh.bold : sh.reg;
  const indent = r.kind === 'line' ? 9 : 0;
  const lines = wrap(font, r.label, size, labelW - indent);
  const first = sh.y - (h - lines.length * (size + 3.5) + 3.5) / 2 - size * 0.78;
  lines.forEach((ln, k) => sh.text(ln, sh.M + pad + indent, first - k * (size + 3.5), size, font, r.kind === 'subtotal' ? MUTED : INK));
  if (r.kind !== 'section') {
    const vals = cols.values(r);
    let xr = sh.right - pad;
    for (let k = vals.length - 1; k >= 0; k--) { sh.rtext(vals[k], xr, first, size, font, r.kind === 'subtotal' ? MUTED : INK); xr -= cols.widths[k]; }
  }
  sh.line(sh.M, sh.y - h, sh.right, sh.y - h, RULE);
  sh.y -= h;
}

/** The dark band with the result. */
function resultBand(sh: Sheet, r: DesignRow, cols: Cols) {
  const h = 43.5, pad = 14.25;
  sh.need(h + 4);
  sh.rect(sh.M, sh.y, sh.width, h, { r: 5.25, fill: DARK });
  const b = sh.y - h / 2 - 4.7;
  const valuesW = cols.widths.reduce((t, c) => t + c, 0);
  const label = printable(sh.bold, r.label);
  sh.text(label, sh.M + pad, b, sh.fit(label, sh.width - 2 * pad - valuesW - 8, 13.5, sh.bold), sh.bold, WHITE);
  const vals = cols.values(r);
  let xr = sh.right - pad;
  for (let k = vals.length - 1; k >= 0; k--) { sh.rtext(vals[k], xr, b, k === 0 ? 13.5 : 10.5, k === 0 ? sh.bold : sh.reg, k === 0 ? PEACH : WHITE); xr -= cols.widths[k]; }
  sh.y -= h;
}

/** The figure columns of the boxed layouts: the period, a month of it, and the share of income when asked. */
function boxCols(d: DesignInput, columns: DesignInput['columns']): Cols {
  const n = Math.max(1, d.months.length);
  const heads = figureHeads(d, columns);
  return {
    heads, widths: heads.length === 1 ? [110] : heads.length === 2 ? [104, 92] : [94, 84, 72],
    values: r => (r.amount == null ? heads.map(() => '') : [money(r.amount), money(r.amount / n), pct(r.amount, d.income)].slice(0, heads.length)),
  };
}

// ── Layouts ──────────────────────────────────────────────────────────────────────────────────────

function classic(sh: Sheet, d: DesignInput) {
  const p = partsOf(d.rows);
  const cols = boxCols(d, d.columns);
  brandHead(sh, 'Property statement');
  // Title and the period / basis beside it.
  const metaW = 206, metaX = sh.right - metaW;
  const title = d.title === 'Profit and loss statement' ? 'Profit & Loss' : d.title;
  const ts = sh.fit(title, metaX - sh.M - 14, 25.5, sh.bold, -0.9);
  sh.text(title, sh.M, sh.y - 20, ts, sh.bold, INK, -0.9 * (ts / 25.5));
  sh.text('Property income and expenses', sh.M, sh.y - 38, 10.5, sh.reg, MUTED);
  sh.line(metaX, sh.y + 2, metaX, sh.y - 47, META_RULE, 0.75);
  sh.caps('Period', metaX + 16.5, sh.y - 12);
  sh.text(periodLabel(d.from, d.to), metaX + 16.5 + 82, sh.y - 12.5, 10.5, sh.reg, INK);
  sh.caps('Basis', metaX + 16.5, sh.y - 31.5);
  sh.text(d.basis === 'paid' ? 'Cash' : 'Billed (accrual)', metaX + 16.5 + 82, sh.y - 32, 10.5, sh.reg, INK);
  sh.y -= 47 + 12;
  // The property.
  const addr = addressLine(d);
  const bh = addr ? 64 : 50;
  sh.rect(sh.M, sh.y, sh.width, bh, { r: 6, fill: TINT });
  sh.caps('Property', sh.M + 17.25, sh.y - 18.5, ACCENT_TEXT);
  sh.text(d.property.name, sh.M + 17.25, sh.y - 36, 12, sh.bold, INK);
  if (addr) sh.text(addr, sh.M + 17.25, sh.y - 52.5, 10.5, sh.reg, MUTED);
  sh.y -= bh + 12;
  boxes(sh, d, p, cols);
}

/** Income and operating expenses boxed, net operating income, what is below it and the result. */
function boxes(sh: Sheet, d: DesignInput, p: ReturnType<typeof partsOf>, cols: Cols) {
  const income = [...p.income, ...(p.incomeTotal ? [p.incomeTotal] : [])], expenses = [...p.expenses, ...(p.expenseTotal ? [p.expenseTotal] : [])];
  // The roomiest rows that keep the statement on this page; when none do, the roomy ones over two.
  const labelW = sh.width - 28.5 - cols.widths.reduce((t, c) => t + c, 0) - 6;
  const tall = (dn: Density) => {
    const rows = (list: DesignRow[]) => list.reduce((t, r) => t + boxRowHeight(sh, r, labelW, dn), 0);
    return 25.5 + rows(income) + 12 + 25.5 + rows(expenses) + 12 + (p.net && p.below.length ? rows(p.below) + (p.noi ? dn.base + 3 : 0) : 0) + 47.5;
  };
  const dn = DENSITIES.find(x => sh.y - tall(x) >= sh.bottom) ?? ROOMY;
  box(sh, sh.M, sh.width, 'Income', income, cols, dn);
  sh.y -= 12;
  box(sh, sh.M, sh.width, 'Operating expenses', expenses, cols, dn);
  sh.y -= 12;
  below(sh, p, cols, dn);
}

function below(sh: Sheet, p: ReturnType<typeof partsOf>, cols: Cols, dn: Density) {
  if (p.net && p.below.length) {
    if (dn === ROOMY) sh.need(blockHeight(p.below, 1) + 30);
    if (p.noi) looseRow(sh, p.noi, cols, { fill: TOTAL, bold: true }, dn);
    for (const r of p.below) looseRow(sh, r, cols, {}, dn);
    resultBand(sh, p.net, cols);
  } else if (p.noi) resultBand(sh, p.noi, cols);
}

/** What is below net operating income and the result band, kept together on a page when it fits on one. */
const blockHeight = (rows: DesignRow[], extra = 0) => Math.min(400, (rows.length + extra) * 27 + 47.5);

function summary(sh: Sheet, d: DesignInput) {
  const p = partsOf(d.rows);
  const cols = boxCols(d, 'total');
  brandHead(sh, 'Owner summary');
  const period = periodLabel(d.from, d.to);
  const tag = `Profit & loss   /   ${period}`;
  const tagW = sh.w(tag.toUpperCase(), 7.5, sh.bold, 1.16);
  const ns = sh.fit(d.property.name, sh.width - tagW - 18, 25.5, sh.bold, -0.9);
  sh.text(d.property.name, sh.M, sh.y - 20, ns, sh.bold, INK, -0.9 * (ns / 25.5));
  sh.caps(tag, sh.right, sh.y - 15, MUTED, 7.5, true);
  sh.y -= 34;
  const addr = addressLine(d);
  if (addr) { sh.text(addr, sh.M, sh.y - 10, 10.5, sh.reg, MUTED); sh.y -= 22; }
  sh.y -= 4;

  // Net operating income, large, with each month's — or each quarter's or year's over a longer period.
  const noi = p.noi?.amount ?? 0;
  const parts = periodParts(d.months, d.noiMonths);
  const heroH = Math.max(90, 42 + parts.length * 15.75);
  sh.rect(sh.M, sh.y, sh.width, heroH, { r: 7.5, fill: HERO });
  sh.caps('Net operating income', sh.M + 19.5, sh.y - 30 - (heroH - 90) / 2, HERO_LABEL);
  sh.text(money(noi), sh.M + 19.5, sh.y - 30 - (heroH - 30) / 2 - 8, 31.5, sh.bold, WHITE, -0.75);
  parts.forEach((pp, i) => {
    const b = sh.y - 25.5 - i * 15.75 - (heroH - 42 - parts.length * 15.75) / 2;
    const v = money(pp.value);
    sh.rtext(v, sh.right - 19.5, b, 10.5, sh.reg, WHITE);
    sh.rtext(pp.label, sh.right - 19.5 - sh.w(v, 10.5, sh.reg) - 7.5, b, 10.5, sh.reg, WHITE);
  });
  sh.y -= heroH + 12;

  // Income, operating expenses and the margin.
  const expenses = p.expenseTotal?.amount ?? 0;
  const mH = 61.5;
  sh.rect(sh.M, sh.y, sh.width, mH, { r: 6, fill: TINT });
  const cellW = (sh.width - 30) / 3;
  [['Income', money(d.income)], ['Operating expenses', money(expenses)], ['Operating margin', pct(noi, d.income)]].forEach(([label, value], i) => {
    const x = sh.M + 15 + i * cellW + (i ? 13.5 : 0);
    if (i) sh.line(sh.M + 15 + i * cellW, sh.y - 15, sh.M + 15 + i * cellW, sh.y - mH + 15, rgb(0.851, 0.824, 0.792), 0.75);
    sh.caps(label, x, sh.y - 22.5);
    sh.text(value, x, sh.y - 45, 17.25, sh.bold, INK);
  });
  sh.y -= mH + 18;

  // Income and the share of income on the left, operating expenses on the right — side by side when they fit.
  const incomeRows = [...p.income, ...(p.incomeTotal ? [p.incomeTotal] : [])];
  const expenseRows = [...p.expenses, ...(p.expenseTotal ? [p.expenseTotal] : [])];
  const gap = 16.5, leftW = (sh.width - gap) / 2.15, rightW = sh.width - gap - leftW;
  const splitCols: Cols = { heads: ['Amount'], widths: [Math.round(rightW * 0.34)], values: r => cols.values(r).slice(0, 1) };
  const leftCols: Cols = { heads: ['Amount'], widths: [Math.round(leftW * 0.36)], values: r => cols.values(r).slice(0, 1) };
  const dn = density(28.5, 10.5);
  const boxH = (rows: DesignRow[], w: number, c: Cols) => 25.5 + rows.reduce((t, r) => t + boxRowHeight(sh, r, w - 28.5 - c.widths[0] - 6, dn), 0);
  const shareH = 104;
  const leftH = boxH(incomeRows, leftW, leftCols) + 12 + shareH;
  const rightH = boxH(expenseRows, rightW, splitCols);
  // Side by side only when both columns fit on this page (what is below them may go on to the next).
  if (sh.y - Math.max(leftH, rightH) >= sh.bottom) {
    const top = sh.y;
    box(sh, sh.M, leftW, 'Income', incomeRows, leftCols, dn);
    sh.y -= 12;
    share(sh, sh.M, leftW, expenses, noi, d.income);
    const leftEnd = sh.y;
    sh.y = top;
    box(sh, sh.M + leftW + gap, rightW, 'Operating expenses', expenseRows, splitCols, dn);
    sh.y = Math.min(leftEnd, sh.y) - 10;
  } else {
    // Too long to sit side by side: the share of income first, then the two tables across the page.
    share(sh, sh.M, sh.width, expenses, noi, d.income);
    sh.y -= 12;
    box(sh, sh.M, sh.width, 'Income', incomeRows, cols);
    sh.y -= 12;
    box(sh, sh.M, sh.width, 'Operating expenses', expenseRows, cols);
    sh.y -= 15;
  }
  // What is below net operating income, and the result.
  if (p.net && p.below.length) {
    sh.need(blockHeight(p.below));
    for (const r of p.below) looseRow(sh, r, cols);
    resultBand(sh, p.net, cols);
  }
}

/** The share of income: a bar of operating expenses against what is left, and the two figures. */
function share(sh: Sheet, x: number, w: number, expenses: number, noi: number, income: number) {
  const h = 104;
  sh.rect(x, sh.y, w, h, { r: 6, fill: TINT });
  sh.caps('Share of income', x + 17.25, sh.y - 22.5);
  const barTop = sh.y - 33, barW = w - 34.5;
  const part = Math.abs(income) > 0.004 ? Math.max(0, Math.min(1, expenses / income)) : 0;
  sh.rect(x + 17.25, barTop, barW, 9, { r: 2.25, fill: DARK });
  if (part > 0) sh.rect(x + 17.25, barTop, Math.max(4.5, barW * part), 9, { r: 2.25, fill: ACCENT });
  sh.text('Expenses', x + 17.25, sh.y - 63, 10.5, sh.reg, ACCENT_TEXT);
  sh.rtext(pct(expenses, income), x + w - 17.25, sh.y - 63, 12, sh.bold, ACCENT_TEXT);
  sh.text('Operating income', x + 17.25, sh.y - 85.5, 10.5, sh.reg, MUTED);
  sh.rtext(pct(noi, income), x + w - 17.25, sh.y - 85.5, 12, sh.bold, MUTED);
  sh.y -= h;
}

/** The hero's lines: each month to six, each quarter to two years, each year beyond. */
function periodParts(months: string[], noi: Record<string, number>): { label: string; value: number }[] {
  const oneYear = new Set(months.map(m => m.slice(0, 4))).size === 1;
  if (months.length <= 6) return months.map(m => ({ label: oneYear ? MONTHS_LONG[mi(m)] : `${MONTHS_SHORT[mi(m)]} ${m.slice(0, 4)}`, value: noi[m] ?? 0 }));
  const groups = new Map<string, number>();
  const byQuarter = months.length <= 24;
  for (const m of months) {
    const key = byQuarter ? `Q${Math.floor(mi(m) / 3) + 1} ${m.slice(0, 4)}` : m.slice(0, 4);
    groups.set(key, (groups.get(key) ?? 0) + (noi[m] ?? 0));
  }
  return [...groups.entries()].map(([label, value]) => ({ label, value: Math.round(value * 100) / 100 }));
}

function byMonth(sh: Sheet, d: DesignInput) {
  const p = partsOf(d.rows);
  const n = d.months.length;
  const portrait = n <= 4;
  const quarter = /^Q\d /.test(periodLabel(d.from, d.to));
  brandHead(sh, n === 3 && quarter ? 'Quarterly report' : n === 12 ? (d.title.includes('T-12') ? 'Trailing 12 months' : 'Annual report') : 'Monthly report');
  const period = periodLabel(d.from, d.to);
  const title = d.title === 'Profit and loss statement' ? 'Profit & Loss' : d.title;
  const pw = sh.w(period, 10.5, sh.bold);
  const ts = sh.fit(title, sh.width - pw - 20, 30, sh.serif);
  sh.text(title, sh.M, sh.y - 24, ts, sh.serif, INK, -0.6 * (ts / 30));
  sh.rtext(period, sh.right, sh.y - 20, 10.5, sh.bold, INK);
  sh.y -= 40;
  const addr = addressLine(d);
  sh.text(d.property.name, sh.M, sh.y - 10, 10.5, sh.bold, MUTED);
  if (addr) sh.text(`   /   ${addr}`, sh.M + sh.w(d.property.name, 10.5, sh.bold), sh.y - 10, 10.5, sh.reg, MUTED);
  sh.y -= 26;

  // The columns: each month and the period.
  const oneYear = new Set(d.months.map(m => m.slice(0, 4))).size === 1;
  const heads = [...d.months.map(m => (portrait ? (oneYear ? MONTHS_LONG[mi(m)] : `${MONTHS_SHORT[mi(m)]} ${m.slice(0, 4)}`) : `${MONTHS_SHORT[mi(m)]} ${m.slice(2, 4)}`)),
    n === 3 && quarter ? 'Quarter' : n === 12 ? (d.title.includes('T-12') ? 'T-12' : 'Year') : 'Total'];
  const colW = portrait ? sh.width * 0.15 : (sh.width - (d.income < 1_000_000 ? 164 : 138)) / (n + 1);
  const labelW = sh.width - colW * (n + 1);
  const size = portrait ? 10.5 : 7.5, pad = portrait ? 6.75 : 4.5;
  const cents = portrait;
  // A month with nothing is a dash; a row that is $0 throughout ("self-managed") says so.
  const nil = (r: DesignRow) => (Math.abs(r.amount ?? 0) < 0.005 && d.months.every(m => Math.abs(r.months?.[m] ?? 0) < 0.005) ? money(0, cents) : '—');
  const values = (r: DesignRow) => [...d.months.map(m => (r.months ? (Math.abs(r.months[m] ?? 0) > 0.004 ? money(r.months[m], cents) : nil(r)) : '')), r.amount != null ? money(r.amount, cents) : ''];

  const fontOf = (r: DesignRow) => (r.kind === 'line' ? sh.reg : sh.bold);
  const indentOf = (r: DesignRow) => (r.kind === 'line' ? (portrait ? 7.5 : 6) : 0);
  const wrapped = (r: DesignRow) => wrap(fontOf(r), r.label, size, labelW - pad - indentOf(r) - 4);
  const tallRow = (r: DesignRow, row: number, dark = false) => Math.max(dark ? (portrait ? 36.75 : 24) : row, (wrapped(r).length - 1) * (size + 3) + row);
  // The roomiest rows that keep the table on this page; when none do, the roomy ones over two.
  const plainRows = [...p.income, ...(p.incomeTotal ? [p.incomeTotal] : []), ...p.expenses, ...(p.expenseTotal ? [p.expenseTotal] : []), ...(p.net && p.below.length ? [...p.below, p.net] : [])];
  const headings = (p.net && p.below.length ? 3 : 2) * (portrait ? 32 : 22);
  const rowSteps = portrait ? [27.75, 24, 21, 18.5] : [18.5, 16.5, 14.75, 13.25, 12.25];
  const rowH = rowSteps.find(h => sh.y - 25.5 - headings - plainRows.reduce((t, r) => t + tallRow(r, h), 0) - (p.noi ? tallRow(p.noi, h, true) : 0) >= sh.bottom) ?? rowSteps[0];

  const colHead = () => {
    const b = sh.y - 14;
    sh.caps('Account', sh.M + pad, b, MUTED, portrait ? 7.5 : 6.5);
    heads.forEach((h, i) => sh.caps(h, sh.M + labelW + colW * (i + 1) - pad, b, MUTED, portrait ? 7.5 : 6.5, true));
    sh.line(sh.M, sh.y - 25.5, sh.right, sh.y - 25.5, rgb(0.196, 0.204, 0.235), 1.5);
    sh.y -= 25.5;
  };
  colHead();
  const ensure = (h: number) => { if (sh.need(h)) colHead(); };

  const row = (r: DesignRow, o: { fill?: RGB; dark?: boolean; rule?: boolean } = {}) => {
    const font = fontOf(r), indent = indentOf(r), lines = wrapped(r);
    const h = tallRow(r, rowH, o.dark);
    ensure(h + (r.kind === 'section' ? rowH : 0));
    if (o.fill) sh.rect(sh.M, sh.y, sh.width, h, { fill: o.fill });
    if (o.dark) sh.rect(sh.M, sh.y, sh.width, h, { fill: DARK });
    const color = o.dark ? WHITE : r.kind === 'subtotal' ? MUTED : INK;
    const fsize = o.dark ? (portrait ? 11.25 : 8) : size;
    const first = sh.y - (h - lines.length * (fsize + 3) + 3) / 2 - fsize * 0.78;
    lines.forEach((ln, k) => sh.text(ln, sh.M + pad + indent, first - k * (fsize + 3), fsize, o.dark ? sh.bold : font, color));
    if (r.kind !== 'section') {
      values(r).forEach((v, i) => sh.rtext(v, sh.M + labelW + colW * (i + 1) - pad, first, fsize, o.dark ? sh.bold : r.kind === 'single' ? sh.reg : font, o.dark && i === n ? PEACH : color));
    }
    if (o.rule !== false && !o.fill && !o.dark) sh.line(sh.M, sh.y - h, sh.right, sh.y - h, RULE);
    sh.y -= h;
  };
  const heading = (label: string) => {
    ensure(18 + 2 * rowH);
    sh.y -= portrait ? 14 : 9;
    sh.text(label, sh.M, sh.y - (portrait ? 11.25 : 8.5), portrait ? 11.25 : 8.5, sh.bold, ACCENT_TEXT);
    sh.y -= portrait ? 18 : 13;
  };

  heading('Income');
  for (const r of p.income) row(r);
  if (p.incomeTotal) row(p.incomeTotal, { fill: LEDGER_TOTAL });
  heading('Operating expenses');
  for (const r of p.expenses) row(r);
  if (p.expenseTotal) row(p.expenseTotal, { fill: LEDGER_TOTAL });
  if (p.noi) row(p.noi, { dark: true });
  if (p.net && p.below.length) {
    heading(d.belowLabel ?? 'Below operating income');
    for (const r of p.below) row(r);
    row(p.net, { fill: LEDGER_TOTAL });
  }
}

/** The statement's parts in one file (the period's figures, a column per month…), its pages numbered through. */
export async function designPnlPdf(parts: DesignInput[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const sheets = parts.map(d => {
    const landscape = d.layout === 'months' && d.months.length > 4;
    const [W, H] = landscape ? [792, 612] : [612, 792];
    const head = `${d.property.name}  ·  ${d.title === 'Profit and loss statement' ? 'Profit & Loss' : d.title}  ·  ${periodLabel(d.from, d.to)}`;
    const sh = new Sheet(doc, W, H, reg, bold, serif, head);
    sh.newPage(true);
    if (d.layout === 'summary') summary(sh, d);
    else if (d.layout === 'months') byMonth(sh, d);
    else classic(sh, d);
    return sh;
  });
  let before = 0;
  sheets.forEach((sh, i) => { footers(sh, parts[i], before, doc.getPageCount()); before += sh.pages.length; });
  const [d] = parts;
  doc.setTitle(`${d.property.name} — ${d.title} — ${periodLabel(d.from, d.to)}`);
  doc.setProducer('Sollux');
  return doc.save();
}
