/**
 * Where the money went: what came in, what the regular costs took (mortgages and loans, the monthly bills, card
 * payments — the same every month or near it), and the one-time costs (a property tax installment, repairs and
 * handyman work, materials, a demolition, money sent to a project abroad, personal one-offs), and what is left.
 * Rent and the regular income should cover the regular costs; the rest — and any extra money that came in, a large
 * check — is what the one-time costs come out of. Pure: services/moneyFlow.ts gathers the records.
 */

import { OUT_CATEGORIES, categoryOf } from './spendCategories';

export type FlowKind = 'regular' | 'oneTime';

export interface FlowIn {
  date: string;
  amount: number;
  what: string;
  /** Rent, Paid-back utilities, or Other income. */
  group: string;
  /** Rent and income that comes every month; extra money is the rest (a large check, a sale). */
  regular: boolean;
  ref: string;
}

export interface FlowOut {
  date: string;
  amount: number;
  what: string;
  group: string;
  kind: FlowKind;
  /** The property, project or person it was for. */
  for: string | null;
  how?: string | null;
  ref: string;
}

export interface GroupTotal { group: string; total: number; count: number }

export interface FlowSummary {
  in: { total: number; regular: number; extra: number; groups: GroupTotal[] };
  regular: { total: number; groups: GroupTotal[] };
  oneTime: { total: number; groups: GroupTotal[] };
  /** Regular income less regular costs: left over from rent (positive) or the shortfall taken from elsewhere. */
  regularLeft: number;
  /** Everything that came in less everything that went out. */
  left: number;
  /** Of a sum of money that came in (the large check the period starts from): what the one-time costs took, the
   *  shortfall of rent against the regular costs it covered, and what is left of it. */
  fromSum: { amount: number; what: string; date: string; oneTime: number; shortfall: number; left: number } | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

function groupTotals<T extends { group: string; amount: number }>(rows: T[], order: string[] = []): GroupTotal[] {
  const by = new Map<string, GroupTotal>();
  for (const r of rows) {
    const g = by.get(r.group) ?? { group: r.group, total: 0, count: 0 };
    g.total = r2(g.total + r.amount); g.count++;
    by.set(r.group, g);
  }
  const rank = (g: string) => { const i = order.indexOf(g); return i < 0 ? order.length : i; };
  return [...by.values()].sort((a, b) => rank(a.group) - rank(b.group) || b.total - a.total);
}

export const REGULAR_ORDER = ['Mortgages & loans', 'Utilities', 'Insurance', 'HOA', 'Phone & internet', 'Credit cards', 'Property management', 'Personal bills', 'Other bills'];
export const ONE_TIME_ORDER = ['Property tax', 'Repairs & handyman', 'Materials & supplies', 'Improvements & demolition', 'Projects', 'Legal, permits & fines', 'Personal', 'Other'];
export const IN_ORDER = ['Rent', 'Paid-back utilities', 'Other income'];

/**
 * What a bill account's payments are: property tax comes once or twice a year (one-time); every other bill is a
 * regular cost, named by its kind.
 */
export function billGroup(category: string): { group: string; kind: FlowKind } {
  switch (category) {
    case 'TAXES': return { group: 'Property tax', kind: 'oneTime' };
    case 'INSURANCE': return { group: 'Insurance', kind: 'regular' };
    case 'HOA': return { group: 'HOA', kind: 'regular' };
    case 'LOAN': return { group: 'Mortgages & loans', kind: 'regular' };
    case 'CREDIT_CARD': return { group: 'Credit cards', kind: 'regular' };
    case 'PHONE': case 'INTERNET': return { group: 'Phone & internet', kind: 'regular' };
    case 'OTHER': return { group: 'Other bills', kind: 'regular' };
    default: return { group: 'Utilities', kind: 'regular' };
  }
}

/** What an expense logged by hand (or from a receipt or a manager's statement) is. */
export function expenseGroup(category: string, personal: boolean): { group: string; kind: FlowKind } {
  switch (category) {
    case 'PROPERTY_TAX': return { group: 'Property tax', kind: 'oneTime' };
    case 'REPAIRS_MAINTENANCE': case 'HANDYMAN': case 'LANDSCAPING': return { group: 'Repairs & handyman', kind: 'oneTime' };
    case 'SUPPLIES': return { group: 'Materials & supplies', kind: 'oneTime' };
    case 'CAPITAL_IMPROVEMENT': return { group: 'Improvements & demolition', kind: 'oneTime' };
    case 'LEGAL': case 'PERMITS': case 'CITATIONS_FINES': return { group: 'Legal, permits & fines', kind: 'oneTime' };
    case 'UTILITIES': return { group: 'Utilities', kind: 'regular' };
    case 'INSURANCE': case 'AUTO_INSURANCE': case 'LIFE_INSURANCE': return { group: personal ? 'Personal bills' : 'Insurance', kind: 'regular' };
    case 'HOA': return { group: 'HOA', kind: 'regular' };
    case 'MORTGAGE_DEBT_SERVICE': case 'AUTO_LOAN': case 'STUDENT_LOAN': return { group: 'Mortgages & loans', kind: 'regular' };
    case 'PROPERTY_MANAGEMENT': return { group: 'Property management', kind: 'regular' };
    case 'CREDIT_CARD': return { group: 'Credit cards', kind: 'regular' };
    case 'PHONE': case 'SUBSCRIPTIONS': return { group: personal ? 'Personal bills' : 'Phone & internet', kind: 'regular' };
    default: return { group: personal ? 'Personal' : 'Other', kind: 'oneTime' };
  }
}

/** Cash or app spending from Cash, checks & apps, by the category it was given. */
export function walletSpendGroup(category: string | null): { group: string; kind: FlowKind } {
  switch (category) {
    case 'HANDYMAN': case 'REPAIRS': case 'LANDSCAPING': return { group: 'Repairs & handyman', kind: 'oneTime' };
    case 'SUPPLIES': return { group: 'Materials & supplies', kind: 'oneTime' };
    case 'UTILITIES': return { group: 'Utilities', kind: 'regular' };
    case 'PERSONAL': return { group: 'Personal', kind: 'oneTime' };
    default: return { group: 'Other', kind: 'oneTime' };
  }
}

export function summarizeFlow(ins: FlowIn[], outs: FlowOut[], sum?: { amount: number; what: string; date: string } | null): FlowSummary {
  const regularOuts = outs.filter(o => o.kind === 'regular');
  const oneTimeOuts = outs.filter(o => o.kind === 'oneTime');
  const inTotal = r2(ins.reduce((t, i) => t + i.amount, 0));
  const regularIn = r2(ins.filter(i => i.regular).reduce((t, i) => t + i.amount, 0));
  const regularTotal = r2(regularOuts.reduce((t, o) => t + o.amount, 0));
  const oneTimeTotal = r2(oneTimeOuts.reduce((t, o) => t + o.amount, 0));
  const regularLeft = r2(regularIn - regularTotal);
  let fromSum: FlowSummary['fromSum'] = null;
  if (sum) {
    const shortfall = regularLeft < 0 ? -regularLeft : 0;
    fromSum = { ...sum, oneTime: oneTimeTotal, shortfall: r2(shortfall), left: r2(sum.amount - oneTimeTotal - shortfall) };
  }
  return {
    in: { total: inTotal, regular: regularIn, extra: r2(inTotal - regularIn), groups: groupTotals(ins, IN_ORDER) },
    regular: { total: regularTotal, groups: groupTotals(regularOuts, REGULAR_ORDER) },
    oneTime: { total: oneTimeTotal, groups: groupTotals(oneTimeOuts, ONE_TIME_ORDER) },
    regularLeft,
    left: r2(inTotal - regularTotal - oneTimeTotal),
    fromSum,
  };
}

/** A wallet spending entry that the loans or bills panel recorded beside the payment it made: not a second cost. */
export function isPaymentEcho(description: string | null | undefined, amount: number, date: string, payments: { amount: number; date: string }[]): boolean {
  if (!/^(Loan payment|Bill) — /.test(description ?? '')) return false;
  const day = Date.parse(date);
  return payments.some(p => Math.abs(p.amount - amount) < 0.01 && Math.abs(Date.parse(p.date) - day) <= 3 * 86_400_000);
}

// ── Paid each month ────────────────────────────────────────────────────────

export interface MonthLine {
  date: string;
  amount: number;
  what: string;
  group: string;
  kind: FlowKind;
  for: string | null;
  how?: string | null;
  /** A record in Sollux, or a bank line with no record (counted so the month is whole). */
  source: 'sollux' | 'bank';
  ref: string;
}

export interface MonthRow {
  group: string;
  total: number;
  byMonth: Record<string, number>;
  /** Of each month's figure, what only the bank shows. */
  bankOnly: Record<string, number>;
  items: { what: string; total: number; byMonth: Record<string, number> }[];
}
export interface MonthCategory { name: string; total: number; byMonth: Record<string, number>; bankOnly: Record<string, number>; subs: MonthRow[] }

/** The months from `last` back, oldest first: YYYY-MM. */
export function monthsBack(last: string, count: number): string[] {
  const [y, m] = last.split('-').map(Number);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    out.push(d.toISOString().slice(0, 7));
  }
  return out;
}

