/**
 * How what each thing costs — and what each unit rents for — has moved, as series a chart draws
 * (Money → Price changes, GET /api/price-changes): every unit's rent by month, every account's bill by month
 * (utilities, trash, internet, HOA, a solar loan…), and each property's insurance and property tax by year.
 *
 * A bill is its own charge (amountDue less the fees on it), not what it carried in: a late fee or a past due is
 * not the price going up. Insurance and tax come from the property's history as the property report reads it
 * (lib/propertyOutlook.ts); a year of insurance still under way is left off, since part of a year's bills would
 * read as a drop. The change each chart leads with is lib/priceChange.ts.
 */
import { db } from '../config/db';
import { rentForMonth } from '../lib/pastDueLedger';
import { dueDateOf } from '../lib/rentDueState';
import { taxOutlook, insuranceOutlook, annualFromPolicy } from '../lib/propertyOutlook';
import { billChange, stepChange, yearChange, monthsFrom, type PricePoint, type PriceChange } from '../lib/priceChange';

export type PriceKind = 'rent' | 'bill' | 'insurance' | 'tax';

export interface PriceSeries {
  id: string;
  kind: PriceKind;
  /** What it is: "Unit A rent", "SDG&E — electric", "Insurance", "Property tax". */
  title: string;
  /** More about it: the carriers, the account's last 4. */
  detail: string | null;
  property: { id: string; name: string };
  grain: 'month' | 'year';
  points: PricePoint[];
  change: PriceChange | null;
  /** Where its figures are kept in the app. */
  link: string;
}

