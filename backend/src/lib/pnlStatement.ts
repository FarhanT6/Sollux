import { FEE_KEY, periodWords, type CoverGap } from './pnlCoverage';

/**
 * A property's profit and loss statement with the owner's picks (services/pnlStatement.ts gathers the figures):
 * income and expenses by section and line, each line's months, and — on a bill account — the kinds of charge its bills
 * printed (a hauler's contamination charge, a late fee), so one can be left out of the statement while the rest of the
 * bill stays. Utility reimbursements (money tenants pay back) count as income, come off the utility costs, are left
 * out, or are left out with the bills they pay back; debt service and capital spending are left out unless asked for
 * (a P&L of the property's operation).
 *
 * Each section is counted from the records over the months picked, from one month (the rent roll for rent) or from
 * its average month, times the months shown — rent logged for only a few months of the year reads as the year's rent
 * that way. A line's figure can be set by hand (a month or in all), the owner can add lines of their own (landscaping,
 * a one-time repair, laundry income), and a lender's adjustments (vacancy, management, reserves) can be put on.
 *
 * The files are for lenders and buyers: a line is named for what it is (Trash, Electricity, Insurance, the months of a
 * tax year it counts), never for a tenant, the company that bills it or an account's number, and nothing in them says
 * what the owner left out. Pure, so the arithmetic is tested without a database.
 */

export type Basis = 'paid' | 'billed';
export type ReimbursementPick = 'income' | 'offset' | 'exclude' | 'neither';
/**
 * How a section is counted: from the records, from one month, or from its average month — times the months shown; or,
 * for property tax and insurance, by the months each tax year and policy covers (lib/pnlCoverage.ts).
 */
export type CountHow = 'actual' | 'month' | 'average' | 'covered';
export type Per = 'month' | 'total';
export type FileStyle = 'plain' | 'branded' | 'summary';
export type FileDetail = 'lines' | 'summary';
export type FileColumns = 'total' | 'monthly' | 'months' | 'both';

export interface PnlCharge {
  key: string; label: string; months: Record<string, number>; total: number; bills: number;
  /** Every key it goes by (lib/chargeNames.ts): a pick on any of them leaves it out, in another period too. */
  keys?: string[];
  /** Each time it was charged, newest first: the day, the month it counts in, and the words that bill used. */
  times?: { date: string; month: string; label: string; amount: number }[];
  /** A late fee or penalty (the bills' penalties and fees, a tax penalty, a loan's late fee, a card fee): left out with "no fees". */
  fee?: boolean;
}
export interface PnlLine {
  key: string;
  /** What the line is called, in the files too: a unit, an account, a vendor — never a tenant's name. */
  label: string;
  sub?: string | null;
  link?: string | null;
  months: Record<string, number>;
  /** A bill account: the kinds of charge its bills printed in the period. */
  charges?: PnlCharge[];
  /** Counted only when debt service is left out (a bill the loan's escrow paid). */
  escrowed?: boolean;
  /** Rent: what the rent roll asks each month (counting from one month takes it). */
  due?: Record<string, number>;
  /** A bill account's kind (WATER, TRASH, ELECTRIC…): the files' totals by kind. */
  kind?: string | null;
  /** A utility account tenants pay back: left out with the paid-back money when both are. */
  billedBack?: boolean;
  /** The page only: who is on the lease (the files never name tenants). */
  who?: string | null;
  /** The page only, while late penalties are counted: an installment paid late with no penalty on file. */
  lateNote?: string;
  /** Counted by coverage: months no tax year or policy on file covers, estimated (lib/pnlCoverage.ts). */
  missing?: boolean;
}
export interface PnlSection { key: string; label: string; kind: 'income' | 'expense'; lines: PnlLine[] }
export interface PnlRaw {
  months: string[]; sections: PnlSection[]; /** Units on the property (reserves are a unit's). */ units?: number;
  /** Property tax and insurance by the months each tax year and policy covers: the section's lines that way. */
  covered?: Record<string, PnlLine[]>;
  /** What no tax year or policy on file covers, with the estimate made for it. */
  gaps?: CoverGap[];
  /** How a section is counted when the owner has not said (by coverage on the billed basis). */
  defaultCount?: Record<string, CountHow>;
}

export interface LineSet { amount: number; per: Per }
export interface AddedLine { id: string; section: string; label: string; amount: number; per: Per }
export interface Adjustments {
  /** Each: null leaves it off the statement, 0 shows it at $0. Vacancy and credit loss, a share of the rent. */
  vacancyPct: number | null;
  /** Management, a share of the income (what a lender charges a self-managed property); 0 is said as self-managed. */
  managementPct: number | null;
  /** Replacement reserves, a year for each unit. */
  reservesPerUnit: number | null;
}

