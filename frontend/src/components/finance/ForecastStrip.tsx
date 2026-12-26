import { useState } from 'react';
import type { OverviewMonth } from '../../api/client';
import { fmtDate } from '../../lib/date';
import { COST_LABEL, k0, monthOutlook, type Report } from '../../lib/forecast';
import type { ForecastView } from './ForecastMonthDialog';

/**
 * What to expect: this month and next, with rent at what the tenants are likely to pay rather than the rent roll,
 * and how far off the same forecast would have been over the last six months.
 */
export default function ForecastStrip({ months, thisMonth, report, onOpen }: {
  months: { month: string; figures: OverviewMonth }[]; thisMonth: string; report: Report | null; onOpen: (v: ForecastView) => void;
}) {
  const [showReport, setShowReport] = useState(false);
  return (
    <section className="rounded-xl mb-5" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
      <div className="px-4 pt-3 pb-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-sm font-semibold text-white">What to expect</h2>
        <p className="text-xs text-gray-500">Rent is what each tenant is likely to pay, from how they have been paying. Click a figure to see what is behind it.</p>
      </div>
      <div className="grid md:grid-cols-2">
        {months.map(({ month, figures }, i) => <Month key={month} month={month} f={figures} now={month === thisMonth} second={i > 0} give={report?.noiMiss ?? null} onOpen={onOpen} />)}
      </div>
      {report && (
        <div className="px-4 py-2.5 border-t border-white/5 text-xs text-gray-400">
          <p>
            Over the last {report.rows.length === 1 ? 'month' : `${report.rows.length} months`}, this rent forecast would have been off by <span className="text-gray-200 font-medium tabular-nums">{k0(report.rentMiss)}</span> in the average month; the rent roll, by <span className="text-gray-200 font-medium tabular-nums">{k0(report.rollMiss)}</span>. Operating costs: <span className="text-gray-200 font-medium tabular-nums">{k0(report.costMiss)}</span>.{' '}
            <button className="text-amber-400 hover:text-amber-300" onClick={() => setShowReport(s => !s)} aria-expanded={showReport}>{showReport ? 'Hide the months' : 'Month by month'}</button>
          </p>
          {showReport && <ReportTable report={report} />}
        </div>
      )}
    </section>
  );
}

function Month({ month, f, now, second, give, onOpen }: { month: string; f: OverviewMonth; now: boolean; second: boolean; give: number | null; onOpen: (v: ForecastView) => void }) {
  const o = monthOutlook(f);
  const line = 'w-full flex items-baseline justify-between gap-3 py-1 text-left';
  const sign = (v: number) => (v < 0 ? 'text-red-400' : 'text-emerald-400');
  return (
    <div className={`px-4 py-3 ${second ? 'border-t md:border-t-0 md:border-l border-white/5' : ''}`}>
      <p className="text-xs text-gray-500 mb-1">{fmtDate(`${month}-01`, 'MMMM yyyy')}{now ? ' · this month' : ''}</p>
      <button className={`${line} group`} onClick={() => onOpen({ month, what: 'rent' })}>
        <span className="text-sm text-gray-300 group-hover:text-white">Rent likely <span className="text-xs text-gray-500">of {k0(o.roll)}{now && o.received > 0.5 ? ` · ${k0(o.received)} in` : ''}</span></span>
        <span className="text-lg font-semibold tabular-nums text-emerald-400">{k0(o.rent)} <span className="text-gray-500 text-sm font-normal" aria-hidden="true">›</span></span>
      </button>
      <button className={`${line} group`} onClick={() => onOpen({ month, what: 'costs' })}>
        <span className="text-sm text-gray-300 group-hover:text-white">Operating costs</span>
        <span className="text-sm tabular-nums text-red-400">{k0(o.operating)} <span className="text-gray-500" aria-hidden="true">›</span></span>
      </button>
      <div className={`${line} border-t border-white/5`}>
        <span className="text-sm text-gray-200 font-medium">NOI {give != null && <span className="text-xs text-gray-500 font-normal">give or take {k0(give)}</span>}</span>
        <span className={`text-sm font-semibold tabular-nums ${sign(o.noi)}`}>{k0(o.noi)}</span>
      </div>
      <div className={line}><span className="text-sm text-gray-300">Loans</span><span className="text-sm tabular-nums text-red-400">{k0(o.loans)}</span></div>
      <div className={line}><span className="text-sm text-gray-200 font-medium">Left after loans</span><span className={`text-sm font-semibold tabular-nums ${sign(o.cash)}`}>{k0(o.cash)}</span></div>
    </div>
  );
}

function ReportTable({ report }: { report: Report }) {
  const off = (a: number, b: number) => { const d = a - b; return Math.abs(d) < 0.5 ? '0' : `${d > 0 ? '+' : ''}${k0(d)}`; };
  const th = 'text-right font-medium px-2 py-1.5';
  const td = 'text-right px-2 py-1.5 tabular-nums';
  return (
    <div className="mt-2 space-y-3">
      <div className="overflow-x-auto">
        <table className="w-full text-xs whitespace-nowrap" style={{ minWidth: 640 }}>
          <thead><tr className="text-gray-500">
            <th className="text-left font-medium py-1.5 pr-2">Month</th><th className={th}>Rent forecast</th><th className={th}>Came in</th><th className={th}>Off by</th><th className={th}>Rent roll off by</th>
            <th className={th}>Costs expected</th><th className={th}>Charged</th><th className={th}>NOI off by</th>
          </tr></thead>
          <tbody>
            {report.rows.map(r => (
              <tr key={r.month} className="border-t border-white/5 text-gray-300">
                <td className="py-1.5 pr-2">{fmtDate(`${r.month}-01`, 'MMM yyyy')}</td>
                <td className={td}>{k0(r.forecast)}</td><td className={td}>{k0(r.actual)}</td><td className={`${td} text-gray-100 font-medium`}>{off(r.forecast, r.actual)}</td><td className={`${td} text-gray-500`}>{off(r.roll, r.actual)}</td>
                <td className={td}>{k0(r.costExpected)}</td><td className={td}>{k0(r.costActual)}</td><td className={`${td} text-gray-100 font-medium`}>{off(r.noiForecast, r.noiActual)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-gray-500">Each month as it would have been forecast on its 1st, from what was on record by then. + means more was forecast than happened. Rent counts in the month it was received, so a payment made a few days early or late moves between two months.</p>
      {report.byType.length > 0 && (
        <p className="text-[11px] text-gray-500">Costs off by, in the average month: {report.byType.map((t, i) => <span key={t.type}>{i ? ', ' : ''}{t.type === 'HOA' ? 'HOA' : COST_LABEL[t.type].toLowerCase()} <span className="text-gray-300 tabular-nums">{k0(t.miss)}</span> ({t.actual >= 1 ? `of ${k0(t.actual)}` : 'nothing charged'})</span>)}.</p>
      )}
    </div>
  );
}
