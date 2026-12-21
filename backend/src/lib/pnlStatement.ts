/**
 * A property's profit and loss statement with the owner's picks (services/pnlStatement.ts gathers the figures):
 * income and expenses by section and line, each line's months, and — on a bill account — the kinds of charge its bills
 * printed (a hauler's contamination charge, a late fee), so one can be left out of the statement while the rest of the
 * bill stays. Utility reimbursements (money tenants pay back) count as income, come off the utility costs, or are
 * left out; debt service and capital spending are left out unless asked for (a P&L of the property's operation).
 * Pure, so the arithmetic is tested without a database.
 */

export type Basis = 'paid' | 'billed';
export type ReimbursementPick = 'income' | 'offset' | 'exclude';

export interface PnlCharge {
  key: string; label: string; months: Record<string, number>; total: number; bills: number;
  /** A late fee or penalty (the bills' penalties and fees, a tax penalty, a loan's late fee, a card fee): left out with "no fees". */
  fee?: boolean;
}
export interface PnlLine {
  key: string;
  label: string;
  sub?: string | null;
  link?: string | null;
  months: Record<string, number>;
  /** A bill account: the kinds of charge its bills printed in the period. */
  charges?: PnlCharge[];
  /** Counted only when debt service is left out (a bill the loan's escrow paid). */
  escrowed?: boolean;
}
export interface PnlSection { key: string; label: string; kind: 'income' | 'expense'; lines: PnlLine[] }
export interface PnlRaw { months: string[]; sections: PnlSection[] }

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
}

export const DEFAULT_PICKS: PnlPicks = { off: [], charges: {}, reimbursements: 'income', noFees: false, debtService: false, capital: false };

export const SECTION_LABELS: Record<string, string> = {
  RENT: 'Rent', REIMBURSEMENTS: 'Utilities paid back by tenants', OTHER_INCOME: 'Other income',
  UTILITIES: 'Utilities', INSURANCE: 'Insurance', PROPERTY_TAX: 'Property tax', HOA: 'HOA', MAINTENANCE: 'Repairs and maintenance',
  MANAGEMENT: 'Management', OTHER: 'Other expenses', CAPITAL: 'Capital improvements', DEBT_SERVICE: 'Debt service',
};
export const EXPENSE_ORDER = ['UTILITIES', 'INSURANCE', 'PROPERTY_TAX', 'HOA', 'MAINTENANCE', 'MANAGEMENT', 'OTHER', 'CAPITAL', 'DEBT_SERVICE'];

const r2 = (n: number) => Math.round(n * 100) / 100;
const sumOf = (m: Record<string, number>) => r2(Object.values(m).reduce((t, v) => t + v, 0));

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
  return {
    off: Array.isArray(o.off) ? o.off.filter(x => typeof x === 'string').slice(0, 500) : [],
    charges,
    reimbursements: o.reimbursements === 'offset' || o.reimbursements === 'exclude' ? o.reimbursements : 'income',
    noFees: o.noFees === true,
    debtService: o.debtService === true,
    capital: o.capital === true,
  };
}

export interface PickedLine extends PnlLine {
  /** Counted in the statement. */
  included: boolean;
  /** Why it is not, when it is not. */
  leftOutBy?: 'owner' | 'debt-service' | 'capital' | 'reimbursements' | 'escrow';
  /** What it counts after the charge kinds left out. */
  amount: number;
  /** Its months after the charge kinds left out. */
  counted: Record<string, number>;
  /** What was taken off it for the charge kinds left out. */
  chargesOff: number;
  charges?: (PnlCharge & { off: boolean })[];
}
export interface PickedSection { key: string; label: string; kind: 'income' | 'expense'; lines: PickedLine[]; total: number; months: Record<string, number>; included: boolean }

/**
 * The statement as picked: each line counted or left out (and why), what each section and the whole come to, by month
 * and in all. Operating expenses are every expense section but capital and debt service; NOI is income less them; the
 * bottom line takes off capital and debt service when they are asked for.
 */
