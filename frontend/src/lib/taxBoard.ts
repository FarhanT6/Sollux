/**
 * The Taxes page's list (components/taxes/PropertyTaxes.tsx): one row a property with its newest tax year and the one
 * before — "2026-27" on one parcel and "2026-2027" on another are one year, one column — and what it takes to pay:
 * past due today (penalties and unpaid years in it, an unpaid year counted once, by what redeems it), or what is due
 * next. Pure.
 */
import type { Property, TaxAssessment, TaxDefault } from '../types';
import { taxPayables, type Payable } from './taxPayments';

const r2 = (n: number) => Math.round(n * 100) / 100;

/** A tax year by the first year it names: 2026 for "2026-27", "2026-2027" and "2026". */
export const taxYearKey = (y: string) => Number((y.match(/(?:19|20)\d{2}/) ?? ['0'])[0]);

/** A tax year one way however it was written: "2026–27"; a calendar year stays "2026". */
export function yearShown(y: string): string {
  const two = y.match(/((?:19|20)\d{2})\s*[-–/]\s*(?:(?:19|20)(?=\d{2}\b))?(\d{2})\b/);
  return two ? `${two[1]}–${two[2]}` : y.match(/(?:19|20)\d{2}/)?.[0] ?? y;
}

export type TaxRowState = 'owed' | 'soon' | 'clear' | 'missing';
export interface TaxRow {
  property: Property;
  taxes: TaxAssessment[];
  defaults: TaxDefault[];
  payables: Payable[];
  /** The newest year and the one before, when on file. */
  latest: TaxAssessment | null;
  previous: TaxAssessment | null;
  /** To be current today. */
  owed: { total: number; installments: number; years: number; since: string | null };
  next: { amount: number; due: string; label: string } | null;
  /** Unpaid years on a plan that is being paid. */
  plans: number;
  /** No bill of the newest year. */
  missing: boolean;
  state: TaxRowState;
}

/** What is past due today: each installment due, each unpaid year's redemption, a plan's installment once its day comes. */
export const isOwedNow = (p: Payable, today: string, onPlan: (id: string) => boolean) =>
  p.kind === 'REDEEM' ? !(p.taxDefaultId && onPlan(p.taxDefaultId)) : !!p.due && (p.late || p.due <= today);

/** Of two records of one year (kept apart before they were matched), the one that says more. */
const says = (t: TaxAssessment) => (t.hasDocument ? 4 : 0) + (t.lookedUpAt ? 2 : 0) + (t.installment1Due ? 1 : 0) + (t.assessedValue != null ? 1 : 0);

export interface TaxBoard { rows: TaxRow[]; years: { latest: { key: number; label: string } | null; previous: { key: number; label: string } | null } }

