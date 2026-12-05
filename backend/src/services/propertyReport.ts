/**
 * The property report: one property looked at as a whole, to find what would make it earn more — the
 * thousands to hundreds of thousands, not the dozens a cheaper phone plan saves.
 *
 * Two halves, kept apart so the owner can tell fact from research:
 *  - What Sollux knows (no AI, `facts`): the property, its units and leases, the last twelve months'
 *    income, costs, NOI, debt service and cash flow, its loans, value and equity, and its taxes and
 *    insurance over time with what comes next (lib/propertyOutlook.ts).
 *  - What the research found (`research`): the strongest model reads the facts, then searches and reads
 *    the web — the city's zoning map and code for the parcel, what the zone allows (more units, ADUs, a
 *    lot split, commercial or mixed use, short- or mid-term rental rules), permits, market rents and
 *    values nearby, local programs — and returns ranked opportunities, each with what it adds a year
 *    and to the value, what it costs, how long it takes, how sure it is, the steps, and its sources;
 *    and the risks, the tax and insurance reading, and what data would sharpen it.
 *
 * Tenants' names never leave Sollux: the research sees units, rents and terms only. Run on request,
 * one at a time per property, in the background (status in `property_reports`), metered as
 * 'property-report' and stopped at PROPERTY_REPORT_MAX_USD (default $6) of spend, when it is told to
 * write up what it has.
 */
import Anthropic from '@anthropic-ai/sdk';
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { FALLBACK_MODEL, PRIMARY_MODEL, paramsFor, jsonIn } from '../ai/models';
import { checkBudget, recordUsage, withAiContext } from '../ai/meter';
import { getPropertyPnL } from '../lib/pnl';
import { taxOutlook, insuranceOutlook, annualFromPolicy, type TaxOutlook, type InsuranceOutlook } from '../lib/propertyOutlook';
import { valueFromComps, type CompsCheck } from '../lib/compsValue';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

export const REPORT_MODEL = process.env.PROPERTY_REPORT_MODEL?.trim() || FALLBACK_MODEL || PRIMARY_MODEL;
const MAX_USD = Number(process.env.PROPERTY_REPORT_MAX_USD) || 8;

export interface PropertyFacts {
  property: {
    name: string; address: string; city: string; county: string | null; state: string; zip: string; type: string; apn: string | null;
    lotSqft: number | null; acquired: string | null; purchasePrice: number | null; estimatedValue: number | null; landValue: number | null; valuedOn: string | null; notes: string | null;
  };
  units: { label: string; bedrooms: number | null; bathrooms: number | null; sqft: number | null; rent: number | null; lease: string | null; leaseEnds: string | null; arrears: number; vacant: boolean; nextIncrease: string | null }[];
  lastTwelveMonths: { from: string; to: string; rentScheduled: number; rentCollected: number; operatingCosts: number; insurance: number; propertyTax: number; noi: number; debtService: number; cashFlow: number };
  rentRollMonthly: number;
  occupancy: { units: number; leased: number; vacant: number };
  loans: { lender: string; type: string; balance: number | null; ratePct: number | null; payment: number | null; escrow: number | null; matures: string | null }[];
  value: { estimated: number | null; debt: number; equity: number | null; capRatePct: number | null; dscr: number | null; loanToValuePct: number | null };
  improvements: { what: string; cost: number; done: string | null; notOnRecord: boolean; permitted: boolean | null; added: { sqft: number | null; bedrooms: number | null; bathrooms: number | null; units: number | null } }[];
  /** The changes the owner made that the county's record does not show, added up; null when there are none. */
  asImproved: { changes: number; sqft: number; bedrooms: number; bathrooms: number; units: number; cost: number; unpermitted: number } | null;
  taxes: TaxOutlook;
  insurance: InsuranceOutlook;
}

