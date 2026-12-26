/**
 * The forecast: what each tenant is likely to pay (lib/rentForecast.ts), what each cost is expected to be
 * (lib/costForecast.ts), and how close both have been over the last six months. Read by the finance overview
 * (lib/financeOverview.ts), its forecast panel, Tenants & rent → Forecast and Ask Sollux — one set of figures.
 */
import { db } from '../config/db';
import { buildLedger } from '../lib/costLedger';
import { costRows, type CostRow } from '../lib/costForecast';
import { monthsBetween, n, OPERATING, r2, shiftMonth, ym, type CostType } from '../lib/costTypes';
import { inForceByUnit } from '../lib/pnl';
import { rentForMonth } from '../lib/pastDueLedger';
import { backRentByMonth } from '../lib/rentDue';
import { dueDateOf, homeToday } from '../lib/rentDueState';
import { isEvictionType, withSteps } from '../lib/eviction';
import { backtest, forecastAll, paidMonths, WINDOW, type BacktestRow, type ForecastLease, type LeaseForecast, type PaidMonth } from '../lib/rentForecast';

const day = (d: Date) => d.toISOString().slice(0, 10);
const monthStart = (m: string) => new Date(`${m}-01T00:00:00.000Z`);
/** The months a forecast's record can reach: six to forecast from, six forecast again to check it, and a little over. */
const RECORD_MONTHS = WINDOW * 2 + 2;

export interface TenantRow {
  leaseId: string; tenant: string; tenantId: string | null; unit: string | null; propertyId: string; property: string;
  months: Record<string, LeaseForecast>;
  /** The last six months as they went, oldest first. */
  record: PaidMonth[];
  figures: { month: string | null; amount: number; note: string | null }[];
}