export interface PnlPicks {
  /** Lines left out, by key. */
  off: string[];
  /** Charge kinds left out of a bill account's line: line key → charge keys. */
  charges: Record<string, string[]>;
  reimbursements: ReimbursementPick;
  /** Every late fee and penalty left out, on every line. */
  noFees: boolean;
  /** Property tax's late penalties, the interest on back taxes and payment fees counted: left off unless asked for (the Taxes page keeps them). */
  taxLate: boolean;
  debtService: boolean;
  capital: boolean;
  /** How each section is counted (section key → how; 'actual' when not given). */
  count: Record<string, CountHow>;
  /** The month counting from one month takes; the last month shown when not given or not shown. */
  countMonth: string | null;
  /** Figures set by hand: line key → a month's figure or the line's in all. */
  set: Record<string, LineSet>;
  /** Lines of the owner's own: landscaping, a one-time repair, laundry income. */
  added: AddedLine[];
  /** Property tax and insurance spread evenly over the months (a T-12's months; the totals stay). */
  spread: boolean;
  adjust: Adjustments;
  /**
   * Utilities the owner says tenants reimburse: line key → the percent of it. The line stays at its cost with what
   * tenants reimburse taken off under it; what the records hold of tenants' money is then not counted as well.
   */
  repaid: Record<string, number>;
  /** The files: plain, on the Sollux letterhead, or the owner summary (both drawn by services/pnlPdfDesign.ts). */
  style: FileStyle;
  /** The files: every line, or totals by kind (rent as one line, utilities by kind, each other section as one). */
  detail: FileDetail;
  /**
   * The files: the whole period with a month of it beside (÷ 12 for a year), those with each line's share of income,
   * a column per month (a T-12), or the first with the column-per-month pages after it.
   */
  columns: FileColumns;
}

export const DEFAULT_ADJUST: Adjustments = { vacancyPct: null, managementPct: null, reservesPerUnit: null };
export const DEFAULT_PICKS: PnlPicks = {
  off: [], charges: {}, reimbursements: 'income', noFees: false, taxLate: false, debtService: false, capital: false,
  count: {}, countMonth: null, set: {}, added: [], spread: false, adjust: { ...DEFAULT_ADJUST }, repaid: {},
  style: 'plain', detail: 'lines', columns: 'total',
};

