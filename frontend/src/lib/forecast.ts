import type { CostType, Forecast, OverviewMonth, TenantForecast } from '../api/client';

/** The arithmetic of the forecast panels, kept apart from how they look. */

export const OPERATING_COSTS: { key: CostType; label: string }[] = [
  { key: 'UTILITIES', label: 'Utilities' }, { key: 'INSURANCE', label: 'Insurance' }, { key: 'PROPERTY_TAX', label: 'Property tax' },
  { key: 'HOA', label: 'HOA' }, { key: 'MAINTENANCE', label: 'Maintenance & repairs' }, { key: 'MANAGEMENT', label: 'Management' }, { key: 'OTHER', label: 'Other' },
];
const OPERATING = new Set<CostType>(OPERATING_COSTS.map(t => t.key));
export const isOperating = (t: CostType) => OPERATING.has(t);
export const COST_LABEL: Record<CostType, string> = {
  ...Object.fromEntries(OPERATING_COSTS.map(t => [t.key, t.label])), DEBT_SERVICE: 'Loans', CAPITAL: 'Capital improvements',
} as Record<CostType, string>;

/** $1,234, with a real minus sign: figures in tables and cards. */
export const k0 = (v: number) => `${v < 0 ? '−' : ''}$${Math.abs(Math.round(v)).toLocaleString('en-US')}`;

export interface MonthOutlook { roll: number; received: number; rent: number; operating: number; noi: number; loans: number; cash: number }

/** What a month comes to: rent likely to come in, the costs, what is left before and after the loans. */
export function monthOutlook(m: OverviewMonth): MonthOutlook {
  const costs = (f: (t: CostType) => boolean) => (Object.entries(m.types) as [CostType, { outlook: number }][]).filter(([t]) => f(t)).reduce((s, [, c]) => s + c.outlook, 0);
  const rent = m.rent.likely ?? m.rent.received, operating = costs(isOperating), loans = costs(t => t === 'DEBT_SERVICE');
  return { roll: m.rent.expected, received: m.rent.received, rent, operating, noi: rent - operating, loans, cash: rent - operating - loans };
}

export interface ReportRow { month: string; forecast: number; roll: number; actual: number; costExpected: number; costActual: number; noiForecast: number; noiActual: number }
export interface Report {
  rows: ReportRow[];
  /** The average month's miss, either way. */
  rentMiss: number; rollMiss: number; costMiss: number; noiMiss: number;
  /** By cost type: the average month's expected, charged and miss. */
  byType: { type: CostType; expected: number; actual: number; miss: number }[];
}

/** The last six months for the properties shown: what was forecast, the rent roll, what happened, and how far off each was. */
export function reportFor(f: Forecast, propertyIds: Set<string>): Report | null {
  if (!f.report) return null;
  const months = new Map<string, ReportRow>();
  const types = new Map<CostType, Map<string, { e: number; a: number }>>();
  for (const [id, list] of Object.entries(f.report.properties)) {
    if (!propertyIds.has(id)) continue;
    for (const r of list) {
      if (!f.report.rentMonths.includes(r.month)) continue;
      const row = months.get(r.month) ?? { month: r.month, forecast: 0, roll: 0, actual: 0, costExpected: 0, costActual: 0, noiForecast: 0, noiActual: 0 };
      months.set(r.month, row);
      row.forecast += r.rent.forecast; row.roll += r.rent.roll; row.actual += r.rent.actual;
      for (const [t, c] of Object.entries(r.costs) as [CostType, { expected: number; actual: number }][]) {
        if (!isOperating(t)) continue;
        row.costExpected += c.expected; row.costActual += c.actual;
        const by = types.get(t) ?? new Map(); types.set(t, by);
        const x = by.get(r.month) ?? { e: 0, a: 0 }; by.set(r.month, x);
        x.e += c.expected; x.a += c.actual;
      }
    }
  }
  const rows = [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map(r => ({ ...r, noiForecast: r.forecast - r.costExpected, noiActual: r.actual - r.costActual }));
  if (!rows.length) return null;
  const mean = (g: (r: ReportRow) => number) => rows.reduce((s, r) => s + Math.abs(g(r)), 0) / rows.length;
  return {
    rows,
    rentMiss: mean(r => r.forecast - r.actual), rollMiss: mean(r => r.roll - r.actual),
    costMiss: mean(r => r.costExpected - r.costActual), noiMiss: mean(r => r.noiForecast - r.noiActual),
    byType: OPERATING_COSTS.flatMap(({ key }) => {
      const by = types.get(key); if (!by) return [];
      const xs = rows.map(r => by.get(r.month) ?? { e: 0, a: 0 });
      return [{ type: key, expected: xs.reduce((s, x) => s + x.e, 0) / xs.length, actual: xs.reduce((s, x) => s + x.a, 0) / xs.length, miss: xs.reduce((s, x) => s + Math.abs(x.e - x.a), 0) / xs.length }];
    }),
  };
}

export type RentGroup = 'NONE' | 'PART' | 'FULL' | 'IN';
/** A month's tenants by what is expected of them, the ones to look at first. */
export function rentGroups(tenants: TenantForecast[], month: string): { key: RentGroup; rows: TenantForecast[] }[] {
  const at = (k: RentGroup) => tenants.filter(t => t.months[month]?.status === k)
    .sort((a, b) => (b.months[month].due - b.months[month].likely) - (a.months[month].due - a.months[month].likely) || a.property.localeCompare(b.property));
  return (['NONE', 'PART', 'FULL', 'IN'] as const).map(key => ({ key, rows: at(key) })).filter(g => g.rows.length);
}
