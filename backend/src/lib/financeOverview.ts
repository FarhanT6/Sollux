/**
 * The Finances overview: for each property and month, rent against the
 * costs by type, the NOI, the loans and the cash flow — each figure beside
 * what was expected. One table instead of the P&L, cash flow and budget
 * pages, all read from the cost ledger (lib/costLedger.ts) so the numbers
 * agree with Finances → Costs.
 *
 * Actual rent is what was received in the month; expected is the rent roll,
 * and from this month on `likely` is what the tenants are likely to pay
 * (lib/rentForecast.ts). A cost is actual in the month it was due
 * ("charged") and, beside it, in the month it was paid. Expected is
 * automatic (lib/costForecast.ts): a bill's same month last year moved by
 * how its bills run lately, a loan's or policy's schedule, tax as billed (or
 * last year's until it is), and logged costs at their monthly average.
 * `outlook` is what the month comes to: charged once it has ended, expected
 * ahead, and this month what is billed with the rest expected.
 */
import { db } from '../config/db';
import { buildLedger } from './costLedger';
import { costRows } from './costForecast';
import { monthsBetween, n, r2, ym, type CostType } from './costTypes';
import { homeToday } from './rentDueState';
import { rentOutlook } from '../services/forecast';

export interface Cell { expected: number; charged: number; paid: number; outlook: number }
export interface MonthFigures { rent: { expected: number; received: number; likely: number | null }; types: Partial<Record<CostType, Cell>> }

export async function buildOverview(userId: string, year: number, propertyId?: string) {
  const months = monthsBetween(`${year}-01`, `${year}-12`);
  const today = homeToday(), thisMonth = today.slice(0, 7);
  // Two years before, to see how each bill compares with the year before it; a year ahead reads the same record.
  const [ledger, outlook] = await Promise.all([
    buildLedger(userId, `${Math.min(year, Number(today.slice(0, 4))) - 2}-01`, `${year}-12`, propertyId),
    rentOutlook(userId, months, propertyId, today),
  ]);
  const ids = ledger.properties.map(p => p.id);
  const rent = await db.rentPayment.findMany({
    where: { status: 'RECEIVED', notIncome: false, paidDate: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) }, lease: { unit: { propertyId: { in: ids } } } },
    select: { amount: true, paidDate: true, lease: { select: { unit: { select: { propertyId: true } } } } },
  });

  const byProperty = new Map(ids.map(id => [id, Object.fromEntries(months.map(m => {
    const r = outlook.get(id)?.[m];
    return [m, { rent: { expected: r?.roll ?? 0, received: 0, likely: r ? r.likely : m >= thisMonth ? 0 : null }, types: {} } as MonthFigures];
  })) as Record<string, MonthFigures>]));
  for (const p of rent) {
    const f = byProperty.get(p.lease.unit.propertyId)?.[ym(p.paidDate)];
    if (f) f.rent.received = r2(f.rent.received + n(p.amount));
  }

  const stateOf = (id: string) => ledger.properties.find(p => p.id === id)?.state;
  for (const row of costRows(ledger.lines, months, today, stateOf)) {
    const f = byProperty.get(row.propertyId); if (!f) continue;
    for (const m of months) {
      const c = (f[m].types[row.type] ??= { expected: 0, charged: 0, paid: 0, outlook: 0 }), x = row.months[m];
      c.expected = r2(c.expected + x.expected); c.charged = r2(c.charged + x.charged);
      c.paid = r2(c.paid + x.paid); c.outlook = r2(c.outlook + x.outlook);
    }
  }

  return {
    year, months, thisMonth,
    properties: ledger.properties.map(({ state: _state, ...p }) => ({ ...p, months: byProperty.get(p.id)! })),
  };
}
