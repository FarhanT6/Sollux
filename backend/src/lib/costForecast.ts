/**
 * What each cost is expected to be in a month, how that was worked out, and how it has run — pure, over the cost
 * ledger's lines (lib/costLedger.ts), for the finance overview and its forecast.
 *
 * A bill is expected at the same month last year moved by how the account's bills lately compare with a year before
 * (a rate increase), so seasons come out right; without a year of bills, at its average bill. Every figure is worked
 * out from the months ended before it (`asOf`), so a past month's figure is what was expected of it then — which is
 * also how its accuracy is judged — and a month far ahead is not averaged with months that have not happened.
 */
import { monthsBetween, shiftMonth, r2, type CostType, type LedgerLine } from './costTypes';

export interface Expected { amount: number; how: string }

/** The recent change is read from at most this many months that have a bill in both years, and at least three. */
const TREND_MONTHS = 6;
const TREND_MIN = 3, TREND_LOW = 0.75, TREND_HIGH = 1.35;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthWords = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
const money = (v: number) => `$${Math.round(v).toLocaleString('en-US')}`;
const gap = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5)) - Number(a.slice(5));
export const earlier = (a: string, b: string) => (a < b ? a : b);

/** How the account's bills lately compare with the same months a year before (1.06 = 6% higher), or null with too few to say. */
export function billTrend(charged: Record<string, number>, asOf: string): number | null {
  let now = 0, then = 0, pairs = 0;
  for (let k = 0; k < 12 && pairs < TREND_MONTHS; k++) {
    const a = charged[shiftMonth(asOf, -k)] ?? 0, b = charged[shiftMonth(asOf, -k - 12)] ?? 0;
    if (a > 0 && b > 0) { now += a; then += b; pairs++; }
  }
  return pairs >= TREND_MIN ? Math.min(TREND_HIGH, Math.max(TREND_LOW, now / then)) : null;
}

/** The months from one bill to the next, the middle one of the last dozen; null with a single bill. */
function cadenceOf(billed: string[]): number | null {
  const last = billed.slice(-13), gaps = last.slice(1).map((m, i) => gap(last[i], m)).sort((a, b) => a - b);
  return gaps.length ? gaps[Math.floor(gaps.length / 2)] : null;
}

const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.05, Math.abs(b) * 0.01);

/**
 * A bill that is the same amount every time (a premium installment, a flat trash bill) and stepped to a new one is
 * expected at the new one, whatever last year's was: its last bills alike, and the two before them alike too, so one
 * odd month (a summer peak, a leak) is not a step. A metered bill needs one more alike before it is taken for flat.
 */
function flatAt(charged: Record<string, number>, billed: string[], type?: CostType): { amount: number; bills: number } | null {
  const v = billed.slice(-14).map(m => charged[m]), last = v[v.length - 1];
  let k = 0;
  while (k < v.length && same(v[v.length - 1 - k], last)) k++;
  if (k < (type === 'UTILITIES' ? 3 : 2)) return null;
  const before = v.slice(0, v.length - k);
  return !before.length || (before.length >= 2 && same(before[before.length - 1], before[before.length - 2])) ? { amount: last, bills: k } : null;
}