/** Everything Sollux knows about the property, with no AI. */
export async function propertyFacts(userId: string, propertyId: string): Promise<PropertyFacts> {
  const p = await db.property.findFirstOrThrow({
    where: { id: propertyId, userId },
    include: {
      units: { include: { leases: { where: { status: 'ACTIVE' }, select: { rentAmount: true, leaseType: true, endDate: true, arrearsBalance: true, nextIncreaseDate: true, nextIncreaseAmount: true, nextIncreasePercent: true } } } },
      loans: { where: { isActive: true, isPersonal: false }, select: { lender: true, loanType: true, currentBalance: true, interestRate: true, monthlyPayment: true, escrowAmount: true, maturityDate: true } },
      taxAssessments: true,
      insurance: { where: { isPersonal: false } },
      improvements: { orderBy: { completionDate: 'desc' }, take: 40, select: { description: true, cost: true, completionDate: true, startDate: true, notOnRecord: true, permitted: true, addedSqft: true, addedBedrooms: true, addedBathrooms: true, addedUnits: true } },
      utilityAccounts: { where: { category: 'INSURANCE', isPersonal: false }, select: { id: true, providerName: true, statements: { where: { statementDate: { gte: new Date(Date.now() - 6 * 365 * DAY) }, isDownPayment: false }, select: { statementDate: true, amountDue: true } } } },
    },
  });
  const now = new Date();
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const start = new Date(Date.UTC(end.getUTCFullYear() - 1, end.getUTCMonth(), 1));
  const pnl = await getPropertyPnL(propertyId, { start, end }, userId);

  const units = p.units.map(u => {
    const l = u.leases[0];
    const inc = l?.nextIncreaseDate ? `${iso(l.nextIncreaseDate)}${l.nextIncreaseAmount != null ? ` to ${num(l.nextIncreaseAmount)}` : l.nextIncreasePercent != null ? ` +${l.nextIncreasePercent}%` : ''}` : null;
    return {
      label: u.unitLabel, bedrooms: num(u.bedrooms), bathrooms: num(u.bathrooms), sqft: num(u.sqft),
      rent: l ? num(l.rentAmount) : null, lease: l ? String(l.leaseType) : null, leaseEnds: l ? iso(l.endDate) : null,
      arrears: l ? num(l.arrearsBalance) ?? 0 : 0, vacant: !l, nextIncrease: inc,
    };
  });
  const loans = p.loans.map(l => ({ lender: l.lender, type: String(l.loanType), balance: num(l.currentBalance), ratePct: num(l.interestRate), payment: num(l.monthlyPayment), escrow: num(l.escrowAmount), matures: iso(l.maturityDate) }));
  const debt = loans.reduce((t, l) => t + (l.balance ?? 0), 0);
  const est = num(p.estimatedValue);

  const specialsOf = (j: unknown) => (Array.isArray(j) ? j.reduce((t, x) => t + (num((x as { amount?: unknown })?.amount) ?? 0), 0) : 0);
  const taxes = taxOutlook({
    state: p.state, homestead: p.type === 'PRIMARY', estimatedValue: est,
    years: p.taxAssessments.map(t => ({
      taxYear: t.taxYear, assessedValue: t.assessedValue, landValue: t.landValue, improvementValue: t.improvementValue, marketValue: t.marketValue,
      annualTaxAmount: t.annualTaxAmount, taxRate: t.taxRate, specials: specialsOf(t.specialAssessmentsJson), baseYear: t.baseYear, status: t.status, balanceOwed: t.balanceOwed,
    })),
  });
  const insurance = insuranceOutlook({
    policies: p.insurance.map(x => ({
      carrier: x.carrier, policyType: x.policyType, annualPremium: annualFromPolicy(x), effectiveDate: x.effectiveDate, expirationDate: x.expirationDate,
      dwellingLimit: x.dwellingLimit, liabilityLimit: x.liabilityLimit, deductible: x.deductible, isActive: x.isActive, linkedAccountId: x.utilityAccountId,
    })),
    bills: p.utilityAccounts.flatMap(a => a.statements.filter(s => num(s.amountDue) != null).map(s => ({ accountId: a.id, carrier: a.providerName, date: s.statementDate, amount: num(s.amountDue)! }))),
    estimatedValue: est, landValue: num(p.landValue),
  });

  const annualDebt = loans.reduce((t, l) => t + (l.payment ?? 0) * 12, 0);
  const improvements = p.improvements.map(i => ({
    what: i.description, cost: num(i.cost) ?? 0, done: iso(i.completionDate ?? i.startDate), notOnRecord: i.notOnRecord, permitted: i.permitted,
    added: { sqft: i.addedSqft, bedrooms: i.addedBedrooms, bathrooms: i.addedBathrooms, units: i.addedUnits },
  }));
  const off = improvements.filter(i => i.notOnRecord);
  const sum = (k: 'sqft' | 'bedrooms' | 'bathrooms' | 'units') => off.reduce((t, i) => t + (i.added[k] ?? 0), 0);
  const asImproved = off.length ? {
    changes: off.length, sqft: sum('sqft'), bedrooms: sum('bedrooms'), bathrooms: sum('bathrooms'), units: sum('units'),
    cost: r2(off.reduce((t, i) => t + i.cost, 0)), unpermitted: off.filter(i => i.permitted === false).length,
  } : null;
  return {
    property: {
      name: p.nickname || p.address, address: p.address, city: p.city, county: p.county, state: p.state, zip: p.zip, type: String(p.type), apn: p.apn,
      lotSqft: p.lotSqft, acquired: iso(p.acquisitionDate), purchasePrice: num(p.acquisitionPrice), estimatedValue: est, landValue: num(p.landValue),
      valuedOn: iso(p.valuationDate), notes: p.notes,
    },
    units,
    lastTwelveMonths: {
      from: iso(start)!, to: iso(new Date(end.getTime() - DAY))!, rentScheduled: r2(pnl.rentalIncome), rentCollected: r2(pnl.rentCollected),
      operatingCosts: r2(pnl.operatingExpenses), insurance: r2(pnl.insuranceExpense), propertyTax: r2(pnl.propertyTaxExpense),
      noi: r2(pnl.noi), debtService: r2(pnl.debtService), cashFlow: r2(pnl.cashFlow),
    },
    rentRollMonthly: r2(pnl.rentRollMonthly),
    occupancy: { units: units.length, leased: units.filter(u => !u.vacant).length, vacant: units.filter(u => u.vacant).length },
    loans,
    value: {
      estimated: est, debt: r2(debt), equity: est != null ? r2(est - debt) : null,
      capRatePct: est ? r2((pnl.noi / est) * 100) : null,
      dscr: annualDebt > 0 ? r2(pnl.noi / annualDebt) : null,
      loanToValuePct: est && debt ? r2((debt / est) * 100) : null,
    },
    improvements, asImproved,
    taxes, insurance,
  };
}

