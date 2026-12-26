import { useCallback, useEffect, useMemo, useState } from 'react';
import { getForecast, type CostType, type Forecast } from '../../api/client';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';
import { addMonthsIso, fmtDate } from '../../lib/date';
import { COST_LABEL, k0, type Report } from '../../lib/forecast';
import Overlay from '../ui/Overlay';
import CostForecastList from './CostForecastList';
import RentForecastList from './RentForecastList';

export type ForecastView = { month: string; what: 'rent' | 'costs'; type?: CostType | null };

/** What is behind one month's figure in the overview: each tenant's likely rent, or each cost and how it is expected. */
export default function ForecastMonthDialog({ view, onView, onClose, propertyId, report }: {
  view: ForecastView; onView: (v: ForecastView) => void; onClose: () => void; propertyId?: string; report: Report | null;
}) {
  const { month, what, type } = view;
  const [data, setData] = useState<Forecast | null>(null);
  const [err, setErr] = useState('');
  const load = useCallback(async () => {
    try { setData(await getForecast(month, { propertyId })); setErr(''); }
    catch (e) { setErr(describeApiError(e, 'Could not load the month.')); }
  }, [month, propertyId]);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);

  // The month last loaded stays up while the next one loads.
  const ready = data?.months[0] === month ? data : null;
  const names = useMemo(() => new Map((data?.properties ?? []).map(p => [p.id, p.name])), [data]);
  const past = !!data && month < data.thisMonth;
  const sum = (k: 'likely' | 'due' | 'received') => (ready?.tenants ?? []).reduce((s, t) => s + (t.months[month]?.[k] ?? 0), 0);
  const go = (by: number) => onView({ ...view, month: addMonthsIso(`${month}-01`, by).slice(0, 7) });

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={`${fmtDate(`${month}-01`, 'MMMM yyyy')} forecast`} className="w-full max-w-2xl rounded-xl flex flex-col" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)', maxHeight: '88dvh' }} onClick={e => e.stopPropagation()}>
        <div className="px-5 pt-4 pb-3 border-b border-white/10">
          <div className="flex items-center gap-1">
            <button className="px-2 py-1 text-gray-400 hover:text-white" onClick={() => go(-1)} aria-label="Month before">‹</button>
            <p className="text-base font-semibold text-white">{fmtDate(`${month}-01`, 'MMMM yyyy')}</p>
            <button className="px-2 py-1 text-gray-400 hover:text-white" onClick={() => go(1)} aria-label="Month after">›</button>
            <button onClick={onClose} className="ml-auto text-gray-500 hover:text-white px-1" aria-label="Close">✕</button>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-2">
            <div className="inline-flex rounded-lg p-0.5" style={{ background: 'rgba(255,255,255,0.05)' }}>
              {(['rent', 'costs'] as const).map(w => (
                <button key={w} onClick={() => onView({ month, what: w })} className={`text-xs px-3 py-1.5 rounded-md ${what === w ? 'bg-white/10 text-white font-medium' : 'text-gray-400 hover:text-gray-200'}`}>{w === 'rent' ? 'Rent' : 'Costs'}</button>
              ))}
            </div>
            {what === 'costs' && type && <button onClick={() => onView({ month, what: 'costs' })} className="text-xs text-amber-400 hover:text-amber-300">{COST_LABEL[type]} only · show every cost</button>}
            {what === 'rent' && ready && !past && (
              <p className="text-xs text-gray-400 tabular-nums"><span className="text-gray-100 font-semibold">{k0(sum('likely'))}</span> likely of {k0(sum('due'))} on the rent roll{sum('received') > 0.5 ? `, ${k0(sum('received'))} in so far` : ''}</p>
            )}
          </div>
        </div>
        <div className="px-5 py-4 overflow-y-auto overscroll-contain">
          {err && <p className="text-sm text-red-400">{err}</p>}
          {!ready && !err && <p className="text-sm text-gray-500">Loading…</p>}
          {ready && what === 'rent' && (past
            ? <p className="text-sm text-gray-400">{fmtDate(`${month}-01`, 'MMMM')} is over: the overview shows what came in. Go forward to this month or later for what is likely.</p>
            : <RentForecastList tenants={ready.tenants} month={month} showProperty={!propertyId} onSaved={() => void load()} />)}
          {ready && what === 'costs' && <CostForecastList costs={ready.costs} month={month} thisMonth={ready.thisMonth} only={type} names={propertyId ? undefined : names} report={report} />}
        </div>
      </div>
    </Overlay>
  );
}