/** A bill account's expected charge in `month`, from the bills through `asOf`. */
export function expectedBill(charged: Record<string, number>, month: string, asOf: string, opts: { type?: CostType; closed?: boolean } = {}): Expected {
  if (opts.closed && month > asOf) return { amount: 0, how: 'The account is closed.' };
  const billed = Object.keys(charged).filter(m => m <= asOf && charged[m] > 0).sort();
  if (!billed.length) return { amount: 0, how: 'No bills on file yet to go by.' };
  const from = shiftMonth(asOf, -11);
  const recent = billed.filter(m => m >= from);

  // The same month in the latest year that has happened.
  let base = shiftMonth(month, -12);
  while (base > asOf) base = shiftMonth(base, -12);
  const last = charged[base] ?? 0, cadence = cadenceOf(billed);
  const flat = flatAt(charged, billed, opts.type);
  if (last > 0) {
    if (flat && !same(flat.amount, last)) return { amount: r2(flat.amount), how: `Its last ${flat.bills} bills were each ${money(flat.amount)}, ${flat.amount > last ? 'up' : 'down'} from ${money(last)} in ${monthWords(base)}.` };
    const sides = [charged[shiftMonth(base, -1)] ?? 0, base < asOf ? charged[shiftMonth(base, 1)] ?? 0 : 0];
    // A utility bill far above both its neighbours (a leak, two months in one) is not this month's usual.
    if (opts.type === 'UTILITIES' && sides.every(v => v > 0) && last > 2.5 * Math.max(...sides)) {
      const usual = (sides[0] + sides[1]) / 2;
      return { amount: r2(usual), how: `${monthWords(base)}'s ${money(last)} bill was far above the months around it, so it is counted at theirs.` };
    }
    const t = billTrend(charged, asOf);
    const moved = t != null && Math.abs(t - 1) >= 0.01;
    return { amount: r2(last * (moved ? t! : 1)), how: moved
      ? `${monthWords(base)}'s bill was ${money(last)}, and its bills lately run ${Math.round(Math.abs(t! - 1) * 100)}% ${t! > 1 ? 'above' : 'below'} the year before.`
      : `${monthWords(base)}'s bill was ${money(last)}.` };
  }
  if (!recent.length) return { amount: 0, how: `No bill since ${monthWords(billed[billed.length - 1])}.` };

  const average = recent.reduce((s, m) => s + charged[m], 0) / recent.length;
  // Its only bill: a utility's repeats monthly; a premium, dues or a yearly fee says nothing of the months between.
  if (cadence == null && opts.type !== 'UTILITIES') return { amount: 0, how: `One bill so far (${monthWords(recent[0])}, ${money(average)}); expected again a year after it.` };
  if (cadence != null && cadence >= 2) {
    const often = cadence >= 11 && cadence <= 13 ? 'once a year' : `about every ${cadence} months`;
    if (billed[0] <= base) return { amount: 0, how: `No bill in ${monthWords(base)}: it is billed ${often}.` };
    const due = gap(recent[recent.length - 1], month) % cadence === 0;
    return { amount: due ? r2(average) : 0, how: due ? `Billed ${often}, ${money(average)} on average.` : `Not a billing month: it is billed ${often}.` };
  }
  if (flat) return { amount: r2(flat.amount), how: `Its last ${flat.bills} bills were each ${money(flat.amount)}.` };
  return { amount: r2(average), how: recent.length === 1 ? `Its one bill so far, ${monthWords(recent[0])}'s.` : `The average of its last ${recent.length} bills${billed[0] > base ? ' (under a year on file)' : ''}.` };
}

/** Logged costs (repairs, management) expected a month: their average over the year before, or since records began when that is less. */
export function expectedLogged(charged: Record<string, number>, asOf: string, recordsFrom: string, type?: CostType): Expected {
  const months = monthsBetween(recordsFrom > shiftMonth(asOf, -11) ? earlier(recordsFrom, asOf) : shiftMonth(asOf, -11), asOf);
  const total = months.reduce((s, m) => s + (charged[m] ?? 0), 0);
  if (total <= 0) return { amount: 0, how: 'Nothing logged in the year before.' };
  const logged = months.filter(m => (charged[m] ?? 0) > 0).length;
  // Closing costs, a new roof, a permit: not expected every month because they came once. Repairs are always averaged.
  if ((type === 'DEBT_SERVICE' || type === 'CAPITAL' || type === 'OTHER') && logged < 3) return { amount: 0, how: `${money(total)} logged in the year before, as one-time costs.` };
  const top = months.reduce((a, m) => ((charged[m] ?? 0) > (charged[a] ?? 0) ? m : a), months[0]);
  const big = months.length > 2 && charged[top] > total / 2 ? `; ${money(charged[top])} of it in ${monthWords(top)} alone` : '';
  return { amount: r2(total / months.length), how: `${money(total)} logged over ${months.length === 1 ? 'the last month' : `the last ${months.length} months`}, averaged${big}.` };
}

const BILLED: CostType[] = ['INSURANCE', 'PROPERTY_TAX', 'HOA'];

export interface CostMonth { expected: number; charged: number; paid: number; outlook: number; how: string }
export interface CostRow {
  key: string; propertyId: string; type: CostType; source: LedgerLine['source'];
  label: string; sub: string | null; link: string | null;
  months: Record<string, CostMonth>;
  /** The last twelve ended months that had a bill (every month, for logged costs): the least, the middle one, the most. */
  usual: { low: number; typical: number; high: number; months: number } | null;
  /** What each of the last twelve ended months was charged. */
  history: { month: string; charged: number }[];
}

function usualOf(charged: Record<string, number>, months: string[], everyMonth: boolean) {
  const xs = months.map(m => charged[m] ?? 0).filter(v => everyMonth || v > 0).sort((a, b) => a - b);
  if (!xs.length || xs[xs.length - 1] <= 0) return null;
  const mid = xs.length % 2 ? xs[(xs.length - 1) / 2] : (xs[xs.length / 2 - 1] + xs[xs.length / 2]) / 2;
  return { low: r2(xs[0]), typical: r2(mid), high: r2(xs[xs.length - 1]), months: xs.length };
}

/**
 * The ledger's lines as rows with each month's expectation: one a bill account, loan and policy; a property's tax
 * together, and its logged costs of one kind together (single repairs are not expected one by one).
 */