export interface Range { low: number; high: number }
export interface Opportunity {
  title: string; category: string; annualGain: Range | null; valueGain: Range | null; cost: Range | null;
  timeline: string; confidence: 'high' | 'medium' | 'low'; why: string; steps: string[]; risks: string; sources: string[];
}
export interface SaleCompOut { address: string; soldOn: string | null; price: number; beds: number | null; baths: number | null; sqft: number | null; lotSqft: number | null; units: number | null; yearBuilt: number | null; distanceMiles: number | null; similarity: string; source: string | null }
export interface RentCompOut { address: string | null; unitType: string; rent: number; beds: number | null; sqft: number | null; listedOn: string | null; source: string | null }
export interface Valuation { bySales: Range | null; bySalesMethod: string; byIncome: Range | null; marketCapRatePct: Range | null; marketRentRoll: number | null; conclusion: Range | null; reasoning: string }
export interface Research {
  summary: string;
  /** The property itself, as the assessor or a listing describes it. */
  subject: { beds: number | null; baths: number | null; buildingSqft: number | null; lotSqft: number | null; yearBuilt: number | null; units: number | null; lastSale: { date: string | null; price: number } | null; sources: string[] };
  comps: { sales: SaleCompOut[]; rentals: RentCompOut[] };
  valuation: Valuation;
  /** With the owner's changes the county's record does not show (facts.asImproved): the property as it is now,
   *  and its value so; null when there are none. `valuation` is then the property as the record describes it. */
  subjectAsImproved: { beds: number | null; baths: number | null; buildingSqft: number | null; units: number | null } | null;
  valuationImproved: Valuation | null;
  site: { zoning: string | null; zoningMeans: string | null; landUse: string | null; buildingSqft: number | null; yearBuilt: number | null; notes: string | null; sources: string[] };
  market: { rents: { unit: string; current: number | null; market: Range | null; source: string | null }[]; value: Range | null; valueSource: string | null; notes: string | null };
  opportunities: Opportunity[];
  risks: { title: string; detail: string; costIfIgnored: number | null; sources: string[] }[];
  taxes: { reading: string; actions: string[] };
  insurance: { reading: string; actions: string[] };
  dataGaps: string[];
}