/** Every lease with what its record needs, the rent roll by month included, through `through` (and back to `from`, for a year gone by). */
async function loadLeases(userId: string, through: string, today: string, propertyId?: string, from?: string) {
  const cur = today.slice(0, 7), record = shiftMonth(cur, -RECORD_MONTHS), first = from && from < record ? from : record;
  const leases = await db.lease.findMany({
    where: {
      status: { not: 'PENDING' },
      unit: { property: { userId, ...(propertyId ? { id: propertyId } : {}) } },
      OR: [{ status: 'ACTIVE' }, { endDate: { gte: monthStart(first) } }, { rentPayments: { some: { paidDate: { gte: monthStart(first) } } } }],
    },
    select: {
      id: true, unitId: true, startDate: true, endDate: true, status: true, rentAmount: true, firstMonthRent: true, proratedNextMonth: true,
      rentDueDay: true, arrearsBalance: true, arrearsCaughtUpThrough: true, manualLikelihood: true,
      unit: { select: { unitLabel: true, propertyId: true, property: { select: { nickname: true, address: true } } } },
      leaseTenants: { where: { isPrimary: true }, take: 1, select: { tenant: { select: { id: true, fullName: true } } } },
      rentChanges: { select: { effectiveDate: true, previousAmount: true, newAmount: true } },
      scheduledIncreases: { where: { applied: false }, orderBy: { effectiveDate: 'asc' }, select: { effectiveDate: true, newAmount: true, percent: true, percentMax: true } },
      utilityCharges: { select: { amount: true } },
      rentPayments: { select: { periodDate: true, paidDate: true, amount: true, appliedToArrears: true, notIncome: true, status: true, expectedDate: true } },
      rentExpectations: { select: { periodDate: true, amount: true, note: true } },
      legalMatters: { where: { status: { notIn: ['CLOSED', 'DISMISSED', 'SETTLED'] } }, select: { matterType: true, filedDate: true, nextHearingDate: true, events: { select: { step: true, eventType: true, date: true, isCompleted: true } } } },
    },
  });

  const months = monthsBetween(first, through < cur ? cur : through);
  // The rent roll: the lease in force on each unit each month, at the rent then in effect, planned increases ahead.
  const due = new Map<string, Record<string, number>>(leases.map(l => [l.id, {}]));
  for (const m of months) {
    for (const l of inForceByUnit(leases, monthStart(m)).values()) {
      const dueOn = dueDateOf(m, l.rentDueDay);
      const changes = l.rentChanges.map(c => ({ effectiveDate: c.effectiveDate, previousAmount: c.previousAmount == null ? null : n(c.previousAmount), newAmount: n(c.newAmount) }));
      let rent = rentForMonth(l, changes, m, dueOn);
      if (m > cur && Math.abs(rent - n(l.rentAmount)) < 0.01) {
        const utilities = l.utilityCharges.reduce((s, c) => s + n(c.amount), 0);
        for (const i of l.scheduledIncreases) {
          // As it will be applied (workers/rentIncreaseWorker.ts): to the rent, not the utilities on top; a range waits for the owner.
          if (day(i.effectiveDate) > dueOn || (i.percent != null && i.percentMax != null)) continue;
          if (i.newAmount != null) rent = n(i.newAmount) + utilities;
          else if (i.percent != null) rent = r2((rent - utilities) * (1 + i.percent / 100)) + utilities;
        }
      }
      due.get(l.id)![m] = r2(rent);
    }
  }

  return leases.map(l => {
    const ended = monthStart(shiftMonth(cur, -1));
    const cases = l.legalMatters.filter(x => isEvictionType(x.matterType));
    const steps = cases.flatMap(c => withSteps(
      c.events.map(e => ({ ...e, date: day(e.date) })),
      { filedDate: c.filedDate ? day(c.filedDate) : null, nextHearingDate: c.nextHearingDate ? day(c.nextHearingDate) : null }));
    const facts: ForecastLease = {
      id: l.id, dueBy: due.get(l.id)!,
      payments: l.rentPayments.filter(p => p.status === 'RECEIVED').map(p => ({ period: ym(p.periodDate), paid: day(p.paidDate), amount: n(p.amount), toBack: n(p.appliedToArrears), income: !p.notIncome })),
      pending: l.rentPayments.filter(p => p.status === 'PENDING' && !p.notIncome).map(p => ({ month: ym(p.expectedDate ?? p.periodDate), amount: n(p.amount) })),
      arrears: l.status === 'ACTIVE' ? n(l.arrearsBalance) : 0,
      owedOn: Object.fromEntries(backRentByMonth({ ...l, arrearsCaughtUpThrough: l.arrearsCaughtUpThrough ?? ended })),
      eviction: cases.length ? {
        filedOn: steps.find(s => s.step === 'FILED' && s.isCompleted)?.date ?? null,
        lockoutOn: steps.find(s => s.step === 'LOCKOUT')?.date ?? null,
      } : null,
      writtenOff: l.manualLikelihood === 'none',
      figures: l.rentExpectations.map(f => ({ month: f.periodDate ? ym(f.periodDate) : null, amount: n(f.amount), note: f.note })),
    };
    const tenant = l.leaseTenants[0]?.tenant;
    return {
      facts, propertyId: l.unit.propertyId, property: l.unit.property.nickname || l.unit.property.address,
      unit: l.unit.unitLabel, tenant: tenant?.fullName ?? 'Tenant', tenantId: tenant?.id ?? null,
    };
  });
}

type Loaded = Awaited<ReturnType<typeof loadLeases>>;

/** The rent roll by property and month, and from this month on what is likely to come in. */
export async function rentOutlook(userId: string, months: string[], propertyId?: string, today = homeToday()) {
  const through = months[months.length - 1], cur = today.slice(0, 7);
  const loaded = await loadLeases(userId, through, today, propertyId, months[0]);
  // How the other tenants pay fills in what one lacks: from all of the owner's, not only the property asked for.
  const everyone = propertyId ? await loadLeases(userId, through, today) : loaded;
  const mine = new Set(loaded.map(l => l.facts.id));
  const out = new Map<string, Record<string, { roll: number; likely: number | null }>>();
  const forecasts = through >= cur ? forecastAll(everyone.map(l => l.facts), today, through) : new Map<string, Map<string, LeaseForecast>>();
  for (const l of loaded) {
    if (!mine.has(l.facts.id)) continue;
    const p = out.get(l.propertyId) ?? Object.fromEntries(months.map(m => [m, { roll: 0, likely: m >= cur ? 0 : null }]));
    out.set(l.propertyId, p);
    for (const m of months) {
      p[m].roll = r2(p[m].roll + (l.facts.dueBy[m] ?? 0));
      const f = forecasts.get(l.facts.id)?.get(m);
      if (f && p[m].likely != null) p[m].likely = r2(p[m].likely! + f.likely);
    }
  }
  return out;
}

