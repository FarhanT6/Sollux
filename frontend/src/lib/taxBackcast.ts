/**
 * Earlier tax years estimated from the first one on file, for the years the county's site no longer shows (San
 * Diego's prior-year search goes back three years). The assessed value can grow only so fast a year — California's
 * Prop 13 cap is 2% statewide, Arizona's 5%, Florida's 3% for a homestead and 10% otherwise, Texas's 10% for a
 * homestead and 20% for most other property under $5M (the same rules as backend lib/propertyOutlook.ts
 * `assessmentCap`) — so each year before is the first year's figure taken back by that rate (the property's own
 * trend instead, held to the cap, where the years on file show one). Back to the first year the owner held it:
 * a sale resets the assessment, and before it the tax was the seller's. Shown as estimates, never saved or counted
 * in costs; the real figure is added from the bill.
 */

export interface TaxYearLike { taxYear: string; annualTaxAmount: unknown; assessedValue?: unknown; taxRate?: unknown; specialAssessments?: { amount: unknown }[] | null }
export interface EstimatedYear { taxYear: string; startYear: number; annualTax: number; assessedValue: number | null }

const n = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const startOf = (y: string) => { const m = y.match(/(19|20)\d{2}/); return m ? Number(m[0]) : null; };

/** How fast the assessed value may grow a year in a state, percent; null where there is no cap. */
export function capPct(state: string | null | undefined, homestead: boolean, assessed: number | null): number | null {
  switch (String(state ?? '').toUpperCase()) {
    case 'CA': return 2;
    case 'AZ': return 5;
    case 'FL': return homestead ? 3 : 10;
    case 'TX': return homestead ? 10 : (assessed ?? 0) <= 5_000_000 ? 20 : null;
    default: return null;
  }
}

/** What a cap means, in a few words, for the line under the estimates. */
export function capRule(state: string | null | undefined, homestead: boolean): string {
  switch (String(state ?? '').toUpperCase()) {
    case 'CA': return "California's Prop 13: the assessed value grows at most 2% a year, statewide";
    case 'AZ': return "Arizona: the limited property value grows at most 5% a year";
    case 'FL': return homestead ? "Florida's Save Our Homes: a homestead's assessed value grows at most 3% a year" : "Florida: a non-homestead property's assessed value grows at most 10% a year";
    case 'TX': return homestead ? "Texas: a homestead's appraised value grows at most 10% a year" : "Texas: most non-homestead property under $5M grows at most 20% a year";
    default: return '';
  }
}

export function earlierTaxYears(input: { state: string | null | undefined; homestead: boolean; acquisitionDate?: string | null; years: TaxYearLike[]; today: string; maxYears?: number }):
  { years: EstimatedYear[]; ratePct: number | null; why: string; firstOwned: number | null } {
  const known = input.years.map(y => ({ y, start: startOf(y.taxYear), tax: n(y.annualTaxAmount) }))
    .filter((x): x is { y: TaxYearLike; start: number; tax: number } => x.start != null && x.tax != null && x.tax > 0)
    .sort((a, b) => a.start - b.start);
  const none = (why: string) => ({ years: [], ratePct: null, why, firstOwned: null });
  if (!known.length) return none('No tax year on file to work back from.');
  const first = known[0];
  const assessed = n(first.y.assessedValue);
  const cap = capPct(input.state, input.homestead, assessed);
  // The property's own trend over the years on file (assessed value, else the tax), held to the cap.
  const steps: number[] = [];
  for (let i = 1; i < known.length; i++) {
    const a = known[i - 1], b = known[i];
    if (b.start !== a.start + 1) continue;
    const av = n(a.y.assessedValue), bv = n(b.y.assessedValue);
    steps.push(av && bv ? (bv / av - 1) * 100 : (b.tax / a.tax - 1) * 100);
  }
  const trend = steps.length ? steps.reduce((t, x) => t + x, 0) / steps.length : null;
  const state = String(input.state ?? '').toUpperCase();
  let rate: number | null;
  if (state === 'CA') rate = 2;
  else if (cap != null) rate = trend != null ? Math.max(0, Math.min(cap, trend)) : cap;
  else rate = trend != null && steps.length >= 2 ? Math.max(0, Math.min(8, trend)) : null;
  if (rate == null) return none('This state has no cap on how fast the assessment grows, and too few years are on file to see this property’s own trend.');

  // The first tax year that starts after the purchase: owned from its start. A July-to-June year where the taxes on
  // file run that way ("2024-25"), else a calendar year.
  const fiscal = /\d{4}\s*[-/]\s*\d{2,4}/.test(first.y.taxYear);
  const bought = input.acquisitionDate ? input.acquisitionDate.slice(0, 10) : null;
  let firstOwned: number | null = null;
  if (bought) {
    const [y, m, d] = bought.split('-').map(Number);
    firstOwned = fiscal ? (m < 7 || (m === 7 && d === 1) ? y : y + 1) : (m === 1 && d === 1 ? y : y + 1);
  }
  const from = firstOwned ?? first.start - (input.maxYears ?? 5);
  const rateOn = n(first.y.taxRate);
  const specials = (first.y.specialAssessments ?? []).reduce((t, s) => t + (n(s.amount) ?? 0), 0);
  const out: EstimatedYear[] = [];
  for (let y = first.start - 1; y >= from && first.start - y <= (input.maxYears ?? 12); y--) {
    const k = first.start - y;
    const back = Math.pow(1 + rate / 100, k);
    const av = assessed != null ? Math.round(assessed / back) : null;
    // With the rate and the charges on file, the tax on the lower value plus the same charges; else the tax taken back.
    const tax = av != null && rateOn != null && rateOn > 0 ? av * rateOn / 100 + specials : first.tax / back;
    out.push({ taxYear: fiscal ? `${y}-${String((y + 1) % 100).padStart(2, '0')}` : String(y), startYear: y, annualTax: Math.round(tax * 100) / 100, assessedValue: av });
  }
  const rounded = Math.round(rate * 100) / 100;
  const why = state === 'CA' ? `${capRule(state, input.homestead)}; worked back from ${first.y.taxYear} at 2% a year`
    : cap != null ? `${capRule(state, input.homestead)}; worked back from ${first.y.taxYear} at ${rounded}% a year${trend != null ? ' (this property’s own trend, held to the cap)' : ''}`
    : `Worked back from ${first.y.taxYear} at ${rounded}% a year, this property’s own trend`;
  return { years: out, ratePct: rounded, why, firstOwned };
}
