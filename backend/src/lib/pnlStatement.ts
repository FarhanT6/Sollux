import type { CoverGap } from './pnlCoverage';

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
 * The files are for lenders and buyers: lines are named without tenants' names, and nothing in them says what the
 * owner left out — only how the figures were counted. Pure, so the arithmetic is tested without a database.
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
export type FileColumns = 'total' | 'monthly' | 'months';

export interface PnlCharge {
  key: string; label: string; months: Record<string, number>; total: number; bills: number;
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
  /** Vacancy and credit loss, a share of the rent. */
  vacancyPct: number | null;
  /** Management, a share of the income (what a lender charges a self-managed property). */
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
  /** The files: plain, on the Sollux letterhead, or the owner summary (both drawn by services/pnlPdfDesign.ts). */
  style: FileStyle;
  /** The files: every line, or totals by kind (rent as one line, utilities by kind, each other section as one). */
  detail: FileDetail;
  /** The files: the total, a month and the total with each line's share of income, or a column per month (a T-12). */
  columns: FileColumns;
}

export const DEFAULT_ADJUST: Adjustments = { vacancyPct: null, managementPct: null, reservesPerUnit: null };
export const DEFAULT_PICKS: PnlPicks = {
  off: [], charges: {}, reimbursements: 'income', noFees: false, debtService: false, capital: false,
  count: {}, countMonth: null, set: {}, added: [], spread: false, adjust: { ...DEFAULT_ADJUST },
  style: 'plain', detail: 'lines', columns: 'total',
};

