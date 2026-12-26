/**
 * Property tax and insurance counted by the months each covers, for a P&L (lib/pnlStatement.ts `covered`): a tax
 * year's tax over its own twelve months (California's July to June; a single-year label, a calendar year) and a
 * policy's premium over its term by the day. A calendar 2026 statement holds half of 2025-26's tax (January to June)
 * and half of 2026-27's (July to December), and the premium of the policy that ran into May beside the one from May.
 * Counting the bills by the month billed instead put 2026-27's first installment alone in the year.
 *
 * A stretch no year or policy on file covers is a gap: estimated from the nearest one (a tax year moved by the
 * state's cap a year), named, and offered to the owner — look it up or add it, set a figure, or leave it out. Before
 * the property was bought nothing is missing. Pure.
 */
import type { PnlLine } from './pnlStatement';

export interface TaxYearIn { id: string; taxYear: string; annual: number; escrowed?: boolean }
export interface PolicyTermIn {
  key: string; label: string;
  /** The term, as dates (YYYY-MM-DD): from its first day up to (not including) its last. */
  from: string; to: string;
  premium: number;
  /** A premium finance agreement's charge for paying in installments: its own kind of charge on the line. */
  financeCharge?: number | null;
  escrowed?: boolean; link?: string | null;
  /** The accounts and policies whose bills and down payments the term stands for (counted once). */
  stands: string[];
  /** What it insures (property, liability, flood…): a gap is days no policy of its kind covers. */
  kind?: string | null;
  kindLabel?: string | null;
}
export interface CoverGap {
  section: 'PROPERTY_TAX' | 'INSURANCE';
  /** The estimate's line: set a figure on it, or leave it out. */
  key: string;
  label: string;
  /** The months or days it is for, in words. */
  period: string;
  /** What the estimate counts in the months shown (null: nothing to estimate from). */
  estimate: number | null;
  estimatedFrom: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ym = (y: number, m: number) => { const d = new Date(Date.UTC(y, m - 1, 1)); return d.toISOString().slice(0, 7); };
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthWords = (m: string) => `${MON[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const dayWords = (d: string) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}, ${d.slice(0, 4)}`;
const DAY = 86_400_000;
const t = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Months in words: "Jan – Jun 2026", "Dec 2026 – Feb 2027". */
export function periodWords(months: string[]): string {
  if (!months.length) return '';
  const a = months[0], b = months[months.length - 1];
  if (a === b) return monthWords(a);
  return a.slice(0, 4) === b.slice(0, 4) ? `${MON[Number(a.slice(5)) - 1]} – ${monthWords(b)}` : `${monthWords(a)} – ${monthWords(b)}`;
}

/** The twelve months a tax year covers: "2025-2026" / "2025-26" July to June, "2026" January to December. */
export function taxYearMonths(label: string): { start: number; fiscal: boolean; months: string[] } | null {
  const two = label.match(/((?:19|20)\d{2})\s*[-–/]\s*((?:19|20)?\d{2})\b/);
  if (two) { const y = Number(two[1]); return { start: y, fiscal: true, months: Array.from({ length: 12 }, (_, i) => ym(y, 7 + i)) }; }
  const one = label.match(/(?:19|20)\d{2}/);
  if (one) { const y = Number(one[0]); return { start: y, fiscal: false, months: Array.from({ length: 12 }, (_, i) => ym(y, 1 + i)) }; }
  return null;
}

/**
 * Each tax year's tax over the months it covers that are shown, and an estimate for the months none covers.
 * `fiscal` names a missing year as July to June (when the years on file do, or by the state); `capPct` is the
 * state's yearly cap on the assessed value (California's 2%), moving the nearest year to the missing one.
 */
export function taxCoverage(years: TaxYearIn[], months: string[], o: { fiscal: boolean; capPct: number | null; since?: string | null; link?: string | null }): { lines: PnlLine[]; gaps: CoverGap[] } {
  const shown = months.filter(m => !o.since || m >= o.since.slice(0, 7));
  const zero = () => Object.fromEntries(months.map(m => [m, 0])) as Record<string, number>;
  const lines: PnlLine[] = [], gaps: CoverGap[] = [];
  const covered = new Set<string>();
  const known = years.map(y => ({ y, c: taxYearMonths(y.taxYear) })).filter((x): x is { y: TaxYearIn; c: NonNullable<ReturnType<typeof taxYearMonths>> } => !!x.c && x.y.annual > 0);
  for (const { y, c } of known.sort((a, b) => a.c.start - b.c.start)) {
    const mine = c.months.filter(m => shown.includes(m));
    if (!mine.length) continue;
    mine.forEach(m => covered.add(m));
    const m = zero();
    for (const mo of mine) m[mo] = r2(y.annual / 12);
    lines.push({ key: `cover:tax:${y.id}`, label: `Tax year ${y.taxYear}`, sub: `${mine.length < 12 ? `${periodWords(mine)} only, ${mine.length} of its 12 months` : periodWords(mine)} · ${money(y.annual)} for the tax year`, link: o.link ?? null, months: m, ...(y.escrowed ? { escrowed: true } : {}) });
  }
  // The months no year on file covers, by the year that would.
  const missing = new Map<number, string[]>();
  for (const m of shown) {
    if (covered.has(m)) continue;
    const [yy, mm] = m.split('-').map(Number);
    const fy = o.fiscal ? (mm >= 7 ? yy : yy - 1) : yy;
    missing.set(fy, [...(missing.get(fy) ?? []), m]);
  }
  for (const [fy, list] of [...missing.entries()].sort((a, b) => a[0] - b[0])) {
    const label = o.fiscal ? `${fy}-${fy + 1}` : String(fy);
    const near = [...known].sort((a, b) => Math.abs(a.c.start - fy) - Math.abs(b.c.start - fy) || b.c.start - a.c.start)[0] ?? null;
    const annual = near ? r2(near.y.annual * (o.capPct ? Math.pow(1 + o.capPct / 100, fy - near.c.start) : 1)) : 0;
    const key = `cover:tax-missing:${label}`;
    const m = zero();
    for (const mo of list) m[mo] = r2(annual / 12);
    const est = r2(list.length * r2(annual / 12));
    lines.push({
      key, label: `Tax year ${label}${near ? ' (estimated)' : ''}`, link: o.link ?? null, months: m, missing: true,
      sub: near ? `not on file — from ${near.y.taxYear}${o.capPct && fy !== near.c.start ? ` at the ${o.capPct}% a year cap` : ''} (${money(annual)} for the year)` : 'not on file',
      ...(near?.y.escrowed ? { escrowed: true } : {}),
    });
    gaps.push({ section: 'PROPERTY_TAX', key, label: `Tax year ${label}`, period: periodWords(list), estimate: near ? est : null, estimatedFrom: near?.y.taxYear ?? null });
  }
  return { lines, gaps };
}

/** Each day of the months shown (as UTC ms), from `since` when the property was bought within them. */
function daysShown(months: string[], since?: string | null): number[] {
  if (!months.length) return [];
  const a = t(`${months[0]}-01`);
  const [ly, lm] = months[months.length - 1].split('-').map(Number);
  const b = Date.UTC(ly, lm, 1);
  const from = since ? Math.max(a, t(since)) : a;
  const out: number[] = [];
  for (let d = from; d < b; d += DAY) out.push(d);
  return out;
}

/**
 * Each policy term's premium over its days in the months shown (and its finance charge, a kind of charge of its own),
 * and an estimate for the days no term covers, from the nearest term's daily premium.
 */
export function insuranceCoverage(terms: PolicyTermIn[], months: string[], o: { since?: string | null; link?: string | null }): { lines: PnlLine[]; gaps: CoverGap[] } {
  const zero = () => Object.fromEntries(months.map(m => [m, 0])) as Record<string, number>;
  const days = daysShown(months, o.since);
  const lines: PnlLine[] = [], gaps: CoverGap[] = [];
  const spans = terms.filter(x => x.premium > 0).map(x => {
    const a = t(x.from);
    const b = x.to && t(x.to) > a ? t(x.to) : Date.UTC(new Date(a).getUTCFullYear() + 1, new Date(a).getUTCMonth(), new Date(a).getUTCDate());
    return { x, a, b, daily: x.premium / Math.round((b - a) / DAY), fin: (x.financeCharge ?? 0) / Math.round((b - a) / DAY) };
  }).sort((p, q) => p.a - q.a);
  for (const s of spans) {
    const prem = zero(), fin = zero();
    let n = 0;
    for (const d of days) {
      if (d < s.a || d >= s.b) continue;
      const m = iso(d).slice(0, 7);
      prem[m] += s.daily; fin[m] += s.fin; n++;
    }
    if (!n) continue;
    for (const m of months) { prem[m] = r2(prem[m]); fin[m] = r2(fin[m]); }
    const total = Object.fromEntries(months.map(m => [m, r2(prem[m] + fin[m])]));
    const sum = (r: Record<string, number>) => r2(Object.values(r).reduce((a, v) => a + v, 0));
    const termDays = Math.round((s.b - s.a) / DAY);
    lines.push({
      key: `cover:policy:${s.x.key}`, label: s.x.label, link: s.x.link ?? o.link ?? null, months: total,
      sub: `${dayWords(iso(s.a))} – ${dayWords(iso(s.b))} · ${money(s.x.premium)} premium${s.x.financeCharge ? ` + ${money(s.x.financeCharge)} finance charge` : ''} · ${n} of ${termDays} days`,
      ...(s.x.financeCharge ? { charges: [
        { key: 'premium', label: 'Premium', months: prem, total: sum(prem), bills: 1 },
        { key: 'finance charge', label: 'Finance charge (paying the premium in installments)', months: fin, total: sum(fin), bills: 1 },
      ] } : {}),
      ...(s.x.escrowed ? { escrowed: true } : {}),
    });
  }
  // Policies that run one after another are one chain (a renewal, or a new insurer); two that run side by side for
  // more than a month are two (a main policy and a wind or liability one beside it), each with its own gaps: a policy
  // that began in June leaves January to May to the one before it, whatever else ran then.
  const chains: (typeof spans)[] = [];
  for (const sp of spans) {
    const fit = chains.find(c => (c[c.length - 1].x.kind ?? '') === (sp.x.kind ?? '') && c[c.length - 1].b - sp.a <= 31 * DAY);
    if (fit) fit.push(sp); else chains.push([sp]);
  }
  for (const chain of chains) {
    const stretches: number[][] = [];
    for (const d of days) {
      if (chain.some(s => d >= s.a && d < s.b)) continue;
      const last = stretches[stretches.length - 1];
      if (last && d - last[last.length - 1] === DAY) last.push(d); else stretches.push([d]);
    }
    const named = chains.length > 1 ? ` (${chain[0].x.label}${chain[0].x.kindLabel && new Set(chains.map(c => c[0].x.kind)).size > 1 ? `, ${chain[0].x.kindLabel.toLowerCase()}` : ''})` : '';
    for (const st of stretches) gapOf(st, chain, named);
  }
  function gapOf(st: number[], pool: typeof spans, named: string) {
    const a = st[0], b = st[st.length - 1];
    const near = [...pool].sort((p, q) => Math.min(Math.abs(p.a - b), Math.abs(p.b - a)) - Math.min(Math.abs(q.a - b), Math.abs(q.b - a)))[0];
    const m = zero();
    for (const d of st) m[iso(d).slice(0, 7)] += near.daily;
    for (const mo of months) m[mo] = r2(m[mo]);
    const est = r2(Object.values(m).reduce((x, v) => x + v, 0));
    const key = `cover:policy-missing:${pool[0].x.key}:${iso(a)}`;
    const period = `${dayWords(iso(a))} – ${dayWords(iso(b))}`;
    const from = `the ${near.x.label} policy from ${dayWords(iso(near.a))}`;
    lines.push({ key, label: `Insurance${named}, ${period} (estimated)`, sub: `no policy on file — from ${from}`, link: o.link ?? null, months: m, missing: true, ...(near.x.escrowed ? { escrowed: true } : {}) });
    gaps.push({ section: 'INSURANCE', key, label: `Insurance${named}, ${period}`, period, estimate: est, estimatedFrom: from });
  }
  return { lines, gaps };
}
