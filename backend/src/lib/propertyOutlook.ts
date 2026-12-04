/**
 * A property's taxes and insurance over time, and what they are likely to be next — the exact half of the
 * property report (services/propertyReport.ts), worked out from the owner's own records with no AI.
 *
 * Taxes: every tax year on file, oldest first, with what changed year to year; the state's cap on how
 * fast the assessed value may grow (California's Prop 13: 2% a year; Arizona's limited value: 5%;
 * Florida: 10% for a rental, 3% for a homestead; Texas: 20% for most non-homestead property under $5M,
 * 10% for a homestead); the next years projected on it; what a sale would do where a sale resets the
 * assessment (California, Florida); and a decline-in-value review where the property is worth less than
 * it is assessed at (California's Prop 8).
 *
 * Insurance: what was paid each year (the insurance bills, else the policy's premium), the change year
 * to year, the cost per $1,000 of dwelling cover, the next renewal on the property's own trend, and cover
 * that looks short of the building's value.
 */

const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (a: number, b: number) => (b ? r2(((a - b) / b) * 100) : null);
const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** The year a tax year starts: "2025-2026", "2025-26", "FY 2025" and "2025" all start in 2025. */
export function startYearOf(taxYear: string): number | null {
  const m = /(\d{4})/.exec(taxYear);
  return m ? Number(m[1]) : null;
}

export interface TaxYearIn {
  taxYear: string; assessedValue?: unknown; landValue?: unknown; improvementValue?: unknown; marketValue?: unknown;
  annualTaxAmount: unknown; taxRate?: unknown; specials?: number; baseYear?: string | null; status?: string | null; balanceOwed?: unknown;
}

export interface TaxYearRow {
  taxYear: string; startYear: number; assessedValue: number | null; landValue: number | null; improvementValue: number | null;
  annualTax: number; ratePct: number | null; specials: number; taxChangePct: number | null; assessedChangePct: number | null;
  status: string | null; balanceOwed: number | null;
}

/** How fast the assessed value may grow a year, by state, and the rule as the owner would read it. */
export function assessmentCap(state: string, homestead: boolean, value?: number | null): { pct: number | null; rule: string } {
  switch (state.toUpperCase()) {
    case 'CA': return { pct: 2, rule: 'California (Prop 13): the assessed value grows at most 2% a year until the property is sold or newly built on; then it is reassessed at its value.' };
    case 'AZ': return { pct: 5, rule: 'Arizona: the limited property value, which the tax is figured on, grows at most 5% a year.' };
    case 'FL': return homestead
      ? { pct: 3, rule: 'Florida (Save Our Homes): a homestead’s assessed value grows at most 3% a year (or the inflation rate if lower); a sale resets it to market value.' }
      : { pct: 10, rule: 'Florida: a non-homestead property’s assessed value grows at most 10% a year for non-school taxes; a sale resets it to market value.' };
    case 'TX': return homestead
      ? { pct: 10, rule: 'Texas: a homestead’s appraised value grows at most 10% a year.' }
      : (value ?? 0) <= 5_000_000
        ? { pct: 20, rule: 'Texas: most non-homestead property under $5M grows at most 20% a year in appraised value (the circuit-breaker limit); above that it follows the market.' }
        : { pct: null, rule: 'Texas: non-homestead property over $5M is appraised at market value each year.' };
    default: return { pct: null, rule: 'No cap on file for this state: the projection follows the property’s own recent assessments.' };
  }
}

/** Where a sale resets the assessment to the price (so a buyer pays more than the owner does). */
const SALE_RESETS = new Set(['CA', 'FL']);

export interface TaxOutlook {
  years: TaxYearRow[];
  yearsOnFile: number;
  firstYear: string | null;
  lastYear: string | null;
  /** Years missing between the first and last on file. */
  gaps: number[];
  cap: { pct: number | null; rule: string };
  /** Growth a year the projection uses, percent, and why. */
  growthPct: number;
  growthWhy: string;
  /** The average change in the tax a year over the years on file, percent. */
  avgTaxChangePct: number | null;
  projection: { taxYear: string; assessedValue: number | null; annualTax: number }[];
  /** Reassessed at the estimated value, as a sale would (CA, FL). */
  ifSold: { assessedValue: number; annualTax: number; moreAYear: number } | null;
  /** Worth less than assessed: a decline-in-value review could lower it. */
  appeal: { assessedValue: number; estimatedValue: number; savingAYear: number; how: string } | null;
  /** Owed on years not paid in full. */
  unpaid: { taxYear: string; balance: number }[];
}

