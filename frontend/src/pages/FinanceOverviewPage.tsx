import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getFinanceOverview, getForecast, type FinanceOverview, type Forecast, type OverviewMonth, type CostType } from '../api/client';
import ForecastMonthDialog, { type ForecastView } from '../components/finance/ForecastMonthDialog';
import ForecastStrip from '../components/finance/ForecastStrip';
import { OPERATING_COSTS as OPERATING, k0, reportFor } from '../lib/forecast';
import { fmtMoney } from '../lib/money';
import { addMonthsIso, todayISO } from '../lib/date';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';

/**
 * Finances → Overview: what replaced the P&L, cash flow and budget pages.
 * One table, a column per month: rent, the operating costs by type, NOI,
 * the loans, cash flow. A month that has ended shows the actual with what
 * was expected under it (backend lib/financeOverview.ts: the rent roll, each
 * bill's usual amount, the loan and policy schedules, tax as billed). From
 * this month on it shows what the month is likely to come to — rent at what
 * the tenants are likely to pay, not the rent roll — and clicking a figure
 * shows what is behind it (components/finance/ForecastMonthDialog.tsx).
 * Costs count in the month due, or — switched — in the month paid.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type Basis = 'charged' | 'paid';
/** `outlook`: what the month comes to (this month and ahead). */
interface Fig { actual: number; expected: number; outlook: number }
const ZERO: Fig = { actual: 0, expected: 0, outlook: 0 };
const add = (a: Fig, b: Fig, sign = 1): Fig => ({ actual: a.actual + sign * b.actual, expected: a.expected + sign * b.expected, outlook: a.outlook + sign * b.outlook });
interface Row { key: string; label: string; kind: 'income' | 'cost' | 'total'; strong?: boolean; per: (m: OverviewMonth) => Fig }

function rows(basis: Basis, present: Set<CostType>): Row[] {
  const cost = (m: OverviewMonth, t: CostType): Fig => ({ actual: m.types[t]?.[basis] ?? 0, expected: m.types[t]?.expected ?? 0, outlook: m.types[t]?.outlook ?? 0 });
  const operating = (m: OverviewMonth): Fig => OPERATING.reduce((s, t) => add(s, cost(m, t.key)), ZERO);
  const rent = (m: OverviewMonth): Fig => ({ actual: m.rent.received, expected: m.rent.expected, outlook: m.rent.likely ?? m.rent.received });
  const noi = (m: OverviewMonth): Fig => add(rent(m), operating(m), -1);
  const debt = (m: OverviewMonth) => cost(m, 'DEBT_SERVICE');
  const out: Row[] = [
    { key: 'rent', label: 'Rent', kind: 'income', strong: true, per: rent },
    // The total first, then what it is made of, so the lines below add up to the row above.
    { key: 'operating', label: 'Operating costs', kind: 'cost', strong: true, per: operating },
    ...OPERATING.filter(t => present.has(t.key)).map(t => ({ key: t.key, label: t.label, kind: 'cost' as const, per: (m: OverviewMonth) => cost(m, t.key) })),
    { key: 'noi', label: 'NOI', kind: 'total', strong: true, per: noi },
    { key: 'debt', label: 'Loans', kind: 'cost', per: debt },
    { key: 'cash', label: 'Cash flow', kind: 'total', strong: true, per: m => add(noi(m), debt(m), -1) },
  ];
  if (present.has('CAPITAL')) out.push({ key: 'capital', label: 'Capital improvements', kind: 'cost', per: m => cost(m, 'CAPITAL') });
  return out;
}

/**
 * A figure's colour says what it is: income green, costs red, and NOI and
 * cash flow green when positive, red when negative. (It used to say how the
 * figure compared with expected, so rent below plan read red and costs under
 * plan read green — the owner read that as the signs flipped.)
 */
function tone(row: Row, f: Fig): string {
  if (!f.expected && !f.actual) return 'text-gray-600';
  if (row.kind === 'income') return 'text-emerald-400';
  if (row.kind === 'cost') return 'text-red-400';
  return f.actual < 0 ? 'text-red-400' : 'text-emerald-400';
}

/** The expected figure under it turns amber when the actual is worse than expected by more than 5%. */
function behind(row: Row, f: Fig): boolean {
  if (!f.expected) return false;
  const worse = row.kind === 'cost' ? f.actual > f.expected : f.actual < f.expected;
  return worse && Math.abs(f.actual - f.expected) > Math.max(25, Math.abs(f.expected) * 0.05);
}
const expCls = (row: Row, f: Fig) => behind(row, f) ? 'text-amber-500/80' : 'text-gray-600';