const SYSTEM = `You are a senior real estate investment analyst and land-use consultant working for the owner of one property. Your job: find what would make THIS property earn materially more — thousands to hundreds of thousands of dollars a year or in value — and say exactly how, with numbers and sources. Small savings (a cheaper phone plan, a waived late fee) are out of scope; Sollux finds those elsewhere.

You are given what Sollux knows from the owner's records (exact). Use web_search and web_fetch to research the rest — be concrete and local:
1. The parcel and its zoning: find the city or county zoning map / GIS and the zoning code for this address or APN. What zone is it, what does it allow (uses, density, height, setbacks, lot coverage, parking), and what is the building on it (building size, year built, units) from the assessor or a listing.
2. More from the same land: added units (ADUs and junior ADUs — in California state law allows them on most residential lots), a lot split (California SB 9 for single-family zones), density bonus, conversion of underused space (garage, storage, a second story), a change or mix of use (commercial, mixed use, live-work), and anything the specific city encourages (pre-approved ADU plans, fee waivers, overlay zones).
3. Rents and use: market rents for these unit types nearby versus what the units rent for now; legal rent increase limits (local rent control, California AB 1482 caps for covered units, exemptions); short-term or mid-term (furnished, 30+ day) rental rules for this city; parking, storage, laundry, utility bill-back (RUBS) income.
4. Value from comparables: first the subject itself — beds, baths, building and lot size, year built, units, last sale date and price — from the county assessor or a listing. Then 4 to 8 recent sales of similar properties (same use and kind, similar size; within about a mile and the last 12 months, widening to 24 months or a few miles only when needed — say so in similarity) from sale records and listing sites (the county recorder, Redfin, Zillow, Realtor.com; LoopNet or Crexi for commercial and mixed use), each with its address, sale date, price, size, units and source; and 3 to 6 current rentals for each unit type. Value it two ways: by comparable sales (price per square foot and, for 2+ units, per unit, adjusted for size, age, condition and use) and by income (market rents for every unit less realistic expenses, at the cap rates such properties trade at here), then conclude a range. Sollux recomputes the sales and income figures from your comps, so report each sale's real numbers.
4b. Changes not on the record: when "asImproved" is given, the owner has made changes the county's record does not show (the improvements marked notOnRecord, with what each added — square feet, bedrooms, bathrooms, units — and whether it was permitted). Then value the property twice from the same comparables: "valuation" as the record describes it (the assessor's beds, baths, size and units, without those changes; rents for the recorded units only), and "valuationImproved" as it is now with them ("subjectAsImproved" gives its beds, baths, size and units after them). In valuationImproved.reasoning say what the changes add and, for work done without a permit, how that weighs on the value, lending, insurance and a sale, and what legalizing it would take, cost and add. When asImproved is null, both are null.
5. Exit and financing: refinancing or cash-out given the loans and rates and the value, a 1031 exchange, selling versus holding.
6. Taxes and insurance: read the tax history and outlook given (assessment caps, what a sale or new construction would trigger, appeal windows, special assessments ending) and the insurance history (premium trend, cover against the building's value, the state's market — California's FAIR Plan and non-renewals), and say what to do.

Rules: every dollar figure is an estimate you can defend from the facts given or a source you found — give low and high, per year for income (annualGain) and one-time for value (valueGain), and the cost to do it. Never invent a rule or a number: a zoning or legal claim names its source URL; if you could not confirm it, say so and set confidence low. Rank opportunities by expected net value to the owner. Say plainly when the best move is to do nothing, refinance, or sell. Be specific to this address, not generic advice. Tenants are referred to by unit only.

When you have researched enough (use your searches well — about 15 to 20), answer with ONLY a JSON object, no commentary:
{"summary": string (5-8 sentences: what the property is, what it is worth and how it performs, the two or three moves worth the most and roughly what they are worth),
 "subject": {"beds": number|null, "baths": number|null, "buildingSqft": number|null, "lotSqft": number|null, "yearBuilt": number|null, "units": number|null, "lastSale": {"date": "YYYY-MM-DD"|null, "price": number}|null, "sources": [url]},
 "comps": {"sales": [{"address": string, "soldOn": "YYYY-MM-DD"|null, "price": number, "beds": number|null, "baths": number|null, "sqft": number|null, "lotSqft": number|null, "units": number|null, "yearBuilt": number|null, "distanceMiles": number|null, "similarity": string, "source": url|null}],
           "rentals": [{"address": string|null, "unitType": string, "rent": number, "beds": number|null, "sqft": number|null, "listedOn": "YYYY-MM-DD"|null, "source": url|null}]},
 "valuation": {"bySales": {"low": number, "high": number}|null, "bySalesMethod": string, "byIncome": {"low": number, "high": number}|null, "marketCapRatePct": {"low": number, "high": number}|null, "marketRentRoll": number|null (all units at market, a month), "conclusion": {"low": number, "high": number}|null, "reasoning": string},
 "subjectAsImproved": {"beds": number|null, "baths": number|null, "buildingSqft": number|null, "units": number|null}|null,
 "valuationImproved": (the same shape as valuation)|null,
 "site": {"zoning": string|null, "zoningMeans": string|null, "landUse": string|null, "buildingSqft": number|null, "yearBuilt": number|null, "notes": string|null, "sources": [url]},
 "market": {"rents": [{"unit": string, "current": number|null, "market": {"low": number, "high": number}|null, "source": url|null}], "value": {"low": number, "high": number}|null, "valueSource": url|null, "notes": string|null},
 "opportunities": [{"title": string, "category": "rent"|"units"|"use"|"zoning"|"expansion"|"tax"|"insurance"|"financing"|"operations"|"exit"|"other", "annualGain": {"low": number, "high": number}|null, "valueGain": {"low": number, "high": number}|null, "cost": {"low": number, "high": number}|null, "timeline": string, "confidence": "high"|"medium"|"low", "why": string, "steps": [string], "risks": string, "sources": [url]}],
 "risks": [{"title": string, "detail": string, "costIfIgnored": number|null, "sources": [url]}],
 "taxes": {"reading": string, "actions": [string]},
 "insurance": {"reading": string, "actions": [string]},
 "dataGaps": [string — what the owner could add to Sollux that would sharpen this]}
At most 8 opportunities and 6 risks.`;

