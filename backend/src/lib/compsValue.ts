/**
 * The property's value worked out from the comparables the research gathered — in code, not taken on the
 * model's word (services/propertyReport.ts). Three checks, each shown beside the research's own figures:
 *  - by price per square foot: the sales' middle half (25th–75th percentile) times the subject's size;
 *  - by price per unit, for a building of two or more units, from sales that say their unit count;
 *  - by income: the last twelve months' NOI at the market cap rates the research found, and the NOI the
 *    units would make at market rents (today's NOI plus the rent gap a year, costs unchanged).
 * With what weakens it: too few sales, sales over a year old, a wide spread.
 */
export interface SaleComp {
  address: string; soldOn: string | null; price: number; sqft: number | null; units: number | null;
  beds?: number | null; baths?: number | null; lotSqft?: number | null; yearBuilt?: number | null; distanceMiles?: number | null;
}
export interface Span { low: number; mid: number; high: number }
export interface CompsCheck {
  used: number;
  perSqft: (Span & { n: number }) | null;
  bySqft: Span | null;
  perUnit: (Span & { n: number }) | null;
  byUnit: Span | null;
  byIncome: Span | null;
  atMarketRents: Span | null;
  notes: string[];
}

const DAY = 86_400_000;
const round = (n: number, to = 1000) => Math.round(n / to) * to;

/** The value at fraction q (0–1) of sorted numbers, interpolated. */
export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
const spanOf = (xs: number[]): Span => {
  const s = [...xs].sort((a, b) => a - b);
  return { low: quantile(s, 0.25), mid: quantile(s, 0.5), high: quantile(s, 0.75) };
};
const times = (s: Span, k: number, to = 1000): Span => ({ low: round(s.low * k, to), mid: round(s.mid * k, to), high: round(s.high * k, to) });

export function valueFromComps(input: {
  sales: SaleComp[]; subjectSqft: number | null; subjectUnits: number | null; today: Date;
  noi: number | null; capRatePct: { low: number; high: number } | null;
  /** Monthly rent all units would bring at market, and what they bring now. */
  marketRentRoll: number | null; currentRentRoll: number | null;
}): CompsCheck {
  const notes: string[] = [];
  const cutoff = input.today.getTime() - 730 * DAY;
  const dated = (c: SaleComp) => (c.soldOn && /^\d{4}-\d{2}-\d{2}/.test(c.soldOn) ? new Date(`${c.soldOn.slice(0, 10)}T12:00:00Z`).getTime() : null);
  const used = input.sales.filter(c => c.price > 1000 && (dated(c) == null || dated(c)! >= cutoff));
  if (input.sales.length > used.length) notes.push(`${input.sales.length - used.length} sale${input.sales.length - used.length === 1 ? '' : 's'} left out: no price, or sold more than two years ago.`);
  const old = used.filter(c => dated(c) != null && dated(c)! < input.today.getTime() - 365 * DAY).length;
  if (old) notes.push(`${old} of the sales used are over a year old: prices may have moved since.`);

  const ppsf = used.filter(c => (c.sqft ?? 0) > 200).map(c => c.price / c.sqft!);
  const perSqft = ppsf.length ? { ...spanOf(ppsf), n: ppsf.length } : null;
  if (perSqft) { perSqft.low = Math.round(perSqft.low); perSqft.mid = Math.round(perSqft.mid); perSqft.high = Math.round(perSqft.high); }
  const bySqft = perSqft && input.subjectSqft ? times(perSqft, input.subjectSqft) : null;
  if (perSqft && perSqft.n < 3) notes.push(`Only ${perSqft.n} sale${perSqft.n === 1 ? '' : 's'} with a size: the price per square foot is thin.`);
  if (perSqft && perSqft.mid > 0 && (perSqft.high - perSqft.low) / perSqft.mid > 0.4) notes.push('The sales’ price per square foot spreads widely: the properties differ more than the size alone shows.');
  if (!input.subjectSqft) notes.push('The building’s size is not known, so the price per square foot cannot be applied to it.');

  const multi = (input.subjectUnits ?? 0) >= 2;
  const ppu = multi ? used.filter(c => (c.units ?? 0) >= 2).map(c => c.price / c.units!) : [];
  const perUnit = ppu.length ? { ...spanOf(ppu), n: ppu.length } : null;
  if (perUnit) { perUnit.low = Math.round(perUnit.low); perUnit.mid = Math.round(perUnit.mid); perUnit.high = Math.round(perUnit.high); }
  const byUnit = perUnit && input.subjectUnits ? times(perUnit, input.subjectUnits) : null;

  // A higher cap rate is a lower value.
  const cap = input.capRatePct && input.capRatePct.low > 0 && input.capRatePct.high > 0 ? input.capRatePct : null;
  const atCap = (noi: number): Span | null => (cap && noi > 0 ? {
    low: round(noi / (Math.max(cap.low, cap.high) / 100)), mid: round(noi / (((cap.low + cap.high) / 2) / 100)), high: round(noi / (Math.min(cap.low, cap.high) / 100)),
  } : null);
  const byIncome = input.noi != null ? atCap(input.noi) : null;
  if (input.noi != null && input.noi <= 0) notes.push('The last twelve months’ NOI is not positive (or the records are incomplete): no value by income.');
  const gap = input.marketRentRoll != null && input.currentRentRoll != null ? (input.marketRentRoll - input.currentRentRoll) * 12 : null;
  const atMarketRents = input.noi != null && gap != null && gap > 0 ? atCap(input.noi + gap) : null;

  return { used: used.length, perSqft, bySqft, perUnit, byUnit, byIncome, atMarketRents, notes };
}