/**
 * What was paid toward each main category each month — loans, bills, insurance, property tax, projects, living costs…
 * (lib/spendCategories.ts, the Bank check's own list) — each with its subcategories and the companies in them, and
 * each month's regular, one-time and whole total.
 */
export function paidByMonth(lines: MonthLine[], months: string[]): {
  categories: MonthCategory[];
  totals: { regular: Record<string, number>; oneTime: Record<string, number>; all: Record<string, number>; bankOnly: Record<string, number> };
} {
  const inRange = new Set(months);
  const zero = () => Object.fromEntries(months.map(m => [m, 0])) as Record<string, number>;
  type Row = MonthRow & { itemMap: Map<string, MonthRow['items'][number]> };
  const cats = new Map<string, Omit<MonthCategory, 'subs'> & { rows: Map<string, Row> }>();
  const totals = { regular: zero(), oneTime: zero(), all: zero(), bankOnly: zero() };
  for (const l of lines) {
    const m = l.date.slice(0, 7);
    if (!inRange.has(m)) continue;
    const name = categoryOf(l.group);
    const cat = cats.get(name) ?? { name, total: 0, byMonth: zero(), bankOnly: zero(), rows: new Map<string, Row>() };
    const row = cat.rows.get(l.group) ?? { group: l.group, total: 0, byMonth: zero(), bankOnly: zero(), items: [], itemMap: new Map() };
    const key = l.what.trim().toLowerCase();
    const item = row.itemMap.get(key) ?? { what: l.what, total: 0, byMonth: zero() };
    for (const x of [cat, row, item]) { x.total = r2(x.total + l.amount); x.byMonth[m] = r2(x.byMonth[m] + l.amount); }
    if (l.source === 'bank') for (const x of [cat.bankOnly, row.bankOnly, totals.bankOnly]) x[m] = r2(x[m] + l.amount);
    row.itemMap.set(key, item);
    cat.rows.set(l.group, row);
    cats.set(name, cat);
    totals[l.kind][m] = r2(totals[l.kind][m] + l.amount);
    totals.all[m] = r2(totals.all[m] + l.amount);
  }
  const rank = (name: string) => { const i = OUT_CATEGORIES.findIndex(c => c.name === name); return i < 0 ? OUT_CATEGORIES.length : i; };
  return {
    categories: [...cats.values()].sort((a, b) => rank(a.name) - rank(b.name)).map(({ rows, ...c }) => ({
      ...c, subs: [...rows.values()].map(({ itemMap, ...r }) => ({ ...r, items: [...itemMap.values()].sort((a, b) => b.total - a.total) })).sort((a, b) => b.total - a.total),
    })),
    totals,
  };
}