export function taxOutlook(input: { state: string; homestead: boolean; estimatedValue: number | null; years: TaxYearIn[]; horizon?: number }): TaxOutlook {
  const horizon = input.horizon ?? 5;
  const rows: TaxYearRow[] = input.years
    .map(y => {
      const startYear = startYearOf(y.taxYear);
      if (startYear == null) return null;
      const assessed = num(y.assessedValue), tax = num(y.annualTaxAmount) ?? 0, specials = y.specials ?? 0;
      const rate = num(y.taxRate) ?? (assessed && assessed > 0 && tax > 0 ? Math.round(((tax - specials) / assessed) * 100 * 10_000) / 10_000 : null);
      return {
        taxYear: y.taxYear, startYear, assessedValue: assessed, landValue: num(y.landValue), improvementValue: num(y.improvementValue),
        annualTax: r2(tax), ratePct: rate, specials: r2(specials), taxChangePct: null, assessedChangePct: null,
        status: y.status ?? null, balanceOwed: num(y.balanceOwed),
      } as TaxYearRow;
    })
    .filter((x): x is TaxYearRow => !!x)
    .sort((a, b) => a.startYear - b.startYear);
  // One row per start year: the later-read spelling of the same year wins.
  const byYear = new Map<number, TaxYearRow>();
  for (const r of rows) byYear.set(r.startYear, r);
  const years = [...byYear.values()].sort((a, b) => a.startYear - b.startYear);
  for (let i = 1; i < years.length; i++) {
    const prev = years[i - 1], cur = years[i];
    if (cur.startYear !== prev.startYear + 1) continue;
    cur.taxChangePct = prev.annualTax > 0 ? pct(cur.annualTax, prev.annualTax) : null;
    cur.assessedChangePct = prev.assessedValue && cur.assessedValue ? pct(cur.assessedValue, prev.assessedValue) : null;
  }
  const gaps: number[] = [];
  if (years.length > 1) for (let y = years[0].startYear + 1; y < years[years.length - 1].startYear; y++) if (!byYear.has(y)) gaps.push(y);

  const last = years[years.length - 1] ?? null;
  const cap = assessmentCap(input.state, input.homestead, last?.assessedValue ?? input.estimatedValue);
  // The property's own trend: the average yearly change in the assessed value over the last few years on file.
  const changes = years.map(y => y.assessedChangePct).filter((x): x is number => x != null).slice(-4);
  const trend = changes.length ? changes.reduce((t, x) => t + x, 0) / changes.length : null;
  let growthPct: number, growthWhy: string;
  if (input.state.toUpperCase() === 'CA') { growthPct = 2; growthWhy = 'Prop 13’s 2% a year (it has been 2% in almost every year since 1978).'; }
  else if (cap.pct != null && trend != null) { growthPct = r2(Math.max(0, Math.min(cap.pct, trend))); growthWhy = `The last ${changes.length} years’ average change (${r2(trend)}%), held to the ${cap.pct}% cap.`; }
  else if (cap.pct != null) { growthPct = Math.min(cap.pct, 5); growthWhy = `No trend on file yet: ${Math.min(cap.pct, 5)}% a year, under the ${cap.pct}% cap.`; }
  else if (trend != null) { growthPct = r2(Math.max(0, Math.min(8, trend))); growthWhy = `The last ${changes.length} years’ average change (${r2(trend)}%), held between 0% and 8%.`; }
  else { growthPct = 3; growthWhy = 'No trend or cap on file: 3% a year.'; }

  const taxChanges = years.map(y => y.taxChangePct).filter((x): x is number => x != null);
  const avgTaxChangePct = taxChanges.length ? r2(taxChanges.reduce((t, x) => t + x, 0) / taxChanges.length) : null;

  const projection: TaxOutlook['projection'] = [];
  if (last) {
    const rate = last.ratePct;
    for (let k = 1; k <= horizon; k++) {
      const y = last.startYear + k;
      const assessed = last.assessedValue != null ? Math.round(last.assessedValue * Math.pow(1 + growthPct / 100, k)) : null;
      const tax = assessed != null && rate != null ? r2((assessed * rate) / 100 + last.specials) : r2(last.annualTax * Math.pow(1 + growthPct / 100, k));
      projection.push({ taxYear: `${y}-${String((y + 1) % 100).padStart(2, '0')}`, assessedValue: assessed, annualTax: tax });
    }
  }

  const est = input.estimatedValue;
  const state = input.state.toUpperCase();
  const ifSold = last && est && last.ratePct != null && SALE_RESETS.has(state) && last.assessedValue && est > last.assessedValue
    ? (() => { const tax = r2((est * last.ratePct!) / 100 + last.specials); return { assessedValue: est, annualTax: tax, moreAYear: r2(tax - last.annualTax) }; })()
    : null;
  const appeal = last && est && last.assessedValue && last.ratePct != null && est < last.assessedValue * 0.95
    ? {
      assessedValue: last.assessedValue, estimatedValue: est, savingAYear: r2(((last.assessedValue - est) * last.ratePct) / 100),
      how: state === 'CA'
        ? 'A decline-in-value (Prop 8) review: ask the county assessor to assess it at its January 1 market value; it is free, filed with the assessor, usually by November 30 for that year’s bill.'
        : 'Appeal the assessment with the county (value adjustment / appraisal review board) with recent sales of similar properties; deadlines are short and set by the county.',
    }
    : null;
  // What the county says is owed, or a year it calls delinquent; a year not yet due is not unpaid.
  const unpaid = years.filter(y => (y.balanceOwed ?? 0) > 0.5 || y.status === 'DELINQUENT')
    .map(y => ({ taxYear: y.taxYear, balance: r2(y.balanceOwed ?? y.annualTax) }));

  return {
    years, yearsOnFile: years.length, firstYear: years[0]?.taxYear ?? null, lastYear: last?.taxYear ?? null, gaps,
    cap, growthPct, growthWhy, avgTaxChangePct, projection, ifSold, appeal, unpaid,
  };
}