const DAY = 86_400_000;
const MONTHS = 36;
const num = (v: unknown): number | null => (v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const r2 = (n: number) => Math.round(n * 100) / 100;
const ym = (d: Date) => d.toISOString().slice(0, 7);

export async function priceChanges(userId: string, opts: { propertyId?: string; today?: Date } = {}): Promise<{ series: PriceSeries[]; thisMonth: string }> {
  const today = opts.today ?? new Date();
  const thisMonth = ym(today);
  const firstMonth = ym(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - (MONTHS - 1), 1)));
  const since = new Date(`${firstMonth}-01T00:00:00.000Z`);
  const properties = await db.property.findMany({
    where: { userId, ...(opts.propertyId ? { id: opts.propertyId } : {}) },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true, nickname: true, address: true, state: true, type: true, estimatedValue: true, landValue: true,
      units: { select: { unitLabel: true, leases: { where: { status: 'ACTIVE' }, select: { id: true, rentAmount: true, startDate: true, firstMonthRent: true, proratedNextMonth: true, rentDueDay: true, rentChanges: { select: { effectiveDate: true, previousAmount: true, newAmount: true } } } } } },
      taxAssessments: { select: { taxYear: true, assessedValue: true, landValue: true, improvementValue: true, marketValue: true, annualTaxAmount: true, taxRate: true, baseYear: true, status: true, balanceOwed: true } },
      insurance: { where: { isPersonal: false }, select: { carrier: true, policyType: true, premiumAmount: true, premiumFrequency: true, termPremium: true, effectiveDate: true, expirationDate: true, dwellingLimit: true, liabilityLimit: true, deductible: true, isActive: true, utilityAccountId: true } },
      utilityAccounts: {
        where: { isActive: true },
        orderBy: { providerName: 'asc' },
        select: {
          id: true, providerName: true, serviceLabel: true, category: true, accountNumber: true, isPersonal: true,
          // Six years for insurance's yearly totals; the bills' charts take the last three.
          statements: { where: { isScheduled: false, isDownPayment: false, statementDate: { gte: new Date(today.getTime() - 6 * 365 * DAY) } }, orderBy: { statementDate: 'asc' }, select: { statementDate: true, amountDue: true, penaltiesFees: true } },
        },
      },
    },
  });

  const series: PriceSeries[] = [];
  for (const p of properties) {
    const property = { id: p.id, name: p.nickname || p.address };
    const units = p.units.filter(u => u.leases.length);

    // Rent: the rent in effect each month, from the lease's start (its part month left off) or three years back.
    for (const u of units) {
      for (const l of u.leases) {
        const start = l.startDate ? ym(l.startDate) : firstMonth;
        const from = start > firstMonth ? start : firstMonth;
        const changes = l.rentChanges.map(c => ({ effectiveDate: c.effectiveDate, previousAmount: num(c.previousAmount), newAmount: Number(c.newAmount) }));
        const partStart = !!l.startDate && l.startDate.getUTCDate() !== 1 && from === start;
        const points = monthsFrom(from, thisMonth)
          .filter(m => !(partStart && m === start))
          .map(m => ({ at: m, value: r2(rentForMonth(l, changes, m, dueDateOf(m, l.rentDueDay))) }))
          .filter(pt => pt.value > 0);
        if (points.length < 2) continue;
        series.push({
          id: `rent:${l.id}`, kind: 'rent', title: units.length > 1 ? `${/^[A-Z0-9]{1,3}$/i.test(u.unitLabel) ? `Unit ${u.unitLabel}` : u.unitLabel} rent` : 'Rent', detail: null, property, grain: 'month',
          points, change: stepChange(points, thisMonth), link: `/tenants?lease=${l.id}`,
        });
      }
    }

    // Bills: each bill's own charge, by the month it was billed (the newest bill of a month, if two).
    for (const a of p.utilityAccounts) {
      if (a.category === 'INSURANCE' || a.category === 'TAXES') continue; // drawn as the property's insurance and tax
      const byMonth = new Map<string, number>();
      for (const s of a.statements) {
        if (s.statementDate < since) continue;
        const due = num(s.amountDue);
        if (due == null) continue;
        byMonth.set(ym(s.statementDate), r2(Math.max(0, due - (num(s.penaltiesFees) ?? 0))));
      }
      const points = [...byMonth.entries()].map(([at, value]) => ({ at, value })).sort((x, y) => x.at.localeCompare(y.at));
      if (points.length < 2) continue;
      const what = a.serviceLabel;
      const last4 = String(a.accountNumber ?? '').replace(/\D/g, '').slice(-4);
      series.push({
        id: `bill:${a.id}`, kind: 'bill', title: what ? `${a.providerName} — ${what}` : a.providerName,
        detail: [last4 ? `··${last4}` : null, a.isPersonal ? 'personal' : null].filter(Boolean).join(' · ') || null,
        property, grain: 'month', points, change: billChange(points, thisMonth), link: `/properties/${p.id}/utilities/${a.id}`,
      });
    }

    // Insurance: what was paid each year, from the bills, else the policy; a year still under way from bills is left off.
    const insAccounts = p.utilityAccounts.filter(a => a.category === 'INSURANCE' && !a.isPersonal);
    const ins = insuranceOutlook({
      policies: p.insurance.map(x => ({
        carrier: x.carrier, policyType: x.policyType, annualPremium: annualFromPolicy(x), effectiveDate: x.effectiveDate, expirationDate: x.expirationDate,
        dwellingLimit: x.dwellingLimit, liabilityLimit: x.liabilityLimit, deductible: x.deductible, isActive: x.isActive, linkedAccountId: x.utilityAccountId,
      })),
      bills: insAccounts.flatMap(a => a.statements.filter(s => num(s.amountDue) != null).map(s => ({ accountId: a.id, carrier: a.providerName, date: s.statementDate, amount: num(s.amountDue)! }))),
      estimatedValue: num(p.estimatedValue), landValue: num(p.landValue), today,
    });
    const insYears = ins.years.filter(y => y.paid > 0 && (y.year < today.getUTCFullYear() || y.source === 'policy')).slice(-6);
    if (insYears.length >= 2) {
      const points = insYears.map(y => ({ at: String(y.year), value: y.paid }));
      const carriers = [...new Set(insYears.slice(-2).flatMap(y => y.carriers))];
      series.push({ id: `insurance:${p.id}`, kind: 'insurance', title: 'Insurance', detail: carriers.join(', ') || null, property, grain: 'year', points, change: yearChange(points), link: '/insurance' });
    }

    // Property tax: each tax year's bill.
    const tax = taxOutlook({
      state: p.state, homestead: p.type === 'PRIMARY', estimatedValue: num(p.estimatedValue),
      years: p.taxAssessments.map(t => ({ taxYear: t.taxYear, assessedValue: t.assessedValue, landValue: t.landValue, improvementValue: t.improvementValue, marketValue: t.marketValue, annualTaxAmount: t.annualTaxAmount, taxRate: t.taxRate, baseYear: t.baseYear, status: t.status, balanceOwed: t.balanceOwed })),
    });
    const taxYears = tax.years.filter(y => y.annualTax > 0).slice(-8);
    // No tax years on file, but the county's bills come in on an account: what they billed each finished year.
    const taxBills = new Map<string, number>();
    if (taxYears.length < 2) {
      for (const a of p.utilityAccounts.filter(x => x.category === 'TAXES' && !x.isPersonal)) {
        for (const st of a.statements) {
          const y = String(st.statementDate.getUTCFullYear());
          if (Number(y) >= today.getUTCFullYear()) continue;
          taxBills.set(y, r2((taxBills.get(y) ?? 0) + (num(st.amountDue) ?? 0) - (num(st.penaltiesFees) ?? 0)));
        }
      }
    }
    const taxPoints = taxYears.length >= 2 ? taxYears.map(y => ({ at: y.taxYear, value: y.annualTax }))
      : [...taxBills.entries()].filter(([, v]) => v > 0).map(([at, value]) => ({ at, value })).sort((x, y) => x.at.localeCompare(y.at)).slice(-8);
    if (taxPoints.length >= 2) {
      series.push({ id: `tax:${p.id}`, kind: 'tax', title: 'Property tax', detail: taxYears.length >= 2 ? null : 'from the tax bills on file', property, grain: 'year', points: taxPoints, change: yearChange(taxPoints), link: '/taxes' });
    }
  }
  // The biggest moves first within each kind; those with nothing to compare last.
  const size = (s: PriceSeries) => (s.change?.pct == null ? -1 : Math.abs(s.change.pct));
  series.sort((a, b) => (a.kind === b.kind ? size(b) - size(a) : 0));
  return { series, thisMonth };
}