export interface ReportMonth { month: string; rent: { forecast: number; roll: number; actual: number }; costs: Partial<Record<CostType, { expected: number; actual: number }>> }

/**
 * The months asked for in full — each tenant's likely figure and why, each cost's expected figure and how — and,
 * with `report`, how close the same rules came over the last six months, by property.
 */
export async function buildForecast(userId: string, opts: { from: string; count?: number; propertyId?: string; report?: boolean; today?: string }) {
  const today = opts.today ?? homeToday(), cur = today.slice(0, 7);
  const months = monthsBetween(opts.from, shiftMonth(opts.from, (opts.count ?? 1) - 1));
  const through = months[months.length - 1];
  const reportMonths = opts.report ? monthsBetween(shiftMonth(cur, -WINDOW), shiftMonth(cur, -1)) : [];
  const start = [months[0], shiftMonth(cur, -WINDOW)].sort()[0];
  const [everyone, ledger] = await Promise.all([
    loadLeases(userId, through, today),
    // A year before the first month to compare with, a year before that to read how bills have moved, and a little over.
    buildLedger(userId, shiftMonth(start, -25), through < cur ? cur : through, opts.propertyId),
  ]);
  const shown = everyone.filter(l => !opts.propertyId || l.propertyId === opts.propertyId);
  const forecasts = forecastAll(everyone.map(l => l.facts), today, through < cur ? cur : through);

  const tenants: TenantRow[] = [];
  for (const l of shown) {
    const f = forecasts.get(l.facts.id)!;
    const by = Object.fromEntries(months.filter(m => f.has(m)).map(m => [m, f.get(m)!]));
    if (!Object.keys(by).length) continue;
    tenants.push({ leaseId: l.facts.id, tenant: l.tenant, tenantId: l.tenantId, unit: l.unit, propertyId: l.propertyId, property: l.property, months: by, record: paidMonths(l.facts, today), figures: l.facts.figures });
  }
  tenants.sort((a, b) => a.property.localeCompare(b.property) || (a.unit ?? '').localeCompare(b.unit ?? '', undefined, { numeric: true }));

  const stateOf = (id: string) => ledger.properties.find(p => p.id === id)?.state;
  const rows = costRows(ledger.lines, [...new Set([...months, ...reportMonths])], today, stateOf);
  const costs = rows
    .filter(r => months.some(m => r.months[m].expected || r.months[m].charged || r.months[m].paid) || (r.usual && !r.sub?.includes('closed')))
    .map(r => ({ ...r, months: Object.fromEntries(months.map(m => [m, r.months[m]])) }));

  return {
    today, thisMonth: cur, months,
    properties: ledger.properties.map(({ id, name, sold }) => ({ id, name, sold })),
    tenants, costs,
    report: opts.report ? reportOf(shown, everyone, rows, reportMonths, today) : null,
  };
}