export interface PolicyIn {
  carrier: string; policyType?: string | null; annualPremium: number | null; effectiveDate?: Date | null; expirationDate?: Date | null;
  dwellingLimit?: unknown; liabilityLimit?: unknown; deductible?: unknown; isActive?: boolean; linkedAccountId?: string | null;
}
export interface InsuranceBillIn { accountId: string; carrier: string; date: Date; amount: number }

export interface InsuranceOutlook {
  /** What was paid each calendar year, and where the figure came from. */
  years: { year: number; paid: number; source: 'bills' | 'policy'; carriers: string[]; changePct: number | null }[];
  avgChangePct: number | null;
  current: { carrier: string; annualPremium: number | null; renews: string | null; dwellingLimit: number | null; deductible: number | null; perThousand: number | null } | null;
  renewal: { on: string | null; expected: number | null; low: number | null; high: number | null; why: string } | null;
  /** Dwelling cover well under the building's value (estimated value less land). */
  underinsured: { dwellingLimit: number; buildingValue: number; short: number } | null;
}

export function insuranceOutlook(input: { policies: PolicyIn[]; bills: InsuranceBillIn[]; estimatedValue: number | null; landValue: number | null; today?: Date }): InsuranceOutlook {
  const today = input.today ?? new Date();
  const thisYear = today.getUTCFullYear();
  const byYear = new Map<number, { paid: number; source: 'bills' | 'policy'; carriers: Set<string> }>();
  // Bills are what was charged; a policy with no bills behind it counts its premium in the years it ran.
  for (const b of input.bills) {
    const y = b.date.getUTCFullYear();
    const row = byYear.get(y) ?? { paid: 0, source: 'bills' as const, carriers: new Set<string>() };
    row.paid += b.amount; row.carriers.add(b.carrier); byYear.set(y, row);
  }
  const billed = new Set(input.bills.map(b => b.accountId));
  for (const p of input.policies) {
    if (p.annualPremium == null || (p.linkedAccountId && billed.has(p.linkedAccountId))) continue;
    const from = p.effectiveDate?.getUTCFullYear() ?? thisYear, to = Math.min(p.expirationDate?.getUTCFullYear() ?? thisYear, thisYear);
    for (let y = from; y <= Math.max(from, to); y++) {
      if (byYear.get(y)?.source === 'bills') continue;
      const row = byYear.get(y) ?? { paid: 0, source: 'policy' as const, carriers: new Set<string>() };
      row.paid += p.annualPremium; row.carriers.add(p.carrier); byYear.set(y, row);
    }
  }
  const years = [...byYear.entries()].sort((a, b) => a[0] - b[0])
    .map(([year, v]) => ({ year, paid: r2(v.paid), source: v.source, carriers: [...v.carriers], changePct: null as number | null }));
  // A year still under way is not compared: half a year's bills read as a drop.
  for (let i = 1; i < years.length; i++) {
    if (years[i].year !== years[i - 1].year + 1 || years[i].year === thisYear || years[i - 1].paid <= 0) continue;
    years[i].changePct = pct(years[i].paid, years[i - 1].paid);
  }
  const changes = years.map(y => y.changePct).filter((x): x is number => x != null).slice(-3);
  const avgChangePct = changes.length ? r2(changes.reduce((t, x) => t + x, 0) / changes.length) : null;

  const active = input.policies.filter(p => p.isActive !== false).sort((a, b) => (b.annualPremium ?? 0) - (a.annualPremium ?? 0))[0] ?? null;
  const dwelling = active ? num(active.dwellingLimit) : null;
  const lastFull = [...years].reverse().find(y => y.year < thisYear) ?? null;
  const annual = active?.annualPremium ?? lastFull?.paid ?? null;
  const current = active ? {
    carrier: active.carrier, annualPremium: active.annualPremium, renews: active.expirationDate ? active.expirationDate.toISOString().slice(0, 10) : null,
    dwellingLimit: dwelling, deductible: num(active.deductible), perThousand: dwelling && active.annualPremium ? r2(active.annualPremium / (dwelling / 1000)) : null,
  } : null;
  let renewal: InsuranceOutlook['renewal'] = null;
  if (annual != null) {
    const on = active?.expirationDate && active.expirationDate > today ? active.expirationDate.toISOString().slice(0, 10) : null;
    if (avgChangePct != null) {
      const g = Math.max(-10, Math.min(40, avgChangePct));
      renewal = { on, expected: r2(annual * (1 + g / 100)), low: r2(annual * (1 + Math.max(-10, g - 8) / 100)), high: r2(annual * (1 + (g + 8) / 100)), why: `The property’s own premium has changed ${avgChangePct}% a year on average over the last ${changes.length} year${changes.length === 1 ? '' : 's'}.` };
    } else {
      renewal = { on, expected: null, low: null, high: null, why: 'Two full years of premiums are needed for a trend; with one, the next renewal cannot be projected from this property’s own history.' };
    }
  }
  const buildingValue = input.estimatedValue != null && input.landValue != null ? input.estimatedValue - input.landValue : null;
  const underinsured = dwelling && buildingValue && dwelling < buildingValue * 0.8
    ? { dwellingLimit: dwelling, buildingValue: r2(buildingValue), short: r2(buildingValue - dwelling) } : null;
  return { years, avgChangePct, current, renewal, underinsured };
}

/** A policy's yearly premium from what is on file (the term total, else the installment times how often). */
export function annualFromPolicy(p: { premiumAmount: unknown; premiumFrequency: string; termPremium?: unknown; effectiveDate?: Date | null; expirationDate?: Date | null }): number | null {
  const term = num(p.termPremium);
  const months = p.effectiveDate && p.expirationDate ? Math.max(1, Math.round((p.expirationDate.getTime() - p.effectiveDate.getTime()) / (30.44 * 86_400_000))) : 12;
  if (term != null && term > 0) return r2(term * (12 / months));
  const amt = num(p.premiumAmount);
  if (amt == null) return null;
  const per: Record<string, number> = { MONTHLY: 12, QUARTERLY: 4, SEMI_ANNUAL: 2, ANNUAL: 1 };
  return r2(amt * (per[p.premiumFrequency] ?? 1));
}
