import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ResponsiveContainer, AreaChart, Area, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip } from 'recharts';
import { getPriceChanges, getProperties, type PriceSeries, type PriceKind } from '../api/client';
import { PageHeader, EmptyState } from '../components/ui';
import { usePhone, Screen } from '../ios';
import { fmtMoney } from '../lib/money';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';

/**
 * Price changes (Money → Price changes, services/priceChanges.ts): what each thing costs — and what each unit
 * rents for — drawn over time, one small chart each: rent by month, every bill by month (its own charge, not
 * what it carried in), insurance and property tax by year. Each leads with how much it moved and against what.
 *
 * One series per chart, so no legend: the card's title names it. The mark is the accent's chart step
 * (`.price-chart` --pc-mark: a darker amber on the dark cards, the light theme's terracotta), validated for both.
 * Every value is also in Show figures (the table view); the hover only adds to it.
 */

const KINDS: { key: PriceKind; label: string; blurb: string }[] = [
  { key: 'rent', label: 'Rent', blurb: 'What each unit rents for, month by month.' },
  { key: 'bill', label: 'Bills', blurb: 'Each bill’s own charge, month by month — late fees and past due left out.' },
  { key: 'insurance', label: 'Insurance', blurb: 'What each property’s insurance cost each year.' },
  { key: 'tax', label: 'Property tax', blurb: 'Each tax year’s bill.' },
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "2026-05" → "May 26"; a year or tax year as it is. */
const atLabel = (at: string, long = false) => {
  const m = /^(\d{4})-(\d{2})$/.exec(at);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${long ? m[1] : `’${m[1].slice(2)}`}` : at;
};
/** Axis ticks: in full under $10,000 ($2,575), compact above it ($12K, $12.5K). */
const tick = (v: number) => (Math.abs(v) >= 10_000 ? `$${(v / 1000).toFixed(1).replace(/\.0$/, '')}K` : `$${Math.round(v).toLocaleString('en-US')}`);

/**
 * The y-axis's range and its few clean ticks: from zero for bills and yearly prices, around the values for rent
 * (a flat rent gets a little room above and below, so its ticks are not one number repeated).
 */
function scaleOf(values: number[], fromZero: boolean, count = 4): { domain: [number, number]; ticks: number[] } {
  let lo = Math.min(...values), hi = Math.max(...values);
  if (fromZero) lo = 0;
  else if (hi - lo < hi * 0.02) { const pad = Math.max(hi * 0.04, 10); lo -= pad; hi += pad; }
  if (hi <= lo) hi = lo + 1;
  const raw = (hi - lo) / (count - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) ?? 10 * mag;
  const start = Math.floor(lo / step) * step, end = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return { domain: [start, end], ticks };
}

export default function PriceChangesPage() {
  const phone = usePhone();
  const [propertyId, setPropertyId] = useState('');
  const [kind, setKind] = useState<PriceKind | 'all'>('all');
  const [figures, setFigures] = useState(false);
  const [series, setSeries] = useState<PriceSeries[] | null>(null);
  const [properties, setProperties] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    getProperties().then(ps => setProperties(ps.map((p: any) => ({ id: p.id, name: p.nickname || p.address })))).catch(() => {});
  }, []);
  useEffect(() => {
    let live = true;
    setLoading(true);
    getPriceChanges(propertyId || undefined)
      .then(r => { if (live) { setSeries(r.series); setError(''); } })
      .catch(e => { if (live) setError(describeApiError(e, 'Could not load price changes.')); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [propertyId]);
  useDataRefresh(() => { getPriceChanges(propertyId || undefined).then(r => setSeries(r.series)).catch(() => {}); });

  const groups = useMemo(() => KINDS
    .filter(k => kind === 'all' || k.key === kind)
    .map(k => ({ ...k, items: (series ?? []).filter(s => s.kind === k.key) }))
    .filter(g => g.items.length), [series, kind]);

  const body = (
    <div className={phone ? 'px-4 pb-8' : 'px-6 pb-10'}>
      {/* One row of filters above everything they scope. */}
      <div className="flex flex-wrap items-center gap-2 mb-5">
        <select className="input-dark text-sm" value={propertyId} onChange={e => setPropertyId(e.target.value)} aria-label="Property">
          <option value="">All properties</option>
          {properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {phone ? (
          <select className="input-dark text-sm" value={kind} onChange={e => setKind(e.target.value as PriceKind | 'all')} aria-label="What to show">
            <option value="all">Everything</option>
            {KINDS.map(k => <option key={k.key} value={k.key}>{k.label}</option>)}
          </select>
        ) : <div className="inline-flex rounded-lg p-0.5" style={{ background: 'rgba(255,255,255,0.05)' }} role="group" aria-label="What to show">
          {([{ key: 'all', label: 'Everything' }, ...KINDS] as { key: PriceKind | 'all'; label: string }[]).map(k => (
            <button key={k.key} onClick={() => setKind(k.key)} aria-pressed={kind === k.key}
              className={`text-xs px-3 py-1.5 rounded-md ${kind === k.key ? 'bg-white/10 text-white font-medium' : 'text-gray-400 hover:text-gray-200'}`}>
              {k.label}
            </button>
          ))}
        </div>}
        <button onClick={() => setFigures(f => !f)} aria-pressed={figures} className="text-xs px-3 py-1.5 rounded-md text-gray-400 hover:text-gray-200 ml-auto">
          {figures ? 'Show charts' : 'Show figures'}
        </button>
      </div>

      {error && <p className="text-sm text-red-400 mb-4">{error}</p>}
      {series && !groups.length && !error && (
        <EmptyState title="No price history yet" body="Charts appear once there are two or more bills on an account, two months of a lease, or two years of insurance or property tax." />
      )}
      {/* While a new property loads, the charts stay, dimmed — no flash. */}
      <div style={{ opacity: loading && series ? 0.5 : 1, transition: 'opacity 150ms' }}>
        {groups.map(g => (
          <section key={g.key} className="mb-8">
            <div className="flex items-baseline gap-3 mb-3">
              <h2 className="text-base font-semibold text-white">{g.label}</h2>
              <p className="text-xs text-gray-500">{g.blurb}</p>
            </div>
            <div className="grid gap-4 grid-cols-1 md:grid-cols-2 xl:grid-cols-3">
              {g.items.map(s => <PriceCard key={s.id} s={s} figures={figures} showProperty={!propertyId} />)}
            </div>
          </section>
        ))}
      </div>
    </div>
  );

  if (phone) return <Screen title="Price changes" back>{body}</Screen>;
  return (
    <div>
      <PageHeader title="Price changes" subtitle="How rent, every bill, insurance and property tax have moved over time" />
      <div className="pt-4">{body}</div>
    </div>
  );
}

/** Up or down, and whether that is good: a cost going up is not, rent going up is. Arrow and words, never color alone. */
function ChangeBadge({ s }: { s: PriceSeries }) {
  const c = s.change;
  if (!c || c.pct == null) return <span className="text-xs text-gray-500">Not enough history to compare</span>;
  const flat = Math.abs(c.pct) < 0.5;
  const up = c.pct > 0;
  const good = flat ? null : s.kind === 'rent' ? up : !up;
  const tone = good == null ? 'text-gray-400' : good ? 'text-green-400' : 'text-red-400';
  const words = flat ? 'No change' : `${up ? '▲ Up' : '▼ Down'} ${Math.abs(c.pct).toFixed(Math.abs(c.pct) < 10 ? 1 : 0).replace(/\.0$/, '')}%`;
  // Short under the figure; the whole comparison, with both amounts, on hover.
  const since = /^now vs (\d{4}-\d{2})$/.exec(c.basis);
  const short = s.kind === 'bill' ? 'year over year' : c.basis === 'now vs a year ago' ? 'vs a year ago' : since ? `since ${atLabel(since[1])}` : c.basis;
  return (
    <span className="text-right shrink-0" title={`${fmtMoney(c.from)} → ${fmtMoney(c.to)}: ${c.basis}`}>
      <span className={`block text-sm font-semibold whitespace-nowrap ${tone}`}>{words}</span>
      <span className="block text-[11px] text-gray-500 whitespace-nowrap">{short}</span>
    </span>
  );
}

function PriceCard({ s, figures, showProperty }: { s: PriceSeries; figures: boolean; showProperty: boolean }) {
  const last = s.points[s.points.length - 1];
  const sub = [showProperty ? s.property.name : null, s.detail].filter(Boolean).join(' · ');
  return (
    <div className="card p-4 price-chart">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div className="min-w-0">
          <Link to={s.link} className="text-sm font-medium text-white hover:underline block truncate">{s.title}</Link>
          {sub && <p className="text-xs text-gray-500 truncate">{sub}</p>}
          <p className="text-xs text-gray-400 mt-0.5">Now {fmtMoney(last.value)}{s.grain === 'year' ? ` (${last.at})` : s.kind === 'rent' ? ' a month' : ` (${atLabel(last.at, true)})`}</p>
        </div>
        <ChangeBadge s={s} />
      </div>
      {figures ? <Figures s={s} /> : <MiniChart s={s} />}
    </div>
  );
}

function ChartTip({ active, payload, s }: { active?: boolean; payload?: { payload: { at: string; value: number } }[]; s: PriceSeries }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  return (
    <div className="recharts-default-tooltip rounded-lg px-2.5 py-1.5 text-xs" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.1)' }}>
      <div className="font-semibold text-white">{fmtMoney(p.value)}</div>
      <div className="text-gray-400">{s.grain === 'month' ? atLabel(p.at, true) : p.at}</div>
    </div>
  );
}

function MiniChart({ s }: { s: PriceSeries }) {
  const data = s.points;
  const label = `${s.title}: ${data.map(p => `${s.grain === 'month' ? atLabel(p.at, true) : p.at} ${fmtMoney(p.value)}`).join(', ')}`;
  const axis = { tick: { fill: '#6b7280', fontSize: 11 }, axisLine: false, tickLine: false } as const;
  const lastIndex = data.length - 1;
  const y = scaleOf(data.map(p => p.value), s.kind !== 'rent');
  return (
    <div role="img" aria-label={label} style={{ height: 150 }}>
      <ResponsiveContainer width="100%" height="100%">
        {s.grain === 'year' ? (
          <BarChart data={data} margin={{ top: 8, right: 4, bottom: 0, left: 0 }}>
            <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
            <XAxis dataKey="at" {...axis} interval="preserveStartEnd" minTickGap={8} />
            <YAxis {...axis} width={52} tickFormatter={tick} domain={y.domain} ticks={y.ticks} />
            <Tooltip cursor={{ fill: 'rgba(255,255,255,0.04)' }} content={<ChartTip s={s} />} />
            <Bar dataKey="value" fill="var(--pc-mark)" maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
          </BarChart>
        ) : (
          <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
            <XAxis dataKey="at" {...axis} tickFormatter={v => atLabel(String(v))} interval="preserveStartEnd" minTickGap={24} />
            <YAxis {...axis} width={52} tickFormatter={tick} domain={y.domain} ticks={y.ticks} />
            <Tooltip cursor={{ stroke: 'rgba(255,255,255,0.2)', strokeWidth: 1 }} content={<ChartTip s={s} />} />
            <Area type={s.kind === 'rent' ? 'stepAfter' : 'monotone'} dataKey="value" stroke="var(--pc-mark)" strokeWidth={2} fill="var(--pc-mark)" fillOpacity={0.1}
              isAnimationActive={false} activeDot={{ r: 4, fill: 'var(--pc-mark)', stroke: 'var(--pc-surface)', strokeWidth: 2 }}
              dot={(props: { cx?: number; cy?: number; index?: number }) => props.index === lastIndex && props.cx != null && props.cy != null
                ? <circle key="end" cx={props.cx} cy={props.cy} r={4} fill="var(--pc-mark)" stroke="var(--pc-surface)" strokeWidth={2} />
                : <g key={`d${props.index}`} />} />
          </AreaChart>
        )}
      </ResponsiveContainer>
    </div>
  );
}

/** The table view: every point, newest first. */
function Figures({ s }: { s: PriceSeries }) {
  const rows = [...s.points].reverse();
  return (
    <div className="max-h-[150px] overflow-y-auto">
      <table className="w-full text-xs" style={{ fontVariantNumeric: 'tabular-nums' }}>
        <thead><tr className="text-gray-500"><th className="text-left font-normal py-1">{s.grain === 'month' ? 'Month' : 'Year'}</th><th className="text-right font-normal py-1">{s.kind === 'rent' ? 'Rent' : 'Amount'}</th></tr></thead>
        <tbody>
          {rows.map(p => (
            <tr key={p.at} className="border-t border-white/5">
              <td className="py-1 text-gray-300">{s.grain === 'month' ? atLabel(p.at, true) : p.at}</td>
              <td className="py-1 text-right text-gray-200">{fmtMoney(p.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