export function taxBoard(properties: Property[], taxes: TaxAssessment[], defaults: TaxDefault[], today: string, fmt: { money: (n: number) => string; date: (d: string) => string }): TaxBoard {
  const keys = [...new Set(taxes.map(t => taxYearKey(t.taxYear)))].filter(k => k > 0).sort((a, b) => b - a);
  const latestKey = keys[0] ?? null;
  const previousKey = latestKey != null ? latestKey - 1 : null;
  /** How most of the year's bills name it (July to June, or a calendar year). */
  const labelOf = (key: number | null) => {
    if (key == null) return null;
    const seen = new Map<string, number>();
    for (const t of taxes) if (taxYearKey(t.taxYear) === key) { const y = yearShown(t.taxYear); seen.set(y, (seen.get(y) ?? 0) + 1); }
    const label = [...seen.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? `${key}–${String(key + 1).slice(2)}`;
    return { key, label };
  };
  const all = taxPayables(taxes, defaults, fmt);
  const planned = new Set(defaults.filter(d => d.status === 'PLAN').map(d => d.id));
  const rows = properties.map((property): TaxRow => {
    const mine = taxes.filter(t => t.propertyId === property.id);
    const pick = (key: number | null) => (key == null ? null : mine.filter(t => taxYearKey(t.taxYear) === key).sort((a, b) => says(b) - says(a))[0] ?? null);
    const latest = pick(latestKey), previous = pick(previousKey);
    const payables = all.filter(p => p.propertyId === property.id);
    const now = payables.filter(p => isOwedNow(p, today, id => planned.has(id)));
    const ahead = payables.filter(p => p.kind !== 'REDEEM' && p.due && !now.includes(p)).sort((a, b) => a.due!.localeCompare(b.due!));
    const owed = {
      total: r2(now.reduce((t, p) => t + p.amount, 0)), installments: now.filter(p => p.kind !== 'REDEEM').length, years: now.filter(p => p.kind === 'REDEEM').length,
      since: now.map(p => p.due).filter((x): x is string => !!x).sort()[0] ?? null,
    };
    const next = ahead[0] ? { amount: r2(ahead.filter(p => p.due === ahead[0].due).reduce((t, p) => t + p.amount, 0)), due: ahead[0].due!, label: ahead[0].label } : null;
    const missing = latestKey != null && !latest;
    return {
      property, taxes: mine, defaults: defaults.filter(d => d.propertyId === property.id), payables, latest, previous, owed, next,
      plans: defaults.filter(d => d.propertyId === property.id && d.status === 'PLAN').length, missing,
      state: now.length ? 'owed' : next ? 'soon' : missing || (!latest && latestKey == null) ? 'missing' : 'clear',
    };
  });
  return { rows, years: { latest: labelOf(latestKey), previous: labelOf(previousKey) } };
}

/** A sold property is listed only while it has something to say: a bill of the newest year or something to pay. */
export const stillListed = (r: TaxRow) => r.property.status !== 'SOLD' || !!r.latest || r.payables.length > 0;

export type TaxSort = 'owed' | 'name' | 'county';
const nameOf = (p: Property) => (p.nickname || p.address).toLowerCase();
const RANK: Record<TaxRowState, number> = { owed: 0, soon: 1, clear: 2, missing: 3 };
export function sortRows(rows: TaxRow[], by: TaxSort): TaxRow[] {
  const byName = (a: TaxRow, b: TaxRow) => nameOf(a.property).localeCompare(nameOf(b.property), undefined, { numeric: true });
  return [...rows].sort((a, b) => {
    if (by === 'county') return `${a.property.state ?? ''}${a.property.county ?? ''}`.localeCompare(`${b.property.state ?? ''}${b.property.county ?? ''}`) || byName(a, b);
    if (by === 'name') return byName(a, b);
    return RANK[a.state] - RANK[b.state] || (a.state === 'owed' ? b.owed.total - a.owed.total : a.state === 'soon' ? a.next!.due.localeCompare(b.next!.due) : 0) || byName(a, b);
  });
}

/** Every word typed is in the property's name, address, city, county or parcel number. */
export function rowMatches(r: TaxRow, q: string): boolean {
  const p = r.property;
  const apns = [p.apn, ...r.taxes.map(t => t.apn)].filter(Boolean).join(' ');
  const hay = `${p.nickname ?? ''} ${p.address} ${p.city ?? ''} ${p.county ?? ''} ${p.state ?? ''} ${apns} ${apns.replace(/\D/g, '')}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}

/** Why a county lookup failed, without the browser's own error text. */
export function plainLookup(note: string | null | undefined): string {
  const t = note ?? '';
  if (/Timeout \d+ms exceeded/i.test(t) && /connectOverCDP/i.test(t)) return 'Chrome on your computer did not answer. Quit the Sollux connector there, start it again, then look up again.';
  if (/Target page, context or browser has been closed|browserContext\.newPage|browser (?:crashed|closed|crashed\/closed)/i.test(t)) return 'Chrome closed while the county’s site was being read. Look it up again.';
  return t;
}