const rangeOf = (v: any): Range | null => {
  const lo = num(v?.low), hi = num(v?.high);
  if (lo == null && hi == null) return null;
  return { low: Math.round(Math.min(lo ?? hi!, hi ?? lo!)), high: Math.round(Math.max(lo ?? hi!, hi ?? lo!)) };
};
const urls = (v: any): string[] => (Array.isArray(v) ? v.filter((u: unknown) => typeof u === 'string' && /^https?:\/\//.test(u)).slice(0, 8) : []);
const str = (v: any, max = 2000): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const strs = (v: any, max = 12): string[] => (Array.isArray(v) ? v.map(x => str(x, 600)).filter(Boolean).slice(0, max) : []);
const CATS = ['rent', 'units', 'use', 'zoning', 'expansion', 'tax', 'insurance', 'financing', 'operations', 'exit', 'other'];

/** The model's answer, cleaned to the shape the page shows; null when it is not a report. */
export function cleanResearch(j: any): Research | null {
  if (!j || typeof j !== 'object' || !str(j.summary)) return null;
  const value = (o: Opportunity) => ((o.annualGain ? (o.annualGain.low + o.annualGain.high) / 2 * 5 : 0) + (o.valueGain ? (o.valueGain.low + o.valueGain.high) / 2 : 0) - (o.cost ? (o.cost.low + o.cost.high) / 2 : 0));
  const opportunities: Opportunity[] = (Array.isArray(j.opportunities) ? j.opportunities : []).map((o: any): Opportunity => ({
    title: str(o?.title, 160), category: CATS.includes(o?.category) ? o.category : 'other',
    annualGain: rangeOf(o?.annualGain), valueGain: rangeOf(o?.valueGain), cost: rangeOf(o?.cost),
    timeline: str(o?.timeline, 120), confidence: ['high', 'medium', 'low'].includes(o?.confidence) ? o.confidence : 'low',
    why: str(o?.why, 1500), steps: strs(o?.steps, 10), risks: str(o?.risks, 800), sources: urls(o?.sources),
  })).filter((o: Opportunity) => o.title && o.why).slice(0, 8);
  // Ranked as the model ranked them, unless it left a clearly bigger one lower: five years of income, plus value, less cost.
  opportunities.sort((a, b) => value(b) - value(a));
  const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  const sales: SaleCompOut[] = (Array.isArray(j.comps?.sales) ? j.comps.sales : []).map((c: any): SaleCompOut => ({
    address: str(c?.address, 160), soldOn: day(c?.soldOn), price: Math.round(num(c?.price) ?? 0), beds: num(c?.beds), baths: num(c?.baths), sqft: num(c?.sqft),
    lotSqft: num(c?.lotSqft), units: num(c?.units), yearBuilt: num(c?.yearBuilt), distanceMiles: num(c?.distanceMiles), similarity: str(c?.similarity, 300), source: urls([c?.source])[0] ?? null,
  })).filter((c: SaleCompOut) => c.address && c.price > 0).slice(0, 12);
  const rentals: RentCompOut[] = (Array.isArray(j.comps?.rentals) ? j.comps.rentals : []).map((c: any): RentCompOut => ({
    address: str(c?.address, 160) || null, unitType: str(c?.unitType, 80), rent: Math.round(num(c?.rent) ?? 0), beds: num(c?.beds), sqft: num(c?.sqft), listedOn: day(c?.listedOn), source: urls([c?.source])[0] ?? null,
  })).filter((c: RentCompOut) => c.unitType && c.rent > 0).slice(0, 20);
  const lastPrice = num(j.subject?.lastSale?.price);
  const valuationOf = (v: any): Valuation => ({
    bySales: rangeOf(v?.bySales), bySalesMethod: str(v?.bySalesMethod, 800), byIncome: rangeOf(v?.byIncome),
    marketCapRatePct: (() => { const lo = num(v?.marketCapRatePct?.low), hi = num(v?.marketCapRatePct?.high); return lo != null && hi != null && lo > 0 && hi > 0 && lo < 20 && hi < 20 ? { low: Math.min(lo, hi), high: Math.max(lo, hi) } : null; })(),
    marketRentRoll: num(v?.marketRentRoll), conclusion: rangeOf(v?.conclusion), reasoning: str(v?.reasoning, 2500),
  });
  const valuation = valuationOf(j.valuation);
  const improved = j.valuationImproved && typeof j.valuationImproved === 'object' ? valuationOf(j.valuationImproved) : null;
  const valuationImproved = improved && (improved.conclusion || improved.bySales || improved.byIncome) ? improved : null;
  const asImp = j.subjectAsImproved;
  const subjectAsImproved = valuationImproved && asImp && typeof asImp === 'object'
    ? { beds: num(asImp.beds), baths: num(asImp.baths), buildingSqft: num(asImp.buildingSqft), units: num(asImp.units) } : null;
  return {
    summary: str(j.summary, 3000),
    subject: {
      beds: num(j.subject?.beds), baths: num(j.subject?.baths), buildingSqft: num(j.subject?.buildingSqft) ?? num(j.site?.buildingSqft), lotSqft: num(j.subject?.lotSqft),
      yearBuilt: num(j.subject?.yearBuilt) ?? num(j.site?.yearBuilt), units: num(j.subject?.units),
      lastSale: lastPrice != null && lastPrice > 0 ? { date: day(j.subject?.lastSale?.date), price: Math.round(lastPrice) } : null, sources: urls(j.subject?.sources),
    },
    comps: { sales, rentals },
    valuation, subjectAsImproved, valuationImproved,
    site: { zoning: str(j.site?.zoning, 120) || null, zoningMeans: str(j.site?.zoningMeans, 1500) || null, landUse: str(j.site?.landUse, 200) || null, buildingSqft: num(j.site?.buildingSqft), yearBuilt: num(j.site?.yearBuilt), notes: str(j.site?.notes, 1500) || null, sources: urls(j.site?.sources) },
    market: {
      rents: (Array.isArray(j.market?.rents) ? j.market.rents : []).map((r: any) => ({ unit: str(r?.unit, 80), current: num(r?.current), market: rangeOf(r?.market), source: urls([r?.source])[0] ?? null })).filter((r: { unit: string }) => r.unit).slice(0, 20),
      value: rangeOf(j.market?.value) ?? valuation.conclusion, valueSource: urls([j.market?.valueSource])[0] ?? null, notes: str(j.market?.notes, 1500) || null,
    },
    opportunities,
    risks: (Array.isArray(j.risks) ? j.risks : []).map((r: any) => ({ title: str(r?.title, 160), detail: str(r?.detail, 1200), costIfIgnored: num(r?.costIfIgnored), sources: urls(r?.sources) })).filter((r: { title: string }) => r.title).slice(0, 6),
    taxes: { reading: str(j.taxes?.reading, 2500), actions: strs(j.taxes?.actions, 6) },
    insurance: { reading: str(j.insurance?.reading, 2500), actions: strs(j.insurance?.actions, 6) },
    dataGaps: strs(j.dataGaps, 10),
  };
}

/**
 * The value worked out in code from the research's comparables and the owner's own numbers (lib/compsValue.ts):
 * the building's size from the research, else its units' sizes on file; NOI only from a year with rent in it.
 * With changes the record does not show (facts.asImproved), this is the property as the record describes
 * it: the size and units without them, and no income check when they added units (today's rents include
 * them) — checkImproved is the property as it is.
 */
export function checkValue(facts: PropertyFacts, found: Research, today = new Date()): CompsCheck {
  const unitSqft = facts.units.length && facts.units.every(u => (u.sqft ?? 0) > 0) ? facts.units.reduce((t, u) => t + (u.sqft ?? 0), 0) : null;
  const added = facts.asImproved;
  const recordUnits = found.subject.units ?? (added?.units ? Math.max(1, facts.occupancy.units - added.units) : facts.occupancy.units || null);
  const recordSqft = found.subject.buildingSqft ?? (unitSqft != null && added?.sqft ? Math.max(0, unitSqft - added.sqft) || null : unitSqft);
  const unitsAdded = (added?.units ?? 0) > 0;
  return valueFromComps({
    sales: found.comps.sales, subjectSqft: recordSqft, subjectUnits: added ? recordUnits : facts.occupancy.units || found.subject.units, today,
    noi: !unitsAdded && facts.lastTwelveMonths.rentScheduled > 0 ? facts.lastTwelveMonths.noi : null, capRatePct: found.valuation.marketCapRatePct,
    marketRentRoll: found.valuation.marketRentRoll, currentRentRoll: unitsAdded ? null : facts.rentRollMonthly || null,
  });
}

/** The same from the same comparables for the property as it is, with the owner's changes; null when there are none. */
export function checkImproved(facts: PropertyFacts, found: Research, today = new Date()): CompsCheck | null {
  const added = facts.asImproved;
  if (!added || !found.valuationImproved) return null;
  const record = found.subject.buildingSqft;
  const sqft = found.subjectAsImproved?.buildingSqft ?? (record != null ? record + added.sqft : null);
  const units = found.subjectAsImproved?.units ?? (facts.occupancy.units || (found.subject.units != null ? found.subject.units + added.units : null));
  const v = found.valuationImproved;
  return valueFromComps({
    sales: found.comps.sales, subjectSqft: sqft, subjectUnits: units, today,
    noi: facts.lastTwelveMonths.rentScheduled > 0 ? facts.lastTwelveMonths.noi : null, capRatePct: v.marketCapRatePct ?? found.valuation.marketCapRatePct,
    marketRentRoll: v.marketRentRoll, currentRentRoll: facts.rentRollMonthly || null,
  });
}

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error('The property report needs the AI key (ANTHROPIC_API_KEY).'), { status: 503 });
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

/** The research, as a tool loop with web search and fetch; stopped at the cost cap and told to write up. */
async function research(facts: PropertyFacts, onProgress: (line: string, cost: number) => Promise<void>): Promise<{ research: Research; cost: number }> {
  const c = anthropic();
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: `What Sollux knows about the property (exact, from the owner's records; amounts in USD, dates YYYY-MM-DD):\n${JSON.stringify(facts, null, 1)}\n\nResearch it and write the report.` }];
  const tools: Anthropic.ToolUnion[] = [
    { type: 'web_search_20260209', name: 'web_search', max_uses: 24 } as Anthropic.WebSearchTool20260209,
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: 14 } as Anthropic.WebFetchTool20260209,
  ];
  let cost = 0, toldToFinish = false;
  for (let step = 0; step < 12; step++) {
    await checkBudget('property-report');
    const params = { ...paramsFor(REPORT_MODEL, { maxTokens: 16_000, system: SYSTEM, messages, cache: true, think: true, effort: 'medium' }), tools } as Anthropic.MessageCreateParamsNonStreaming;
    const res = await c.messages.stream(params, { timeout: 15 * 60_000, maxRetries: 1 }).finalMessage();
    cost += await recordUsage('property-report', REPORT_MODEL, res.usage, false);
    const searched = res.content.filter(b => b.type === 'server_tool_use').map(b => {
      const input = (b as Anthropic.ServerToolUseBlock).input as { query?: string; url?: string };
      return input.query ? `searched "${String(input.query).slice(0, 80)}"` : input.url ? `read ${String(input.url).slice(0, 80)}` : 'researched';
    });
    await onProgress(searched.length ? searched.slice(-2).join(' · ') : 'Writing the report', cost);
    if (res.stop_reason === 'pause_turn' || (res.stop_reason === 'tool_use' && !toldToFinish)) {
      messages.push({ role: 'assistant', content: res.content });
      // A paused turn carries on from the assistant's own message; past the budget it is told to write up.
      if (cost >= MAX_USD && !toldToFinish) { toldToFinish = true; messages.push({ role: 'user', content: 'That is enough research for the budget: write the JSON report now from what you have, saying where you could not confirm something.' }); }
      continue;
    }
    const text = res.content.map(b => (b.type === 'text' ? b.text : '')).join('').trim();
    const cleaned = cleanResearch(jsonIn(text));
    if (cleaned) return { research: cleaned, cost };
    if (toldToFinish || step >= 10) throw new Error('The research did not come back as a report.');
    toldToFinish = true;
    messages.push({ role: 'assistant', content: res.content }, { role: 'user', content: 'Answer with ONLY the JSON object described, nothing else.' });
  }
  throw new Error('The research ran out of steps before writing the report.');
}