export const SECTION_LABELS: Record<string, string> = {
  RENT: 'Rent', VACANCY: 'Vacancy and credit loss', REIMBURSEMENTS: 'Utilities paid back by tenants', OTHER_INCOME: 'Other income',
  UTILITIES: 'Utilities', INSURANCE: 'Insurance', PROPERTY_TAX: 'Property tax', HOA: 'HOA', MAINTENANCE: 'Repairs and maintenance',
  MANAGEMENT: 'Management', OTHER: 'Other expenses', RESERVES: 'Replacement reserves', CAPITAL: 'Capital improvements', DEBT_SERVICE: 'Debt service',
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
const MONTH = /^\d{4}-\d{2}$/;
const money = (v: unknown, max = 100_000_000) => { const n = Number(v); return Number.isFinite(n) && Math.abs(n) <= max ? r2(n) : null; };
const pct = (v: unknown) => { const n = money(v, 100); return n != null && n > 0 ? n : null; };

/** A charge's key: its label without case, spaces or the figures some bills print in it ("Contamination Fee (2)"). */
export function chargeKey(label: string): string {
  return label.toLowerCase().replace(/\(.*?\)/g, ' ').replace(/[^a-z]+/g, ' ').trim().replace(/\s+/g, ' ');
}

/** The owner's picks, as stored, made safe (unknown keys are kept: a line can come back in another period). */
export function cleanPicks(v: unknown): PnlPicks {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<PnlPicks>;
  const charges: Record<string, string[]> = {};
  if (o.charges && typeof o.charges === 'object') {
    for (const [k, list] of Object.entries(o.charges)) if (Array.isArray(list)) charges[k] = list.filter(x => typeof x === 'string').slice(0, 100);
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
  const reserves = money(adj.reservesPerUnit, 1_000_000);
  return {
    off: Array.isArray(o.off) ? o.off.filter(x => typeof x === 'string').slice(0, 500) : [],
    charges,
    reimbursements: o.reimbursements === 'offset' || o.reimbursements === 'exclude' || o.reimbursements === 'neither' ? o.reimbursements : 'income',
    noFees: o.noFees === true,
    debtService: o.debtService === true,
    capital: o.capital === true,
    count,
    countMonth: typeof o.countMonth === 'string' && MONTH.test(o.countMonth) ? o.countMonth : null,
    set,
    added,
    spread: o.spread === true,
    adjust: { vacancyPct: pct(adj.vacancyPct), managementPct: pct(adj.managementPct), reservesPerUnit: reserves != null && reserves > 0 ? reserves : null },
    style: o.style === 'branded' || o.style === 'summary' ? o.style : 'plain',
    detail: o.detail === 'summary' ? 'summary' : 'lines',
    columns: o.columns === 'monthly' || o.columns === 'months' ? o.columns : 'total',
  };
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
  const picks = cleanPicks(picksIn);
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
  if (picks.adjust.vacancyPct) keys.add('VACANCY');
  if (picks.adjust.managementPct) keys.add('MANAGEMENT');
  if (picks.adjust.reservesPerUnit) keys.add('RESERVES');
  const order = [...INCOME_ORDER, ...EXPENSE_ORDER, ...[...keys].filter(k => !INCOME_ORDER.includes(k) && !EXPENSE_ORDER.includes(k))];

  const sections: PickedSection[] = order.filter(k => keys.has(k)).map(key => {
    const s = rawBy.get(key) ?? { key, label: SECTION_LABELS[key] ?? key, kind: isIncome(key) ? 'income' as const : 'expense' as const, lines: [] };
    const reimbOut = picks.reimbursements === 'exclude' || picks.reimbursements === 'neither' || picks.reimbursements === 'offset';
    const sectionOn = key === 'DEBT_SERVICE' ? picks.debtService : key === 'CAPITAL' ? picks.capital : key === 'REIMBURSEMENTS' ? !reimbOut : true;
    const asked: CountHow = picks.count[key] ?? raw.defaultCount?.[key] ?? 'actual';
    const how: CountHow = asked === 'covered' && !raw.covered?.[key] ? 'actual' : asked;
    const lines: PickedLine[] = (how === 'covered' ? raw.covered![key] : s.lines).map(l => {
      const offCharges = new Set(picks.charges[l.key] ?? []);
      const charges = l.charges?.map(c => ({ ...c, off: offCharges.has(c.key) || (picks.noFees && !!c.fee) }));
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
      const billedBackOut = picks.reimbursements === 'neither' && !!l.billedBack;
      const leftOutBy: PickedLine['leftOutBy'] = ownerOff ? 'owner' : escrowOut ? 'escrow' : billedBackOut ? 'reimbursements'
        : !sectionOn ? (key === 'DEBT_SERVICE' ? 'debt-service' : key === 'CAPITAL' ? 'capital' : 'reimbursements') : undefined;
      return { ...l, charges, counted, amount: sumOf(counted), actual, chargesOff, countedBy, ...(cycle && cycle > 1 && !set ? { cycle } : {}), ...(set ? { set } : {}), included: !leftOutBy, ...(leftOutBy ? { leftOutBy } : {}) };
    });
    // The owner's own lines.
    for (const a of picks.added.filter(x => x.section === key)) {
      const counted = a.per === 'month' ? flat(a.amount) : spreadOver(a.amount);
      const lk = `added:${a.id}`;
      const ownerOff = picks.off.includes(lk);
      const leftOutBy: PickedLine['leftOutBy'] = ownerOff ? 'owner' : !sectionOn ? (key === 'CAPITAL' ? 'capital' : key === 'DEBT_SERVICE' ? 'debt-service' : 'reimbursements') : undefined;
      lines.push({ key: lk, label: a.label, months: counted, counted, amount: sumOf(counted), actual: sumOf(counted), chargesOff: 0, countedBy: 'added', addedId: a.id, set: { amount: a.amount, per: a.per }, included: !leftOutBy, ...(leftOutBy ? { leftOutBy } : {}) });
    }
    return { key, label: s.label, kind: s.kind, lines, months: zero(), total: 0, included: sectionOn, how };
  });

  const byKey = (k: string) => sections.find(s => s.key === k);
  const tally = (sec: PickedSection) => {
    const m = zero();
    for (const l of sec.lines) if (l.included) for (const mo of months) m[mo] = r2(m[mo] + l.counted[mo]);
    sec.months = m; sec.total = sumOf(m);
  };
  const adjustLine = (sec: PickedSection, adjust: keyof Adjustments, label: string, counted: Record<string, number>) => {
    const lk = `adjust:${adjust}`;
    const ownerOff = picks.off.includes(lk);
    sec.lines.push({ key: lk, label, months: counted, counted, amount: sumOf(counted), actual: sumOf(counted), chargesOff: 0, countedBy: 'adjust', adjust, included: !ownerOff, ...(ownerOff ? { leftOutBy: 'owner' as const } : {}) });
  };
  const fmtPct = (p: number) => `${Number.isInteger(p) ? p : p.toFixed(1)}%`;

  // Vacancy: a share of the rent, before anything is worked out of the income.
  for (const sec of sections) if (sec.key !== 'VACANCY') tally(sec);
  const vac = byKey('VACANCY');
  if (vac && picks.adjust.vacancyPct) {
    const rent = byKey('RENT')?.months ?? zero();
    adjustLine(vac, 'vacancyPct', `Vacancy and credit loss (${fmtPct(picks.adjust.vacancyPct)} of rent)`, Object.fromEntries(months.map(m => [m, -r2(rent[m] * picks.adjust.vacancyPct! / 100)])));
    tally(vac);
  }
  const addUp = (keep: (s: PickedSection) => boolean) => {
    const m = zero();
    for (const s of sections) if (keep(s) && s.included) for (const mo of months) m[mo] = r2(m[mo] + s.months[mo]);
    return m;
  };
  // Management: a share of the income after vacancy.
  const mgmt = byKey('MANAGEMENT');
  if (mgmt && picks.adjust.managementPct) {
    const inc = addUp(s => s.kind === 'income');
    adjustLine(mgmt, 'managementPct', `Management (${fmtPct(picks.adjust.managementPct)} of income)`, Object.fromEntries(months.map(m => [m, r2(inc[m] * picks.adjust.managementPct! / 100)])));
    tally(mgmt);
  }
  // Reserves: a year's for each unit, by month.
  const res = byKey('RESERVES');
  const units = Math.max(1, raw.units ?? 1);
  if (res && picks.adjust.reservesPerUnit) {
    adjustLine(res, 'reservesPerUnit', `Replacement reserves ($${picks.adjust.reservesPerUnit.toLocaleString('en-US')} a unit a year${units > 1 ? `, ${units} units` : ''})`, flat(picks.adjust.reservesPerUnit * units / 12));
    tally(res);
  }

  // Paid back by tenants, taken off the utilities instead of counted as income.
  let offset: Record<string, number> | null = null;
  const reimb = byKey('REIMBURSEMENTS');
  if (picks.reimbursements === 'offset' && reimb) {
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

/** A line's name in the files: its name, an account's last 4 — never a lease's status or a tenant. */
export function fileLabel(l: Pick<PnlLine, 'label' | 'sub'>): string {
  const last4 = /••\d{4}/.exec(l.sub ?? '')?.[0];
  return last4 ? `${l.label} (${last4})` : l.label;
}

/**
 * The statement's sections as the files show them: only what it counts, every line or totals by kind (rent as one
 * line, utilities by kind, each other section's records as one line beside the owner's own lines and the adjustments).
 */
export function fileSections(s: PickedStatement & { basis?: Basis }): FileSection[] {
  const zero = () => Object.fromEntries(s.months.map(m => [m, 0])) as Record<string, number>;
  const out: FileSection[] = [];
  for (const sec of s.sections) {
    const shown = sec.lines.filter(l => l.included && (Math.abs(l.amount) > 0.004 || Object.values(l.counted).some(v => Math.abs(v) > 0.004)));
    const reimbOffset = sec.key === 'REIMBURSEMENTS' && s.picks.reimbursements === 'offset';
    if (!sec.included || reimbOffset) continue;
    let lines: FileLine[];
    if (s.picks.detail === 'lines') {
      lines = shown.map(l => ({ label: fileLabel(l), months: l.counted, amount: l.amount }));
    } else {
      const groups = new Map<string, FileLine>();
      const into = (label: string, l: PickedLine) => {
        const g = groups.get(label) ?? { label, months: zero(), amount: 0 };
        for (const m of s.months) g.months[m] = Math.round((g.months[m] + (l.counted[m] ?? 0)) * 100) / 100;
        g.amount = Math.round((g.amount + l.amount) * 100) / 100;
        groups.set(label, g);
      };
      for (const l of shown) {
        if (l.countedBy === 'added' || l.countedBy === 'adjust') into(l.label, l);
        else if (sec.key === 'RENT') into(s.basis === 'paid' && sec.how === 'actual' ? 'Rent collected' : 'Rent', l);
        else if (sec.key === 'UTILITIES') into(l.kind && KIND_LABELS[l.kind] ? KIND_LABELS[l.kind] : 'Other utilities', l);
        else into(sec.label, l);
      }
      lines = [...groups.values()];
    }
    const offsetLine = sec.key === 'UTILITIES' && s.offset && Math.abs(s.offset.total) > 0.004
      ? [{ label: 'Less: paid back by tenants', months: Object.fromEntries(s.months.map(m => [m, -(s.offset!.months[m] ?? 0)])), amount: -s.offset.total }] : [];
    if (!lines.length && !offsetLine.length) continue;
    out.push({ key: sec.key, label: sec.label, kind: sec.kind, lines: [...lines, ...offsetLine], months: sec.months, total: sec.total });
  }
  return out;
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const longMonth = (m: string) => `${MONTH_NAMES[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;

/** How the figures were counted, for the files' notes — never what the owner left out. */
export function methodNotes(s: PickedStatement): string[] {
  const out: string[] = [];
  const n = s.months.length;
  const shown = s.sections.filter(x => x.included && x.lines.some(l => l.included));
  const byHow = (how: CountHow, rent: boolean) => shown.filter(x => x.how === how && (x.key === 'RENT') === rent).map(x => x.label.toLowerCase());
  const list = (a: string[]) => (a.length > 1 ? `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}` : a[0]);
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const verb = (a: string[]) => (a.length > 1 || /s$/.test(a[0]) ? 'are' : 'is');
  if (byHow('month', true).length) out.push(`Rent is the ${longMonth(s.countMonth)} rent roll × ${n}.`);
  if (byHow('average', true).length) out.push(`Rent is the average month collected × ${n}.`);
  const month = byHow('month', false), avg = byHow('average', false);
  if (month.length) out.push(`${cap(list(month))} ${verb(month)} ${longMonth(s.countMonth)}’s × ${n}.`);
  if (avg.length) out.push(`${cap(list(avg))} ${verb(avg)} the average month × ${n}.`);
  if (s.picks.spread && shown.some(x => SPREADABLE.has(x.key) && x.how === 'actual')) out.push('Property tax and insurance are spread evenly over the months.');
  const cov = shown.filter(x => x.how === 'covered');
  if (cov.length) {
    out.push(`${cap(list(cov.map(x => x.label.toLowerCase())))} ${verb(cov.map(x => x.label.toLowerCase()))} counted by the months each ${cov.length > 1 ? 'tax year and policy covers' : cov[0].key === 'INSURANCE' ? 'policy covers' : 'tax year covers'}.`);
    if (cov.some(x => x.lines.some(l => l.included && l.missing && l.countedBy === 'covered'))) out.push('Months that no tax year or policy on file covers are estimated from the nearest one.');
  }
  if (s.picks.reimbursements === 'offset' && s.offset && Math.abs(s.offset.total) > 0.004) out.push('Utilities are shown net of what tenants pay back.');
  if (!s.picks.debtService && !s.picks.capital) out.push('Net operating income is before debt service and capital improvements.');
  else if (!s.picks.debtService) out.push('Net operating income is before debt service.');
  return out;
}

/** The statement's title: a T-12 when it shows twelve months by month, annualized when its income is counted from a month. */
export function statementTitle(s: PickedStatement): string {
  const income = s.sections.filter(x => x.kind === 'income' && x.included && x.lines.some(l => l.included && l.countedBy !== 'adjust'));
  if (income.length && income.every(x => x.how !== 'actual')) return s.months.length === 12 ? 'Annualized operating statement' : 'Projected operating statement';
  if (s.picks.columns === 'months' && s.months.length === 12) return 'Trailing 12-month operating statement (T-12)';
  return 'Profit and loss statement';
}
