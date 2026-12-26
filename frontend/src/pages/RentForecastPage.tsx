import { useCallback, useEffect, useMemo, useState } from 'react';
import { getForecast, type Forecast } from '../api/client';
import RentForecastList from '../components/finance/RentForecastList';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';
import { addMonthsIso, fmtDate, todayISO } from '../lib/date';
import { k0, reportFor } from '../lib/forecast';
import { fmtMoney } from '../lib/money';

/** Tenants & rent → Forecast: what each tenant is likely to pay this month and the next two, and why. The same figures as the P&L overview. */
export default function RentForecastPage() {
  const from = todayISO().slice(0, 7);
  const months = useMemo(() => [0, 1, 2].map(k => addMonthsIso(`${from}-01`, k).slice(0, 7)), [from]);
  const [month, setMonth] = useState(from);
  const [pid, setPid] = useState('all');
  const [data, setData] = useState<Forecast | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try { setData(await getForecast(from, { count: 3, report: true })); setErr(''); }
    catch (e) { setErr(describeApiError(e, 'Could not load the forecast.')); }
  }, [from]);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);

  const report = useMemo(() => (data ? reportFor(data, new Set(pid === 'all' ? data.properties.map(p => p.id) : [pid])) : null), [data, pid]);
  if (err && !data) return <p className="text-sm text-red-400">{err}</p>;
  if (!data) return <p className="text-sm text-gray-500">Loading…</p>;

  const tenants = data.tenants.filter(t => pid === 'all' || t.propertyId === pid);
  const sum = (m: string, k: 'likely' | 'due' | 'received' | 'back') => tenants.reduce((s, t) => s + (t.months[m]?.[k] ?? 0), 0);
  const withTenants = data.properties.filter(p => data.tenants.some(t => t.propertyId === p.id));
  return (
    <div className="max-w-4xl">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4">
        {months.map(m => (
          <button key={m} onClick={() => setMonth(m)} aria-pressed={m === month} className={`text-left rounded-xl px-4 py-3 border ${m === month ? 'border-amber-500' : 'border-white/10 hover:border-white/20'}`} style={{ background: '#1e1e1e' }}>
            <p className="text-xs text-gray-500">{fmtDate(`${m}-01`, 'MMMM yyyy')}{m === from ? ' · this month' : ''}</p>
            <p className="text-xl font-semibold tabular-nums text-emerald-400 mt-0.5">{fmtMoney(sum(m, 'likely'))}</p>
            <p className="text-[11px] tabular-nums text-gray-500">likely of {k0(sum(m, 'due'))} rent roll{m === from ? ` · ${k0(sum(m, 'received'))} in` : ''}{sum(m, 'back') > 0.5 ? ` · ${k0(sum(m, 'back'))} of it back rent` : ''}</p>
          </button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3 mb-4">
        {withTenants.length > 1 && (
          <select className="input-dark text-sm" value={pid} onChange={e => setPid(e.target.value)} aria-label="Property">
            <option value="all">All properties</option>
            {withTenants.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        {report && <p className="text-xs text-gray-500">Over the last {report.rows.length === 1 ? 'month' : `${report.rows.length} months`} this would have been off by <span className="text-gray-300 tabular-nums">{k0(report.rentMiss)}</span> in the average month; the rent roll, by <span className="text-gray-300 tabular-nums">{k0(report.rollMiss)}</span>.</p>}
      </div>
      {err && <p className="text-sm text-red-400 mb-3">{err}</p>}
      <RentForecastList tenants={tenants} month={month} showProperty={pid === 'all'} onSaved={() => void load()} />
    </div>
  );
}