export function applyPicks(raw: PnlRaw, picksIn: PnlPicks) {
  const picks = cleanPicks(picksIn);
  const zero = () => Object.fromEntries(raw.months.map(m => [m, 0])) as Record<string, number>;
  const sections: PickedSection[] = raw.sections.map(s => {
    const sectionOn = s.key === 'DEBT_SERVICE' ? picks.debtService : s.key === 'CAPITAL' ? picks.capital : s.key === 'REIMBURSEMENTS' ? picks.reimbursements === 'income' : true;
    const lines: PickedLine[] = s.lines.map(l => {
      const offCharges = new Set(picks.charges[l.key] ?? []);
      const charges = l.charges?.map(c => ({ ...c, off: offCharges.has(c.key) || (picks.noFees && !!c.fee) }));
      const counted = { ...zero() };
      for (const m of raw.months) counted[m] = r2((l.months[m] ?? 0) - (charges ?? []).filter(c => c.off).reduce((t, c) => t + (c.months[m] ?? 0), 0));
      const chargesOff = r2((charges ?? []).filter(c => c.off).reduce((t, c) => t + c.total, 0));
      const escrowOut = !!l.escrowed && picks.debtService;
      const ownerOff = picks.off.includes(l.key);
      const leftOutBy: PickedLine['leftOutBy'] = ownerOff ? 'owner' : escrowOut ? 'escrow'
        : !sectionOn ? (s.key === 'DEBT_SERVICE' ? 'debt-service' : s.key === 'CAPITAL' ? 'capital' : 'reimbursements') : undefined;
      return { ...l, charges, counted, amount: sumOf(counted), chargesOff, included: !leftOutBy, ...(leftOutBy ? { leftOutBy } : {}) };
    });
    const months = zero();
    for (const l of lines) if (l.included) for (const m of raw.months) months[m] = r2(months[m] + l.counted[m]);
    return { key: s.key, label: s.label, kind: s.kind, lines, months, total: sumOf(months), included: sectionOn };
  });

  // Paid back by tenants, taken off the utilities instead of counted as income.
  const reimb = raw.sections.find(s => s.key === 'REIMBURSEMENTS');
  let offset: Record<string, number> | null = null;
  if (picks.reimbursements === 'offset' && reimb) {
    offset = zero();
    for (const l of sections.find(s => s.key === 'REIMBURSEMENTS')!.lines) {
      if (picks.off.includes(l.key)) continue;
      for (const m of raw.months) offset[m] = r2(offset[m] + l.counted[m]);
    }
    const util = sections.find(s => s.key === 'UTILITIES');
    if (util) for (const m of raw.months) { util.months[m] = r2(util.months[m] - offset[m]); }
    if (util) util.total = sumOf(util.months);
  }

  const add = (keys: (s: PickedSection) => boolean) => {
    const months = zero();
    for (const s of sections) if (keys(s)) for (const m of raw.months) months[m] = r2(months[m] + s.months[m]);
    return months;
  };
  const income = add(s => s.kind === 'income');
  const operating = add(s => s.kind === 'expense' && s.key !== 'CAPITAL' && s.key !== 'DEBT_SERVICE');
  const capital = add(s => s.key === 'CAPITAL' && picks.capital);
  const debt = add(s => s.key === 'DEBT_SERVICE' && picks.debtService);
  const noi = zero(), net = zero();
  for (const m of raw.months) {
    noi[m] = r2(income[m] - operating[m]);
    net[m] = r2(noi[m] - capital[m] - debt[m]);
  }
  return {
    months: raw.months, picks, sections,
    offset: offset ? { months: offset, total: sumOf(offset) } : null,
    totals: {
      income: sumOf(income), operating: sumOf(operating), noi: sumOf(noi), capital: sumOf(capital), debtService: sumOf(debt), net: sumOf(net),
      months: { income, operating, noi, capital, debtService: debt, net },
    },
  };
}
export type PickedStatement = ReturnType<typeof applyPicks>;