/** The last six months: rent as it would have been forecast on each 1st, the rent roll and what came in; costs as they were expected and charged. */
function reportOf(shown: Loaded, everyone: Loaded, rows: CostRow[], months: string[], today: string): { rentMonths: string[]; properties: Record<string, ReportMonth[]> } {
  const test = backtest(everyone.map(l => l.facts), today);
  const out: Record<string, ReportMonth[]> = {};
  const of = (propertyId: string) => (out[propertyId] ??= months.map(month => ({ month, rent: { forecast: 0, roll: 0, actual: 0 }, costs: {} })));
  for (const l of shown) {
    const byMonth = new Map((test.byLease.get(l.facts.id) ?? []).map((b: BacktestRow) => [b.month, b]));
    for (const r of of(l.propertyId)) {
      const b = byMonth.get(r.month); if (!b) continue;
      r.rent.forecast = r2(r.rent.forecast + b.forecast); r.rent.roll = r2(r.rent.roll + b.roll); r.rent.actual = r2(r.rent.actual + b.actual);
    }
  }
  for (const row of rows) for (const r of of(row.propertyId)) {
    const c = row.months[r.month]; if (!c || (!c.expected && !c.charged)) continue;
    const t = (r.costs[row.type] ??= { expected: 0, actual: 0 });
    t.expected = r2(t.expected + c.expected); t.actual = r2(t.actual + c.charged);
  }
  return { rentMonths: test.months, properties: out };
}

/** The owner's own figure for a tenant: `month` null = every month; `amount` null clears it. False when the lease is not theirs. */
export async function setRentFigure(userId: string, leaseId: string, input: { month: string | null; amount: number | null; note?: string | null }): Promise<boolean> {
  const lease = await db.lease.findFirst({ where: { id: leaseId, unit: { property: { userId } } }, select: { id: true } });
  if (!lease) return false;
  const periodDate = input.month ? monthStart(input.month) : null;
  const data = { amount: input.amount ?? 0, note: input.note?.trim() || null };
  await db.$transaction(async tx => {
    await tx.rentExpectation.deleteMany({ where: { leaseId, periodDate } });
    if (input.amount != null) await tx.rentExpectation.create({ data: { leaseId, periodDate, ...data } });
  });
  return true;
}

const OPERATING_TYPES = new Set<CostType>(OPERATING);

/** One month of a forecast in words and figures, for Ask Sollux. */
export function forecastSummary(f: Awaited<ReturnType<typeof buildForecast>>) {
  const m = f.months[0], total = (xs: number[]) => r2(xs.reduce((s, v) => s + v, 0));
  const property = new Map(f.properties.map(p => [p.id, p.name]));
  const tenants = f.tenants.filter(t => t.months[m]).map(t => ({ tenant: t.tenant, unit: t.unit, property: t.property, rentRoll: t.months[m].due, inSoFar: t.months[m].received, likely: t.months[m].likely, ofItBackRent: t.months[m].back, backRentOwed: t.months[m].owed, why: t.months[m].why }));
  const costs = f.costs.filter(c => c.months[m].outlook);
  const operating = total(costs.filter(c => OPERATING_TYPES.has(c.type)).map(c => c.months[m].outlook)), loans = total(costs.filter(c => c.type === 'DEBT_SERVICE').map(c => c.months[m].outlook));
  const rent = total(tenants.map(t => t.likely));
  const months = new Map<string, { rentForecast: number; rentRoll: number; cameIn: number }>();
  for (const list of Object.values(f.report?.properties ?? {})) for (const r of list) {
    if (!f.report!.rentMonths.includes(r.month)) continue;
    const x = months.get(r.month) ?? { rentForecast: 0, rentRoll: 0, cameIn: 0 };
    months.set(r.month, { rentForecast: r2(x.rentForecast + r.rent.forecast), rentRoll: r2(x.rentRoll + r.rent.roll), cameIn: r2(x.cameIn + r.rent.actual) });
  }
  return {
    month: m, asOf: f.today, ended: m < f.thisMonth,
    rentRoll: total(tenants.map(t => t.rentRoll)), rentLikely: rent, operatingCosts: operating, noi: r2(rent - operating), loans, leftAfterLoans: r2(rent - operating - loans),
    tenants,
    costs: costs.map(c => ({ what: c.label, type: c.type, property: property.get(c.propertyId) ?? null, amount: c.months[m].outlook, billed: c.months[m].charged > 0, how: c.months[m].how, usual: c.usual })),
    lastSixMonths: Object.fromEntries(months),
  };
}