/** Start a report for the property in the background; the one already running when there is one. */
export async function startPropertyReport(userId: string, propertyId: string): Promise<{ id: string; already: boolean }> {
  await db.property.findFirstOrThrow({ where: { id: propertyId, userId }, select: { id: true } });
  const running = await db.propertyReport.findFirst({ where: { propertyId, status: 'RUNNING', startedAt: { gte: new Date(Date.now() - 30 * 60_000) } }, select: { id: true } });
  if (running) return { id: running.id, already: true };
  const row = await db.propertyReport.create({ data: { propertyId, userId, status: 'RUNNING', progress: 'Gathering what Sollux knows', model: REPORT_MODEL } });
  void withAiContext({ userId, source: 'property-report' }, () => runReport(row.id, userId, propertyId)).catch(() => {});
  return { id: row.id, already: false };
}

async function runReport(id: string, userId: string, propertyId: string): Promise<void> {
  try {
    const facts = await propertyFacts(userId, propertyId);
    // The exact half is on the page at once, while the research runs.
    await db.propertyReport.update({ where: { id }, data: { reportJson: { facts } as unknown as Prisma.InputJsonValue, progress: 'Researching the parcel, zoning and market' } });
    const { research: found, cost } = await research(facts, (line, spent) =>
      db.propertyReport.update({ where: { id }, data: { progress: line.slice(0, 300), costUsd: r2(spent) } }).then(() => undefined).catch(() => undefined));
    const check = checkValue(facts, found);
    const improvedCheck = checkImproved(facts, found);
    await db.propertyReport.update({ where: { id }, data: { status: 'DONE', progress: null, costUsd: r2(cost), finishedAt: new Date(), reportJson: { facts, research: found, check, checkImproved: improvedCheck } as unknown as Prisma.InputJsonValue } });
  } catch (err) {
    const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
    console.warn('[PropertyReport] failed:', why);
    await db.propertyReport.update({ where: { id }, data: { status: 'FAILED', error: why.slice(0, 500), finishedAt: new Date(), progress: null } }).catch(() => {});
  }
}

/** The newest report for the property (and, when it is still running, the last finished one beside it). */
export async function latestReport(userId: string, propertyId: string) {
  await db.property.findFirstOrThrow({ where: { id: propertyId, userId }, select: { id: true } });
  const rows = await db.propertyReport.findMany({ where: { propertyId }, orderBy: { startedAt: 'desc' }, take: 6 });
  const latest = rows[0] ?? null;
  const lastDone = rows.find(r => r.status === 'DONE') ?? null;
  // A report from before comparables were gathered, or before the value was checked in code: checked now.
  const withCheck = (json: unknown) => {
    const j = (json ?? null) as { facts?: PropertyFacts; research?: Research; check?: CompsCheck } | null;
    if (!j?.facts || !j.research?.comps || j.check) return json;
    try { return { ...j, check: checkValue(j.facts, j.research) }; } catch { return json; }
  };
  const shape = (r: typeof rows[number] | null) => r && ({
    id: r.id, status: r.status, progress: r.progress, model: r.model, costUsd: Number(r.costUsd), error: r.error,
    startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null, report: withCheck(r.reportJson),
  });
  return { latest: shape(latest), lastDone: lastDone && lastDone.id !== latest?.id ? shape(lastDone) : null };
}