export const SECTION_LABELS: Record<string, string> = {
  RENT: 'Rent', VACANCY: 'Vacancy and credit loss', REIMBURSEMENTS: 'Utilities paid back by tenants', OTHER_INCOME: 'Other income',
  UTILITIES: 'Utilities', INSURANCE: 'Insurance', PROPERTY_TAX: 'Property tax', HOA: 'HOA', MAINTENANCE: 'Repairs and maintenance',
  MANAGEMENT: 'Property management', OTHER: 'Other expenses', RESERVES: 'Replacement reserves', CAPITAL: 'Capital improvements', DEBT_SERVICE: 'Debt service',
};
export const INCOME_ORDER = ['RENT', 'VACANCY', 'REIMBURSEMENTS', 'OTHER_INCOME'];
export const EXPENSE_ORDER = ['UTILITIES', 'INSURANCE', 'PROPERTY_TAX', 'HOA', 'MAINTENANCE', 'MANAGEMENT', 'OTHER', 'RESERVES', 'CAPITAL', 'DEBT_SERVICE'];
/** Sections a line of the owner's own can go in. */
export const ADDABLE_SECTIONS = ['RENT', 'OTHER_INCOME', 'UTILITIES', 'INSURANCE', 'PROPERTY_TAX', 'HOA', 'MAINTENANCE', 'MANAGEMENT', 'OTHER', 'CAPITAL'];
/** Sections whose counting can be changed (the adjustments are worked out, not counted). */
export const COUNTABLE_SECTIONS = ['RENT', 'REIMBURSEMENTS', 'OTHER_INCOME', 'UTILITIES', 'INSURANCE', 'PROPERTY_TAX', 'HOA', 'MAINTENANCE', 'MANAGEMENT', 'OTHER', 'CAPITAL', 'DEBT_SERVICE'];
const SPREADABLE = new Set(['PROPERTY_TAX', 'INSURANCE']);
/** Sections that can be counted by the months each tax year or policy covers. */
export const COVERABLE_SECTIONS = ['PROPERTY_TAX', 'INSURANCE'];
const isIncome = (key: string) => INCOME_ORDER.includes(key);
/** A bill account's kind, in the files' words. */
export const KIND_LABELS: Record<string, string> = {
  WATER: 'Water', SEWER: 'Sewer', TRASH: 'Trash', ELECTRIC: 'Electricity', GAS: 'Gas', SOLAR: 'Solar', INTERNET: 'Internet', PHONE: 'Phone',
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const sumOf = (m: Record<string, number>) => r2(Object.values(m).reduce((t, v) => t + v, 0));
const fmtPct = (p: number) => `${Number.isInteger(p) ? p : p.toFixed(1)}%`;
const MONTH = /^\d{4}-\d{2}$/;
const money = (v: unknown, max = 100_000_000) => { const n = Number(v); return Number.isFinite(n) && Math.abs(n) <= max ? r2(n) : null; };
/** A figure from 0 up; nothing given is nothing, not 0. */
const fromZero = (v: unknown, max: number) => { const n = v == null || v === '' ? null : money(v, max); return n != null && n >= 0 ? n : null; };

/** A charge's key before its wordings were one kind (lib/chargeNames.ts): picks kept by it are carried over (`carriedPicks`). */
export function chargeKey(label: string): string {
  return label.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/** The owner's picks, as stored, made safe (unknown keys are kept: a line can come back in another period). */
export function cleanPicks(v: unknown): PnlPicks {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<PnlPicks>;
  const charges: Record<string, string[]> = {};
  if (o.charges && typeof o.charges === 'object') {
    for (const [k, list] of Object.entries(o.charges)) if (Array.isArray(list)) charges[k] = list.filter(x => typeof x === 'string').slice(0, 300);
  }
  const count: Record<string, CountHow> = {};
  if (o.count && typeof o.count === 'object') {
    for (const [k, how] of Object.entries(o.count)) {
      if (COUNTABLE_SECTIONS.includes(k) && (how === 'month' || how === 'average' || how === 'actual')) count[k] = how;
      else if (COVERABLE_SECTIONS.includes(k) && how === 'covered') count[k] = how;
    }
  }
  const set: Record<string, LineSet> = {};
  if (o.set && typeof o.set === 'object') {
    for (const [k, s] of Object.entries(o.set).slice(0, 500)) {
      const amount = money((s as any)?.amount);
      if (amount != null && typeof k === 'string' && k.length < 300) set[k] = { amount, per: (s as any)?.per === 'total' ? 'total' : 'month' };
    }
  }
  const added: AddedLine[] = [];
  if (Array.isArray(o.added)) {
    for (const a of o.added.slice(0, 200)) {
      const amount = money((a as any)?.amount);
      const label = typeof (a as any)?.label === 'string' ? (a as any).label.trim().slice(0, 120) : '';
      const id = typeof (a as any)?.id === 'string' && /^[\w-]{1,40}$/.test((a as any).id) ? (a as any).id : null;
      const section = ADDABLE_SECTIONS.includes((a as any)?.section) ? (a as any).section : null;
      if (amount != null && label && id && section && !added.some(x => x.id === id)) added.push({ id, section, label, amount, per: (a as any).per === 'total' ? 'total' : 'month' });
    }
  }
  const adj = (o.adjust && typeof o.adjust === 'object' ? o.adjust : {}) as Partial<Adjustments>;
  const repaid: Record<string, number> = {};
  if (o.repaid && typeof o.repaid === 'object') {
    for (const [k, v] of Object.entries(o.repaid).slice(0, 200)) { const p = fromZero(v, 100); if (p && k.length < 300) repaid[k] = p; }
  }
  return {
    off: Array.isArray(o.off) ? o.off.filter(x => typeof x === 'string').slice(0, 500) : [],
    charges,
    reimbursements: o.reimbursements === 'offset' || o.reimbursements === 'exclude' || o.reimbursements === 'neither' ? o.reimbursements : 'income',
    noFees: o.noFees === true,
    taxLate: o.taxLate === true,
    debtService: o.debtService === true,
    capital: o.capital === true,
    count,
    countMonth: typeof o.countMonth === 'string' && MONTH.test(o.countMonth) ? o.countMonth : null,
    set,
    added,
    spread: o.spread === true,
    adjust: { vacancyPct: fromZero(adj.vacancyPct, 100), managementPct: fromZero(adj.managementPct, 100), reservesPerUnit: fromZero(adj.reservesPerUnit, 1_000_000) },
    repaid,
    style: o.style === 'branded' || o.style === 'summary' ? o.style : 'plain',
    detail: o.detail === 'summary' ? 'summary' : 'lines',
    columns: o.columns === 'monthly' || o.columns === 'months' || o.columns === 'both' ? o.columns : 'total',
  };
}

/**
 * Charges left out by one wording, before the wordings were put together: the kind is left out when the wordings that
 * were hold at least half of its money (every way "Contaminated Materials" was printed), and stays when one odd wording
 * was. The wordings' own keys go, so ticking the kind again puts it back.
 */
export function carriedPicks(raw: PnlRaw, charges: Record<string, string[]>): Record<string, string[]> {
  const out = { ...charges };
  for (const l of [...raw.sections.flatMap(s => s.lines), ...Object.values(raw.covered ?? {}).flat()]) {
    const list = out[l.key];
    if (!list?.length || !l.charges?.length) continue;
    const had = new Set(list), now = new Set(list);
    for (const c of l.charges) {
      if (!c.keys) continue;
      const old = new Map<string, number>();
      for (const t of c.times ?? []) { const k = chargeKey(t.label); old.set(k, (old.get(k) ?? 0) + Math.abs(t.amount)); }
      const left = [...old.entries()].filter(([k]) => had.has(k) && !c.keys!.includes(k));
      if (!left.length) continue;
      left.forEach(([k]) => now.delete(k));
      const all = [...old.values()].reduce((t, v) => t + v, 0);
      if (left.reduce((t, [, v]) => t + v, 0) * 2 >= all) c.keys.forEach(k => now.add(k));
    }
    out[l.key] = [...now];
  }
  return out;
}

/** How a line's figure came to be, for the page: from the records, one month, the average, spread, set by hand, the owner's own, an adjustment. */
export type CountedBy = 'actual' | 'month' | 'average' | 'spread' | 'covered' | 'set' | 'added' | 'adjust';

export interface PickedLine extends PnlLine {
  /** Counted in the statement. */
  included: boolean;
  /** Why it is not, when it is not. */
  leftOutBy?: 'owner' | 'debt-service' | 'capital' | 'reimbursements' | 'escrow';
  /** What it counts. */
  amount: number;
  /** Its months as counted. */
  counted: Record<string, number>;
  /** What its records come to over the months (after the charge kinds left out), whatever it counts. */
  actual: number;
  /** What was taken off it for the charge kinds left out. */
  chargesOff: number;
  charges?: (PnlCharge & { off: boolean })[];
  countedBy: CountedBy;
  /** Counted from one month: the months its bill covers when it is not billed monthly (a month's share of it). */
  cycle?: number;
  /** A line of the owner's own (its id), or a worked-out adjustment. */
  addedId?: string;
  adjust?: keyof Adjustments;
  set?: LineSet;
  /** What tenants reimburse of it, taken off it in the section's total. */
  repaid?: { pct: number; months: Record<string, number>; amount: number };
}
export interface PickedSection { key: string; label: string; kind: 'income' | 'expense'; lines: PickedLine[]; total: number; months: Record<string, number>; included: boolean; how: CountHow }

/**
 * One month's figure of a line billed or paid on a cycle: the months between its bills (the middle gap between the
 * months that have one; a single bill covers every month shown), and the month's share of what those months hold
 * up to and with the month picked. A monthly bill is that month's; one every two months is the two months' halved; a
 * yearly premium paid once is a twelfth — "December × 12" read a bimonthly water bill as nothing, or a once-a-year
 * bill as twelve of them.
 */
export function monthShare(base: Record<string, number>, months: string[], month: string): { value: number; cycle: number } {
  const at = months.indexOf(month);
  const had = months.map((m, i) => (Math.abs(base[m] ?? 0) > 0.004 ? i : -1)).filter(i => i >= 0);
  let cycle = 1;
  if (had.length === 1) cycle = months.length;
  else if (had.length > 1) {
    const gaps = had.slice(1).map((v, i) => v - had[i]).sort((a, b) => a - b);
    cycle = Math.max(1, Math.min(12, gaps[Math.floor((gaps.length - 1) / 2)]));
  }
  const from = Math.max(0, at - cycle + 1);
  const span = months.slice(from, at + 1);
  const value = span.reduce((t, m) => t + (base[m] ?? 0), 0) / cycle;
  return { value: r2(value), cycle };
}

/**
 * The statement as picked: each line counted or left out (and why), what each section and the whole come to, by month
 * and in all. Operating expenses are every expense section but capital and debt service; NOI is income less them; the
 * bottom line takes off capital and debt service when they are asked for.
 */
export function applyPicks(raw: PnlRaw, picksIn: PnlPicks) {
  const cleaned = cleanPicks(picksIn);
  const picks: PnlPicks = { ...cleaned, charges: carriedPicks(raw, cleaned.charges) };
  const months = raw.months;
  const n = months.length;
  const zero = () => Object.fromEntries(months.map(m => [m, 0])) as Record<string, number>;
  const flat = (v: number) => Object.fromEntries(months.map(m => [m, r2(v)])) as Record<string, number>;
  /** A figure in all, spread evenly over the months (the last month takes the cents). */
  const spreadOver = (total: number) => {
    const each = r2(total / Math.max(1, n));
    const out = flat(each);
    if (n) out[months[n - 1]] = r2(total - each * (n - 1));
    return out;
  };
  const countMonth = picks.countMonth && months.includes(picks.countMonth) ? picks.countMonth : months[n - 1];

  // The sections shown: the records', those the owner's lines go in, and the adjustments'.
  const rawBy = new Map(raw.sections.map(s => [s.key, s]));
  const keys = new Set(raw.sections.map(s => s.key));
  for (const a of picks.added) keys.add(a.section);
  if (picks.adjust.vacancyPct != null) keys.add('VACANCY');
  if (picks.adjust.managementPct != null) keys.add('MANAGEMENT');
  if (picks.adjust.reservesPerUnit != null) keys.add('RESERVES');
  const order = [...INCOME_ORDER, ...EXPENSE_ORDER, ...[...keys].filter(k => !INCOME_ORDER.includes(k) && !EXPENSE_ORDER.includes(k))];

  // Utilities marked as reimbursed: what the records hold of tenants' money is not counted beside them.
  const utilityKeys = [...(rawBy.get('UTILITIES')?.lines ?? []).map(l => l.key), ...picks.added.filter(a => a.section === 'UTILITIES').map(a => `added:${a.id}`)];
  const marked = utilityKeys.some(k => picks.repaid[k] && !picks.off.includes(k));
  const repaidOf = (section: string, key: string, counted: Record<string, number>): Pick<PickedLine, 'repaid'> => {
    const p = section === 'UTILITIES' ? picks.repaid[key] : undefined;
    if (!p) return {};
    const back = Object.fromEntries(months.map(m => [m, r2(counted[m] * p / 100)])) as Record<string, number>;
    return { repaid: { pct: p, months: back, amount: sumOf(back) } };
  };

  const sections: PickedSection[] = order.filter(k => keys.has(k)).map(key => {
    const s = rawBy.get(key) ?? { key, label: SECTION_LABELS[key] ?? key, kind: isIncome(key) ? 'income' as const : 'expense' as const, lines: [] };
    const reimbOut = marked || picks.reimbursements === 'exclude' || picks.reimbursements === 'neither' || picks.reimbursements === 'offset';
    const sectionOn = key === 'DEBT_SERVICE' ? picks.debtService : key === 'CAPITAL' ? picks.capital : key === 'REIMBURSEMENTS' ? !reimbOut : true;
    const asked: CountHow = picks.count[key] ?? raw.defaultCount?.[key] ?? 'actual';
    const how: CountHow = asked === 'covered' && !raw.covered?.[key] ? 'actual' : asked;
    const lines: PickedLine[] = (how === 'covered' ? raw.covered![key] : s.lines).map(l => {
      const offCharges = new Set(picks.charges[l.key] ?? []);
      const charges = l.charges?.map(c => ({ ...c, off: (c.keys ?? [c.key]).some(k => offCharges.has(k)) || (picks.noFees && !!c.fee) || (key === 'PROPERTY_TAX' && !picks.taxLate && c.key === FEE_KEY) }));
      const base = zero();
      for (const m of months) base[m] = r2((l.months[m] ?? 0) - (charges ?? []).filter(c => c.off).reduce((t, c) => t + (c.months[m] ?? 0), 0));
      const chargesOff = r2((charges ?? []).filter(c => c.off).reduce((t, c) => t + c.total, 0));
      const actual = sumOf(base);
      let counted = base, countedBy: CountedBy = 'actual', cycle: number | undefined;
      if (how === 'month') {
        if (l.due) counted = flat(l.due[countMonth] ?? 0);
        else { const c = monthShare(base, months, countMonth); counted = flat(c.value); cycle = c.cycle; }
        countedBy = 'month';
      } else if (how === 'average') {
        const had = months.map(m => base[m]).filter(v => Math.abs(v) > 0.004);
        counted = flat(had.length ? had.reduce((t, v) => t + v, 0) / had.length : 0); countedBy = 'average';
      } else if (how === 'covered') {
        if (l.key.startsWith('cover:')) countedBy = 'covered';
      } else if (picks.spread && SPREADABLE.has(key)) {
        counted = spreadOver(actual); countedBy = 'spread';
      }
      const set = picks.set[l.key];
      if (set) { counted = set.per === 'month' ? flat(set.amount) : spreadOver(set.amount); countedBy = 'set'; }
      const escrowOut = !!l.escrowed && picks.debtService;
      const ownerOff = picks.off.includes(l.key);
      const billedBackOut = picks.reimbursements === 'neither' && !!l.billedBack && !picks.repaid[l.key];
      const leftOutBy: PickedLine['leftOutBy'] = ownerOff ? 'owner' : escrowOut ? 'escrow' : billedBackOut ? 'reimbursements'
        : !sectionOn ? (key === 'DEBT_SERVICE' ? 'debt-service' : key === 'CAPITAL' ? 'capital' : 'reimbursements') : undefined;
      return { ...l, charges, counted, amount: sumOf(counted), actual, chargesOff, countedBy, ...(cycle && cycle > 1 && !set ? { cycle } : {}), ...(set ? { set } : {}), ...repaidOf(key, l.key, counted), included: !leftOutBy, ...(leftOutBy ? { leftOutBy } : {}) };
    });
    // The owner's own lines.
    for (const a of picks.added.filter(x => x.section === key)) {
      const counted = a.per === 'month' ? flat(a.amount) : spreadOver(a.amount);
      const lk = `added:${a.id}`;
      const ownerOff = picks.off.includes(lk);
      const leftOutBy: PickedLine['leftOutBy'] = ownerOff ? 'owner' : !sectionOn ? (key === 'CAPITAL' ? 'capital' : key === 'DEBT_SERVICE' ? 'debt-service' : 'reimbursements') : undefined;
      lines.push({ key: lk, label: a.label, months: counted, counted, amount: sumOf(counted), actual: sumOf(counted), chargesOff: 0, countedBy: 'added', addedId: a.id, set: { amount: a.amount, per: a.per }, ...repaidOf(key, lk, counted), included: !leftOutBy, ...(leftOutBy ? { leftOutBy } : {}) });
    }
    return { key, label: s.label, kind: s.kind, lines, months: zero(), total: 0, included: sectionOn, how };
  });

  const byKey = (k: string) => sections.find(s => s.key === k);
  const tally = (sec: PickedSection) => {
    const m = zero();
    for (const l of sec.lines) if (l.included) for (const mo of months) m[mo] = r2(m[mo] + l.counted[mo] - (l.repaid?.months[mo] ?? 0));
    sec.months = m; sec.total = sumOf(m);
  };
  const adjustLine = (sec: PickedSection, adjust: keyof Adjustments, label: string, counted: Record<string, number>) => {
    const lk = `adjust:${adjust}`;
    const ownerOff = picks.off.includes(lk);
    sec.lines.push({ key: lk, label, months: counted, counted, amount: sumOf(counted), actual: sumOf(counted), chargesOff: 0, countedBy: 'adjust', adjust, included: !ownerOff, ...(ownerOff ? { leftOutBy: 'owner' as const } : {}) });
  };

  // Vacancy: a share of the rent, before anything is worked out of the income.
  for (const sec of sections) if (sec.key !== 'VACANCY') tally(sec);
  const vac = byKey('VACANCY');
  const vacancyPct = picks.adjust.vacancyPct;
  if (vac && vacancyPct != null) {
    const rent = byKey('RENT')?.months ?? zero();
    adjustLine(vac, 'vacancyPct', `Vacancy and credit loss (${fmtPct(vacancyPct)} of rent)`, Object.fromEntries(months.map(m => [m, 0 - r2(rent[m] * vacancyPct / 100)])));
    tally(vac);
  }
  const addUp = (keep: (s: PickedSection) => boolean) => {
    const m = zero();
    for (const s of sections) if (keep(s) && s.included) for (const mo of months) m[mo] = r2(m[mo] + s.months[mo]);
    return m;
  };
  // Management: a share of the income after vacancy; self-managed at 0, unless the records hold management costs.
  const mgmt = byKey('MANAGEMENT');
  const managementPct = picks.adjust.managementPct;
  if (mgmt && managementPct != null && (managementPct > 0 || !mgmt.lines.some(l => l.included && Math.abs(l.amount) > 0.004))) {
    const inc = addUp(s => s.kind === 'income');
    adjustLine(mgmt, 'managementPct', managementPct ? `Property management (${fmtPct(managementPct)} of income)` : 'Property management (self-managed)', Object.fromEntries(months.map(m => [m, r2(inc[m] * managementPct / 100)])));
    tally(mgmt);
  }
  // Reserves: a year's for each unit, by month.
  const res = byKey('RESERVES');
  const units = Math.max(1, raw.units ?? 1);
  if (res && picks.adjust.reservesPerUnit != null) {
    adjustLine(res, 'reservesPerUnit', `Replacement reserves ($${picks.adjust.reservesPerUnit.toLocaleString('en-US')} a unit a year${units > 1 ? `, ${units} units` : ''})`, flat(picks.adjust.reservesPerUnit * units / 12));
    tally(res);
  }

  // Paid back by tenants, taken off the utilities instead of counted as income.
  let offset: Record<string, number> | null = null;
  const reimb = byKey('REIMBURSEMENTS');
  if (picks.reimbursements === 'offset' && reimb && !marked) {
    offset = zero();
    for (const l of reimb.lines) {
      if (picks.off.includes(l.key)) continue;
      for (const m of months) offset[m] = r2(offset[m] + l.counted[m]);
    }
    const util = byKey('UTILITIES');
    if (util) { for (const m of months) util.months[m] = r2(util.months[m] - offset[m]); util.total = sumOf(util.months); }
  }

  const income = addUp(s => s.kind === 'income');
  const operating = addUp(s => s.kind === 'expense' && s.key !== 'CAPITAL' && s.key !== 'DEBT_SERVICE');
  const capital = addUp(s => s.key === 'CAPITAL' && picks.capital);
  const debt = addUp(s => s.key === 'DEBT_SERVICE' && picks.debtService);
  const noi = zero(), net = zero();
  for (const m of months) {
    noi[m] = r2(income[m] - operating[m]);
    net[m] = r2(noi[m] - capital[m] - debt[m]);
  }
  // What no tax year or policy on file covers, while it is estimated (not set by hand or left out).
  const gaps = (raw.gaps ?? []).filter(g => sections.find(x => x.key === g.section)?.how === 'covered' && !picks.off.includes(g.key) && !picks.set[g.key]);
  return {
    months, picks, sections, countMonth, units, gaps, coverable: Object.keys(raw.covered ?? {}),
    offset: offset ? { months: offset, total: sumOf(offset) } : null,
    totals: {
      income: sumOf(income), operating: sumOf(operating), noi: sumOf(noi), capital: sumOf(capital), debtService: sumOf(debt), net: sumOf(net),
      months: { income, operating, noi, capital, debtService: debt, net },
    },
  };
}
export type PickedStatement = ReturnType<typeof applyPicks>;

// ── The files: what a lender or buyer reads ──

export interface FileLine { label: string; months: Record<string, number>; amount: number }
export interface FileSection { key: string; label: string; kind: 'income' | 'expense'; lines: FileLine[]; months: Record<string, number>; total: number }

/**
 * A line's name in the files, and whether lines of that name are one: a utility by its kind (two electric accounts are
 * Electricity), a policy or its premium finance company as Insurance, dues as HOA — never the company or an account
 * number. A tax year that only part of falls in the statement names the months it counts, so a 2026 statement does not
 * read as all of 2025-26 and 2026-27.
 */
export function fileLabel(section: string, l: Pick<PickedLine, 'key' | 'label' | 'kind' | 'countedBy' | 'counted' | 'missing'>): { name: string; merge: boolean } {
  const plain = l.label.replace(/\s*\(?••\d{2,4}\)?/g, '').trim();
  if (l.countedBy === 'added' || l.countedBy === 'adjust') return { name: l.label, merge: false };
  if (section === 'UTILITIES' && l.kind) return { name: KIND_LABELS[l.kind] ?? 'Other utilities', merge: true };
  if (section === 'INSURANCE' || section === 'HOA') return { name: SECTION_LABELS[section], merge: true };
  if (section === 'PROPERTY_TAX') {
    if (l.key.startsWith('account:')) return { name: SECTION_LABELS.PROPERTY_TAX, merge: true };
    const months = Object.keys(l.counted).filter(m => Math.abs(l.counted[m]) > 0.004).sort();
    if (l.countedBy === 'covered' && l.key.startsWith('cover:tax') && months.length > 0 && months.length < 12) return { name: `${plain.replace(/ \(estimated\)$/, '')} (${periodWords(months)} only${l.missing ? ', estimated' : ''})`, merge: false };
  }
  return { name: plain, merge: false };
}

/**
 * The statement's sections as the files show them: only what it counts, every line or totals by kind (rent as one
 * line, utilities by kind, each other section's records as one line beside the owner's own lines and the adjustments).
 */
export function fileSections(s: PickedStatement & { basis?: Basis }): FileSection[] {
  const zero = () => Object.fromEntries(s.months.map(m => [m, 0])) as Record<string, number>;
  const out: FileSection[] = [];
  for (const sec of s.sections) {
    // An adjustment at 0 is on the statement because the owner put it there ("self-managed").
    const shown = sec.lines.filter(l => l.included && (l.countedBy === 'adjust' || Math.abs(l.amount) > 0.004 || Object.values(l.counted).some(v => Math.abs(v) > 0.004)));
    const reimbOffset = sec.key === 'REIMBURSEMENTS' && s.picks.reimbursements === 'offset';
    if (!sec.included || reimbOffset) continue;
    // Every line under its file name, or totals by kind; lines of one kind are added up.
    const nameOf = (l: PickedLine): { name: string; merge: boolean } => {
      const f = fileLabel(sec.key, l);
      if (s.picks.detail === 'lines') return f;
      if (l.countedBy === 'added' || l.countedBy === 'adjust') return { name: f.name, merge: true };
      if (sec.key === 'UTILITIES') return { name: l.kind ? f.name : 'Other utilities', merge: true };
      if (sec.key === 'RENT') return { name: s.basis === 'paid' && sec.how === 'actual' ? 'Rent collected' : 'Rent', merge: true };
      return { name: sec.label, merge: true };
    };
    const lines: FileLine[] = [];
    const less = new Map<FileLine, { months: Record<string, number>; amount: number; pct: Set<number> }>();
    const groups = new Map<string, FileLine>();
    for (const l of shown) {
      const { name, merge } = nameOf(l);
      let g = merge ? groups.get(name) : undefined;
      if (!g) { g = { label: name, months: zero(), amount: 0 }; lines.push(g); if (merge) groups.set(name, g); }
      for (const m of s.months) g.months[m] = r2(g.months[m] + (l.counted[m] ?? 0));
      g.amount = r2(g.amount + l.amount);
      if (l.repaid) {
        const back = less.get(g) ?? { months: zero(), amount: 0, pct: new Set<number>() };
        for (const m of s.months) back.months[m] = r2(back.months[m] - l.repaid.months[m]);
        back.amount = r2(back.amount - l.repaid.amount);
        less.set(g, { ...back, pct: back.pct.add(l.repaid.pct) });
      }
    }
    // What tenants reimburse of a utility, right under it; the percent when it is not all of it.
    const withLess = lines.flatMap(g => {
      const back = less.get(g);
      const [p] = back?.pct ?? [];
      return back ? [g, { label: `Less: ${g.label.toLowerCase()} reimbursed by tenants${back.pct.size === 1 && p < 100 ? ` (${fmtPct(p)})` : ''}`, months: back.months, amount: back.amount }] : [g];
    });
    // Months no policy on file covers are estimated: said where the policies are one line.
    const insured = sec.key === 'INSURANCE' ? groups.get(SECTION_LABELS.INSURANCE) : undefined;
    if (insured && shown.some(l => l.missing && l.countedBy === 'covered')) insured.label = 'Insurance (part estimated)';
    const offsetLine = sec.key === 'UTILITIES' && s.offset && Math.abs(s.offset.total) > 0.004
      ? [{ label: 'Less: paid back by tenants', months: Object.fromEntries(s.months.map(m => [m, -(s.offset!.months[m] ?? 0)])), amount: -s.offset.total }] : [];
    if (!lines.length && !offsetLine.length) continue;
    out.push({ key: sec.key, label: sec.label, kind: sec.kind, lines: [...withLess, ...offsetLine], months: sec.months, total: sec.total });
  }
  return out;
}

/** The statement's title: a T-12 when it shows twelve months by month, annualized when its income is counted from a month. */
export function statementTitle(s: PickedStatement): string {
  const income = s.sections.filter(x => x.kind === 'income' && x.included && x.lines.some(l => l.included && l.countedBy !== 'adjust'));
  if (income.length && income.every(x => x.how !== 'actual')) return s.months.length === 12 ? 'Annualized operating statement' : 'Projected operating statement';
  if (s.picks.columns === 'months' && s.months.length === 12) return 'Trailing 12-month operating statement (T-12)';
  return 'Profit and loss statement';
}