/** One month of the chosen properties added together. */
function sumMonth(props: FinanceOverview['properties'], m: string): OverviewMonth {
  const f: OverviewMonth = { rent: { expected: 0, received: 0, likely: null }, types: {} };
  for (const p of props) {
    const pm = p.months[m]; if (!pm) continue;
    f.rent.expected += pm.rent.expected; f.rent.received += pm.rent.received;
    if (pm.rent.likely != null) f.rent.likely = (f.rent.likely ?? 0) + pm.rent.likely;
    for (const [t, c] of Object.entries(pm.types) as [CostType, NonNullable<OverviewMonth['types'][CostType]>][]) {
      const x = (f.types[t] ??= { expected: 0, charged: 0, paid: 0, outlook: 0 });
      x.expected += c.expected; x.charged += c.charged; x.paid += c.paid; x.outlook += c.outlook ?? c.charged;
    }
  }
  return f;
}

export default function FinanceOverviewPage() {
  const thisYear = Number(todayISO().slice(0, 4));
  const [year, setYear] = useState(thisYear);
  const [pid, setPid] = useState('all');
  const [basis, setBasis] = useState<Basis>('charged');
  const [data, setData] = useState<FinanceOverview | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try { setData(await getFinanceOverview(year)); setError(''); }
    catch (e) { setError(describeApiError(e, 'Could not load the overview.')); }
  }, [year]);
  useEffect(() => { setData(null); void load(); }, [load]);

  // This month and next: the strip above the table, whichever year the table shows; its report card too.
  const thisMonth = todayISO().slice(0, 7), nextMonth = addMonthsIso(`${thisMonth}-01`, 1).slice(0, 7);
  const [ahead, setAhead] = useState<{ forecast: Forecast; months: Record<string, FinanceOverview['properties']> } | null>(null);
  const loadAhead = useCallback(async () => {
    try {
      const years = [...new Set([thisMonth, nextMonth].map(m => Number(m.slice(0, 4))))];
      const [forecast, ...overviews] = await Promise.all([getForecast(thisMonth, { report: true }), ...years.map(y => getFinanceOverview(y))]);
      setAhead({ forecast, months: Object.fromEntries([thisMonth, nextMonth].map(m => [m, overviews[years.indexOf(Number(m.slice(0, 4)))].properties])) });
    } catch (e) { console.error(e); /* the table says when the server cannot be reached */ }
  }, [thisMonth, nextMonth]);
  useEffect(() => { void loadAhead(); }, [loadAhead]);
  useDataRefresh(() => { void load(); void loadAhead(); });
  const [open, setOpen] = useState<ForecastView | null>(null);
  const shown = useMemo(() => (data?.properties ?? []).filter(p => pid === 'all' || p.id === pid), [data, pid]);

  const totals = useMemo(() => Object.fromEntries((data?.months ?? []).map(m => [m, sumMonth(shown, m)])), [shown, data]);
  const strip = useMemo(() => (ahead ? [thisMonth, nextMonth].map(m => ({ month: m, figures: sumMonth(ahead.months[m].filter(p => pid === 'all' || p.id === pid), m) })) : null), [ahead, pid, thisMonth, nextMonth]);
  const report = useMemo(() => (ahead ? reportFor(ahead.forecast, new Set(pid === 'all' ? ahead.forecast.properties.map(p => p.id) : [pid])) : null), [ahead, pid]);
  const present = useMemo(() => {
    const s = new Set<CostType>();
    for (const f of Object.values(totals)) for (const [t, c] of Object.entries(f.types)) if (c && (c.expected || c.charged || c.paid)) s.add(t as CostType);
    return s;
  }, [totals]);
  const table = rows(basis, present);

  // Months that have happened (the whole year for a past one): actuals count only there.
  const past = (m: string) => m <= thisMonth;
  const ytd = (row: Row, months: Record<string, OverviewMonth>): Fig => Object.entries(months).filter(([m]) => past(m)).reduce((s, [, f]) => add(s, row.per(f)), ZERO);
  // The whole year: what happened through last month, and what this month and the rest are likely to come to.
  const wholeYear = (row: Row, months: Record<string, OverviewMonth>) => Object.entries(months).reduce((s, [m, f]) => { const v = row.per(f); return { likely: s.likely + (m < thisMonth ? v.actual : v.outlook), expected: s.expected + v.expected }; }, { likely: 0, expected: 0 });
  const ytdLabel = year < thisYear ? `${year}` : year > thisYear ? '—' : 'Year to date';

  const byKey = Object.fromEntries(table.map(r => [r.key, r]));

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="inline-flex items-center rounded-lg" style={{ background: 'rgba(255,255,255,0.05)' }}>
          <button className="px-2.5 py-1.5 text-gray-400 hover:text-white" onClick={() => setYear(y => y - 1)} aria-label="Previous year">‹</button>
          <span className="text-sm font-semibold tabular-nums px-1">{year}</span>
          <button className="px-2.5 py-1.5 text-gray-400 hover:text-white" onClick={() => setYear(y => y + 1)} aria-label="Next year">›</button>
        </div>
        <select className="input-dark text-sm" value={pid} onChange={e => setPid(e.target.value)}>
          <option value="all">All properties</option>
          {(data?.properties ?? []).filter(p => !p.sold).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <div className="inline-flex rounded-lg p-0.5" style={{ background: 'rgba(255,255,255,0.05)' }}>
          {(['charged', 'paid'] as const).map(b => (
            <button key={b} onClick={() => setBasis(b)}
              className={`text-xs px-3 py-1.5 rounded-md ${basis === b ? 'bg-white/10 text-white font-medium' : 'text-gray-400 hover:text-gray-200'}`}>
              {b === 'charged' ? 'Costs by month due' : 'Costs by month paid'}
            </button>
          ))}
        </div>
        <Link to={pid !== 'all' ? `/pnl/${pid}` : '/pnl'} className="text-xs text-amber-400 hover:text-amber-300" title="One property's statement line by line, with what you leave out (a charge on a bill, late fees, a space) — to print or send">P&amp;L statement →</Link>
        <span className="text-xs text-gray-500 ml-auto">Months ended: actual, with expected under it, in <span className="text-amber-500/80">amber</span> when the actual is worse by over 5%. This month and ahead: what is likely</span>
      </div>

      {error && <p className="text-sm text-red-400 mb-3">{error}</p>}
      {!data && !error && <p className="text-sm text-gray-500">Loading…</p>}

      {strip && <ForecastStrip months={strip} thisMonth={thisMonth} report={report} onOpen={setOpen} />}
      {open && <ForecastMonthDialog view={open} onView={setOpen} onClose={() => setOpen(null)} propertyId={pid === 'all' ? undefined : pid} report={report} />}

      {data && year <= thisYear && (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-5">
          {(['rent', 'operating', 'noi', 'debt', 'cash'] as const).map(k => {
            const r = byKey[k]; const f = ytd(r, totals);
            return (
              <div key={k} className="rounded-xl px-4 py-3" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
                <p className="text-xs text-gray-500">{r.label} · {ytdLabel}</p>
                <p className={`text-xl font-semibold tabular-nums mt-0.5 ${tone(r, f)}`}>{fmtMoney(f.actual)}</p>
                <p className={`text-[11px] tabular-nums ${behind(r, f) ? 'text-amber-500/80' : 'text-gray-500'}`}>expected {fmtMoney(f.expected)}</p>
              </div>
            );
          })}
        </div>
      )}

      {data && (
        <section className="rounded-xl overflow-hidden mb-6" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
          <div className="overflow-x-auto">
            <table className="text-xs w-full table-fixed whitespace-nowrap" style={{ minWidth: 1320 }}>
              <colgroup><col style={{ width: 170 }} />{data.months.map(m => <col key={m} />)}<col style={{ width: 96 }} /><col style={{ width: 96 }} /></colgroup>
              <thead>
                <tr className="text-gray-500">
                  <th className="text-left font-medium px-3 py-2 sticky left-0 z-10" style={{ background: '#1e1e1e' }}>{pid === 'all' ? 'All properties' : shown[0]?.name}</th>
                  {data.months.map((m, i) => <th key={m} className="text-right font-medium px-2 py-2" style={m === thisMonth ? { color: '#F5A623' } : undefined}>{MONTHS[i]}</th>)}
                  <th className="text-right font-medium px-2 py-2">{ytdLabel}</th>
                  <th className="text-right font-medium px-3 py-2" title="What happened through last month, and what this month and the rest are likely to come to; at the rent roll and every cost as expected, under it">Year likely</th>
                </tr>
              </thead>
              <tbody>
                {table.map(r => {
                  const y = ytd(r, totals), whole = wholeYear(r, totals);
                  const view = (m: string): ForecastView | null => r.key === 'rent' ? (m >= thisMonth ? { month: m, what: 'rent' } : null)
                    : r.key === 'operating' ? { month: m, what: 'costs' }
                    : r.kind === 'cost' ? { month: m, what: 'costs', type: r.key === 'debt' ? 'DEBT_SERVICE' : r.key === 'capital' ? 'CAPITAL' : r.key as CostType } : null;
                  return (
                    <tr key={r.key} className={`border-t ${r.strong ? 'border-white/10' : 'border-white/5'}`}>
                      <td className={`px-3 py-2 sticky left-0 z-10 ${r.strong ? 'text-white font-semibold' : 'text-gray-300 pl-6'}`} style={{ background: '#1e1e1e' }}>{r.label}</td>
                      {data.months.map(m => {
                        const f = r.per(totals[m]);
                        const v = f.actual || f.expected || f.outlook ? view(m) : null;
                        // This month: what is in so far, and under it what it is likely to come to.
                        const cell = m > thisMonth
                          ? <><div className={`italic ${r.strong ? 'text-gray-300' : 'text-gray-500'}`}>{f.outlook ? k0(f.outlook) : '·'}</div>{r.key === 'rent' && f.expected ? <div className="text-[10px] text-gray-600">of {k0(f.expected)}</div> : null}</>
                          : <><div className={`${tone(r, f)} ${r.strong ? 'font-semibold' : ''}`}>{f.actual || f.expected ? k0(f.actual) : '·'}</div>
                              {m === thisMonth ? <div className="text-[10px] text-gray-400 italic">{f.outlook ? `likely ${k0(f.outlook)}` : ''}</div> : <div className={`text-[10px] ${expCls(r, f)}`}>{f.expected ? k0(f.expected) : ''}</div>}</>;
                        return (
                          <td key={m} className="px-0.5 py-0.5 text-right tabular-nums align-top">
                            {v ? <button className="w-full text-right rounded px-1.5 py-1 hover:bg-white/5" onClick={() => setOpen(v)} title="What is behind it">{cell}</button> : <div className="px-1.5 py-1">{cell}</div>}
                          </td>
                        );
                      })}
                      <td className="px-2 py-1.5 text-right tabular-nums align-top">
                        <div className={`${tone(r, y)} font-semibold`}>{k0(y.actual)}</div>
                        <div className={`text-[10px] ${expCls(r, y)}`}>{k0(y.expected)}</div>
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums align-top">
                        <div className="text-gray-300">{k0(whole.likely)}</div>
                        <div className="text-[10px] text-gray-600">{k0(whole.expected)}</div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="px-4 py-2 text-[11px] text-gray-500 border-t border-white/5">
            Expected is automatic: the rent roll; each bill's same month last year moved by how its bills run lately, or its average bill; loan and policy schedules; tax as billed; repairs at their monthly average. From this month on, rent is what the tenants are likely to pay. Click a figure to see what is behind it.
          </p>
        </section>
      )}

      {data && pid === 'all' && shown.length > 1 && (
        <section className="rounded-xl overflow-hidden" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
          <div className="px-4 py-3 border-b border-white/5 font-semibold text-white">By property · {ytdLabel}</div>
          <div className="overflow-x-auto">
            <table className="text-xs w-full whitespace-nowrap" style={{ minWidth: 760 }}>
              <thead>
                <tr className="text-gray-500">
                  <th className="text-left font-medium px-3 py-2">Property</th>
                  {(['rent', 'operating', 'noi', 'debt', 'cash'] as const).map(k => <th key={k} className="text-right font-medium px-3 py-2">{byKey[k].label}</th>)}
                </tr>
              </thead>
              <tbody>
                {shown.filter(p => !p.sold).map(p => {
                  const months = Object.fromEntries(data.months.map(m => [m, sumMonth([p], m)]));
                  return (
                    <tr key={p.id} className="border-t border-white/5 hover:bg-white/[0.02]">
                      <td className="px-3 py-2"><button onClick={() => setPid(p.id)} className="text-gray-100 hover:text-amber-400 font-medium text-left">{p.name}</button></td>
                      {(['rent', 'operating', 'noi', 'debt', 'cash'] as const).map(k => {
                        const f = ytd(byKey[k], months);
                        return (
                          <td key={k} className="px-3 py-1.5 text-right tabular-nums">
                            <div className={tone(byKey[k], f)}>{k0(f.actual)}</div>
                            <div className={`text-[10px] ${expCls(byKey[k], f)}`}>{k0(f.expected)}</div>
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