export function costRows(lines: LedgerLine[], months: string[], today: string, stateOf: (propertyId: string) => string | null | undefined): CostRow[] {
  const thisMonth = today.slice(0, 7), ended = shiftMonth(thisMonth, -1);
  const [y, mo] = thisMonth.split('-').map(Number);
  const leftOfMonth = 1 - Number(today.slice(8, 10)) / new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const lastYear = monthsBetween(shiftMonth(ended, -11), ended);
  const began = new Map<string, string>();
  for (const l of lines) for (const [m, f] of Object.entries(l.months)) if ((f.charged || f.paid) && (!began.has(l.propertyId) || m < began.get(l.propertyId)!)) began.set(l.propertyId, m);

  type Group = { row: Omit<CostRow, 'months' | 'usual' | 'history'>; lines: LedgerLine[]; charged: Record<string, number>; paid: Record<string, number> };
  const groups = new Map<string, Group>();
  for (const l of lines) {
    const key = l.source === 'expense' ? `logged:${l.propertyId}:${l.type}` : l.source === 'tax' ? `tax:${l.propertyId}` : l.key;
    let g = groups.get(key);
    if (!g) {
      const row = l.source === 'expense' ? { key, propertyId: l.propertyId, type: l.type, source: l.source, label: 'Logged by hand', sub: null, link: null }
        : l.source === 'tax' ? { key, propertyId: l.propertyId, type: l.type, source: l.source, label: 'Property tax', sub: null, link: '/taxes' }
        : { key, propertyId: l.propertyId, type: l.type, source: l.source, label: l.label, sub: l.sub, link: l.link };
      g = { row, lines: [], charged: {}, paid: {} };
      groups.set(key, g);
    }
    g.lines.push(l);
    for (const [m, f] of Object.entries(l.months)) { g.charged[m] = r2((g.charged[m] ?? 0) + f.charged); g.paid[m] = r2((g.paid[m] ?? 0) + f.paid); }
  }
  // The last month any policy on the property covers: one that ends is taken to renew unless another follows it.
  const coveredTo = new Map<string, string>();
  for (const l of lines) if (l.source === 'policy') for (const m of Object.keys(l.schedule ?? {})) if (m > (coveredTo.get(l.propertyId) ?? '')) coveredTo.set(l.propertyId, m);

  return [...groups.values()].map(({ row, lines: ls, charged, paid }) => {
    const expect = (m: string): Expected => {
      const asOf = earlier(shiftMonth(m, -1), ended);
      switch (row.source) {
        case 'account': return expectedBill(charged, m, asOf, { type: row.type, closed: ls[0].closed });
        // A premium, dues or a tax bill logged by hand comes when it came last year; repairs are averaged.
        case 'expense': return BILLED.includes(row.type) ? expectedBill(charged, m, asOf, { type: row.type }) : expectedLogged(charged, asOf, began.get(row.propertyId) ?? asOf, row.type);
        case 'loan': { const v = ls[0].schedule?.[m] ?? 0; return { amount: v, how: v ? 'The scheduled payment.' : 'No payment scheduled.' }; }
        case 'policy': {
          const s = ls[0].schedule ?? {}, v = s[m];
          if (v) return { amount: v, how: "The policy's premium, a month's share." };
          const end = Object.keys(s).sort().pop();
          return end && m > end && m > ended && coveredTo.get(row.propertyId) === end
            ? { amount: s[end], how: `The policy ends ${monthWords(end)}; counted as renewed at the same premium.` }
            : { amount: 0, how: 'Not in force.' };
        }
        case 'tax': {
          if (charged[m]) return { amount: charged[m], how: "The installment as billed." };
          const lastBilled = Object.keys(charged).filter(k => charged[k] > 0).sort().pop();
          let base = shiftMonth(m, -12);
          while (lastBilled && base > lastBilled) base = shiftMonth(base, -12);
          if (!lastBilled || m <= lastBilled || !(charged[base] > 0)) return { amount: 0, how: 'No installment due.' };
          // California's cap on the assessed value; elsewhere the last bill stands until the next is out.
          const grow = stateOf(row.propertyId)?.toUpperCase() === 'CA' ? 1.02 : 1;
          return { amount: r2(charged[base] * grow), how: `Not billed yet: ${monthWords(base)}'s installment was ${money(charged[base])}${grow > 1 ? ', plus 2%' : ''}.` };
        }
      }
    };
    // Logged most months (a management fee): this month's is in once it is logged, not on top of the average.
    const regular = lastYear.filter(m => (charged[m] ?? 0) > 0).length >= 9;
    const out: Record<string, CostMonth> = {};
    for (const m of months) {
      const x = expect(m), c = charged[m] ?? 0;
      const outlook = m < thisMonth ? c
        : row.source === 'expense' && !regular && !BILLED.includes(row.type) ? c + x.amount * (m === thisMonth ? leftOfMonth : 1)
        : c || x.amount;
      out[m] = { expected: x.amount, charged: c, paid: paid[m] ?? 0, outlook: r2(outlook), how: x.how };
    }
    return { ...row, months: out, usual: usualOf(charged, lastYear, row.source === 'expense'), history: lastYear.map(m => ({ month: m, charged: charged[m] ?? 0 })) };
  });
}
