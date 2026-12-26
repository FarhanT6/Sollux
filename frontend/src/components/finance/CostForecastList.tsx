import { Link } from 'react-router-dom';
import type { CostForecast, CostType } from '../../api/client';
import { fmtDate } from '../../lib/date';
import { COST_LABEL, OPERATING_COSTS, k0, type Report } from '../../lib/forecast';

/**
 * What each cost is expected to be in a month, how that was worked out (backend lib/costForecast.ts), what it has
 * usually been over the last twelve months, and how close the expected has been to what was charged, by type.
 */
export default function CostForecastList({ costs, month, thisMonth, only, names, report }: {
  costs: CostForecast[]; month: string; thisMonth: string; only?: CostType | null;
  /** The property's name for each row, when more than one is shown. */
  names?: Map<string, string>; report?: Report | null;
}) {
  const types: CostType[] = only ? [only] : [...OPERATING_COSTS.map(t => t.key), 'DEBT_SERVICE', 'CAPITAL'];
  const ahead = month > thisMonth;
  const shown = types.map(type => ({
    type,
    rows: costs.filter(c => c.type === type && (c.months[month].outlook || c.months[month].expected || c.months[month].charged)).sort((a, b) => b.months[month].outlook - a.months[month].outlook),
    // On file, but with nothing in this month: a quarterly bill, a tax bill due in another month.
    quiet: costs.filter(c => c.type === type && c.usual && !(c.months[month].outlook || c.months[month].expected || c.months[month].charged)),
  })).filter(g => g.rows.length || (only && g.quiet.length));
  if (!shown.length) return <p className="text-sm text-gray-500 py-6 text-center">No {only ? COST_LABEL[only].toLowerCase() : 'costs'} expected in {fmtDate(`${month}-01`, 'MMMM yyyy')}.</p>;

  return (
    <div className="space-y-5">
      {shown.map(g => {
        const total = (k: 'outlook' | 'expected') => g.rows.reduce((s, c) => s + c.months[month][k], 0);
        const acc = report?.byType.find(x => x.type === g.type);
        return (
          <section key={g.type}>
            <div className="flex items-baseline justify-between gap-3 pb-1.5 border-b border-white/10">
              <p className="text-xs font-semibold text-gray-200">{COST_LABEL[g.type]}</p>
              <p className="text-xs tabular-nums text-gray-200 font-medium whitespace-nowrap">{k0(total('outlook'))}{!ahead && Math.abs(total('expected') - total('outlook')) > 1 ? <span className="text-gray-500 font-normal"> · {k0(total('expected'))} expected</span> : null}</p>
            </div>
            {acc && <p className="text-[11px] text-gray-500 pt-1.5">The last six months: {k0(acc.actual)} a month charged, {k0(acc.expected)} expected; off by {k0(acc.miss)} in the average month.</p>}
            <ul>
              {g.rows.map(c => <Row key={c.key} c={c} month={month} ahead={ahead} thisMonth={thisMonth} name={names?.get(c.propertyId)} />)}
            </ul>
            {only && g.quiet.length > 0 && (
              <details className="pt-2">
                <summary className="text-[11px] text-gray-500 cursor-pointer hover:text-gray-300">{g.quiet.length} with nothing in {fmtDate(`${month}-01`, 'MMMM')}</summary>
                <ul>{g.quiet.map(c => <Row key={c.key} c={c} month={month} ahead={ahead} thisMonth={thisMonth} name={names?.get(c.propertyId)} />)}</ul>
              </details>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Row({ c, month, ahead, thisMonth, name }: { c: CostForecast; month: string; ahead: boolean; thisMonth: string; name?: string }) {
  const m = c.months[month], u = c.usual;
  const usual = !u ? null : u.high - u.low < 1 ? `${k0(u.typical)} each time` : `${k0(u.low)} to ${k0(u.high)}, usually ${k0(u.typical)}`;
  return (
    <li className="py-2.5 border-b border-white/5 flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm">
          {c.link ? <Link to={c.link} className="text-gray-100 hover:text-amber-400 font-medium">{c.label}</Link> : <span className="text-gray-100 font-medium">{c.label}</span>}
          <span className="text-xs text-gray-500">{[name, c.sub].filter(Boolean).map(x => ` · ${x}`).join('')}</span>
        </p>
        <p className="text-xs text-gray-400 mt-0.5">{!ahead && m.charged ? <>Expected {k0(m.expected)}: {m.how}</> : m.how}</p>
        {usual && <p className="text-[11px] text-gray-500 mt-0.5">Last 12 months: {usual}{c.source === 'expense' ? ' a month' : ''}</p>}
      </div>
      <div className="text-right shrink-0">
        <p className="text-sm tabular-nums font-semibold text-gray-100">{k0(ahead ? m.outlook : m.charged || m.outlook)}</p>
        <p className="text-[11px] text-gray-500">{!m.charged ? (month < thisMonth ? 'not charged' : m.outlook ? 'expected' : '') : ahead ? 'on file' : 'charged'}</p>
      </div>
    </li>
  );
}
