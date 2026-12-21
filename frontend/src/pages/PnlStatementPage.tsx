import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  getPnlStatement, savePnlPicks, getPnlFile, getProperties,
  type PnlBasis, type PnlPicks, type PnlStatementView, type PnlLineView, type PnlSectionView,
} from '../api/client';
import type { Property } from '../types';
import { fmtMoney } from '../lib/money';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';
import { openFetched, shareFile } from '../lib/native';
import { usePhone } from '../ios';
import BackLink from '../components/ui/BackLink';

/**
 * One property's profit and loss (operating) statement (backend services/pnlStatement.ts): income and expenses from
 * Sollux's records for the months picked, on the cash or billed basis, with what the owner leaves out — a whole line
 * (an account, a space's rent, an expense), a kind of charge on a bill account's bills (a hauler's contamination
 * charge), every late fee and penalty at once — and the utilities tenants pay back counted as income, taken off the
 * utilities or left out; debt service and capital only when asked for. The choices are kept for the property, so it
 * opens the way it was left; PDF and CSV are the same statement.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(2, 4)}`;
const shift = (m: string, by: number) => { const [y, mo] = m.split('-').map(Number); const t = y * 12 + mo - 1 + by; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`; };
const thisMonth = () => new Date().toISOString().slice(0, 7);
type Preset = 'ytd' | 'last-year' | 't12' | 'custom';
function presetRange(p: Preset): { from: string; to: string } {
  const now = thisMonth(), y = Number(now.slice(0, 4));
  if (p === 'last-year') return { from: `${y - 1}-01`, to: `${y - 1}-12` };
  if (p === 't12') return { from: shift(now, -12), to: shift(now, -1) };
  return { from: `${y}-01`, to: now };
}
const PREFS = 'sollux:pnl-statement';
const loadPrefs = (): { preset: Preset; basis: PnlBasis; months: boolean } => {
  try { return { preset: 'ytd', basis: 'paid', months: false, ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') }; } catch { return { preset: 'ytd', basis: 'paid', months: false }; }
};
const LEFT_OUT: Record<string, string> = {
  owner: 'left out', 'debt-service': 'debt service left out', capital: 'capital left out', reimbursements: '', escrow: 'in the loan payment',
};

export default function PnlStatementPage() {
  const { propertyId } = useParams<{ propertyId?: string }>();
  const navigate = useNavigate();
  const phone = usePhone();
  const [properties, setProperties] = useState<Property[]>([]);
  const prefs0 = useMemo(loadPrefs, []);
  const [preset, setPreset] = useState<Preset>(prefs0.preset);
  const [range, setRange] = useState(() => presetRange(prefs0.preset === 'custom' ? 'ytd' : prefs0.preset));
  const [basis, setBasis] = useState<PnlBasis>(prefs0.basis);
  const [showMonths, setShowMonths] = useState(prefs0.months);
  const [s, setS] = useState<PnlStatementView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => { getProperties().then(ps => setProperties(ps.filter(p => p.status !== 'SOLD'))).catch(() => {}); }, []);
  useEffect(() => { try { localStorage.setItem(PREFS, JSON.stringify({ preset, basis, months: showMonths })); } catch { /* private window */ } }, [preset, basis, showMonths]);

  const load = useCallback(async () => {
    if (!propertyId) return;
    const n = ++seq.current;
    try {
      const r = await getPnlStatement(propertyId, { ...range, basis });
      if (n === seq.current) { setS(r); setErr(null); }
    } catch (x) { if (n === seq.current) setErr(describeApiError(x, 'Could not make the statement.')); }
  }, [propertyId, range, basis]);
  useEffect(() => { setS(null); void load(); }, [load]);
  useDataRefresh(() => { void load(); });

  async function pick(next: PnlPicks) {
    if (!propertyId || !s) return;
    setS({ ...s, picks: next });
    try { await savePnlPicks(propertyId, next); await load(); }
    catch (x) { setErr(describeApiError(x, 'Could not save that choice.')); }
  }
  const toggleLine = (key: string) => s && pick({ ...s.picks, off: s.picks.off.includes(key) ? s.picks.off.filter(k => k !== key) : [...s.picks.off, key] });
  const toggleCharge = (line: string, key: string) => {
    if (!s) return;
    const cur = s.picks.charges[line] ?? [];
    pick({ ...s.picks, charges: { ...s.picks.charges, [line]: cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key] } });
  };

  async function file(format: 'pdf' | 'csv') {
    if (!propertyId || !s) return;
    setBusy(format);
    try { await shareFile(await getPnlFile(propertyId, format, { ...range, basis }), `P&L ${s.property.name} ${range.from}${range.to !== range.from ? ` to ${range.to}` : ''}.${format}`); }
    catch { alert('Could not make the file. Try again.'); }
    finally { setBusy(null); }
  }

  // Every late fee and penalty on the statement, whether left out or not.
  const fees = useMemo(() => {
    if (!s) return { total: 0, lines: 0 };
    let total = 0, lines = 0;
    // Only on what the statement counts (a loan's late fee only with debt service in).
    for (const sec of s.sections.filter(x => x.included || x.key === 'REIMBURSEMENTS')) for (const l of sec.lines) {
      const f = (l.charges ?? []).filter(c => c.fee).reduce((t, c) => t + c.total, 0);
      if (f > 0.004) { total += f; lines++; }
    }
    return { total, lines };
  }, [s]);
  const sectionTotal = (key: string) => s?.sections.find(x => x.key === key)?.lines.reduce((t, l) => t + (l.leftOutBy === 'owner' ? 0 : l.amount), 0) ?? 0;

  const cols = showMonths && !phone && s ? s.months : [];
  const cell = 'py-1.5 px-2 text-right whitespace-nowrap tabular-nums';

  const lineRow = (sec: PnlSectionView, l: PnlLineView) => {
    // Paid-back utilities taken off the utilities are counted there, not struck out here.
    const off = !l.included && !(l.leftOutBy === 'reimbursements' && s!.picks.reimbursements === 'offset');
    const hasCharges = (l.charges?.length ?? 0) > 0;
    return [
      <tr key={l.key} className="border-b border-white/5 hover:bg-white/[0.02]">
        <td className="py-1.5 pl-2 pr-2">
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-0.5" checked={!s!.picks.off.includes(l.key)} onChange={() => toggleLine(l.key)}
              disabled={l.leftOutBy === 'debt-service' || l.leftOutBy === 'capital' || l.leftOutBy === 'escrow' || (l.leftOutBy === 'reimbursements' && s!.picks.reimbursements === 'exclude')} />
            <span className={off ? 'text-gray-600 line-through' : 'text-gray-200'}>
              {l.link ? <Link to={l.link} className="hover:text-amber-400" onClick={e => e.stopPropagation()}>{l.label}</Link> : l.label}
              {l.sub && <span className="text-gray-500 no-underline"> · {l.sub}</span>}
              {off && l.leftOutBy && LEFT_OUT[l.leftOutBy] && <span className="text-[10px] text-gray-500 ml-1.5 no-underline">({LEFT_OUT[l.leftOutBy]})</span>}
            </span>
          </label>
          {hasCharges && (
            <button onClick={() => setOpen(o => ({ ...o, [l.key]: !o[l.key] }))} className="ml-6 text-[11px] text-gray-500 hover:text-amber-400">
              {open[l.key] ? '▾' : '▸'} {l.charges!.length} kind{l.charges!.length > 1 ? 's' : ''} of charge{l.chargesOff > 0.004 ? ` · ${fmtMoney(l.chargesOff)} left out` : ''}
            </button>
          )}
        </td>
        {cols.map(m => <td key={m} className={`${cell} ${off ? 'text-gray-600' : 'text-gray-400'}`}>{l.counted[m] ? fmtMoney(l.counted[m]) : '—'}</td>)}
        <td className={`${cell} ${off ? 'text-gray-600 line-through' : sec.kind === 'income' ? 'text-emerald-400' : 'text-gray-200'}`}>{fmtMoney(l.amount)}</td>
      </tr>,
      hasCharges && open[l.key] ? (
        <tr key={`${l.key}:charges`}>
          <td colSpan={cols.length + 2} className="pb-2 pl-9 pr-2">
            <div className="rounded-lg p-2 space-y-1 text-xs" style={{ background: 'rgba(255,255,255,0.03)' }}>
              <p className="text-gray-500">What its bills charged in these months — untick one to leave it out (the rest of the bill stays):</p>
              {l.charges!.map(c => {
                const byAll = c.fee && s!.picks.noFees;
                // From the picks, so a tick answers at once (the figures follow when the statement reloads).
                const isOff = byAll || (s!.picks.charges[l.key] ?? []).includes(c.key);
                return (
                  <label key={c.key} className="flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={!isOff} disabled={byAll} onChange={() => toggleCharge(l.key, c.key)} />
                    <span className={isOff ? 'text-gray-600 line-through' : 'text-gray-300'}>{c.label}</span>
                    {c.fee && <span className="text-[10px] px-1.5 rounded-full bg-red-900/40 text-red-300">fee</span>}
                    <span className="text-gray-600">· {c.bills} {c.bills === 1 ? 'time' : 'times'}</span>
                    <span className="flex-1" />
                    <span className={`tabular-nums ${isOff ? 'text-gray-600 line-through' : 'text-gray-300'}`}>{fmtMoney(c.total)}</span>
                    {byAll && <span className="text-[10px] text-gray-500">(all fees left out)</span>}
                  </label>
                );
              })}
              {basis === 'paid' && <p className="text-gray-600">On the cash basis a charge left out comes off in the month it was billed.</p>}
            </div>
          </td>
        </tr>
      ) : null,
    ];
  };

  const totalRow = (label: string, months: Record<string, number>, total: number, o: { strong?: boolean; tone?: string } = {}) => (
    <tr className={o.strong ? 'border-t-2 border-white/15' : 'border-t border-white/10'}>
      <td className={`py-2 pl-2 ${o.strong ? 'text-white font-semibold' : 'text-gray-300 font-medium'}`}>{label}</td>
      {cols.map(m => <td key={m} className={`${cell} ${o.tone ?? 'text-gray-300'}`}>{fmtMoney(months[m] ?? 0)}</td>)}
      <td className={`${cell} ${o.strong ? 'font-semibold' : 'font-medium'} ${o.tone ?? 'text-white'}`}>{fmtMoney(total)}</td>
    </tr>
  );

  const sectionRows = (sec: PnlSectionView) => {
    const showSection = sec.lines.length > 0;
    if (!showSection) return null;
    return [
      <tr key={`${sec.key}:head`}><td colSpan={cols.length + 2} className="pt-4 pb-1 pl-2 text-xs uppercase tracking-wide text-gray-500">{sec.label}{!sec.included && sec.key === 'REIMBURSEMENTS' ? (s!.picks.reimbursements === 'offset' ? ' — taken off the utilities' : ' — left out') : !sec.included ? ' — left out' : ''}</td></tr>,
      ...sec.lines.flatMap(l => lineRow(sec, l)),
      ...(sec.key === 'UTILITIES' && s!.offset && s!.offset.total ? [
        <tr key="offset" className="border-b border-white/5">
          <td className="py-1.5 pl-8 text-gray-400">Less: paid back by tenants</td>
          {cols.map(m => <td key={m} className={`${cell} text-emerald-400`}>{fmtMoney(-(s!.offset!.months[m] ?? 0))}</td>)}
          <td className={`${cell} text-emerald-400`}>{fmtMoney(-s!.offset.total)}</td>
        </tr>,
      ] : []),
      sec.included ? <tr key={`${sec.key}:total`}>
        <td className="py-1.5 pl-2 text-gray-400 text-xs">Total {sec.label.toLowerCase()}</td>
        {cols.map(m => <td key={m} className={`${cell} text-gray-400 text-xs`}>{fmtMoney(sec.months[m] ?? 0)}</td>)}
        <td className={`${cell} text-gray-300 text-xs font-medium`}>{fmtMoney(sec.total)}</td>
      </tr> : null,
    ];
  };

  const propertyPicker = (
    <select value={propertyId ?? ''} onChange={e => navigate(`/pnl/${e.target.value}`, { replace: true })} className="input-dark text-sm py-1.5 px-2 max-w-[260px]">
      {!propertyId && <option value="">Pick a property…</option>}
      {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
    </select>
  );

  return (
    <div className="p-4 sm:p-6 max-w-[1400px]">
      <BackLink fallback="/finances" className="text-xs text-gray-500 hover:text-gray-300">← Back</BackLink>
      <div className="flex flex-wrap items-end justify-between gap-3 mt-2">
        <div>
          <h1 className="text-xl font-semibold text-white">Profit and loss</h1>
          <p className="text-sm text-gray-400 mt-0.5">{s ? s.property.address : 'One property’s income and operating costs, with what you leave out'}</p>
        </div>
        {s && (
          <div className="flex items-center gap-2">
            <button onClick={() => void openFetched(async () => URL.createObjectURL(await getPnlFile(propertyId!, 'pdf', { ...range, basis })))} className="btn text-xs">Print</button>
            <button onClick={() => void file('pdf')} disabled={!!busy} className="btn text-xs">{busy === 'pdf' ? 'Making…' : 'PDF'}</button>
            <button onClick={() => void file('csv')} disabled={!!busy} className="btn text-xs">{busy === 'csv' ? 'Making…' : 'CSV'}</button>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 mt-4">
        {propertyPicker}
        <select value={preset} onChange={e => { const p = e.target.value as Preset; setPreset(p); if (p !== 'custom') setRange(presetRange(p)); }} className="input-dark text-sm py-1.5 px-2">
          <option value="ytd">This year to date</option>
          <option value="last-year">Last year</option>
          <option value="t12">Last 12 months</option>
          <option value="custom">Months I pick</option>
        </select>
        {preset === 'custom' && (
          <>
            <input type="month" value={range.from} onChange={e => e.target.value && setRange(r => ({ ...r, from: e.target.value }))} className="input-dark text-sm py-1 px-2" />
            <span className="text-gray-500 text-sm">to</span>
            <input type="month" value={range.to} onChange={e => e.target.value && setRange(r => ({ ...r, to: e.target.value }))} className="input-dark text-sm py-1 px-2" />
          </>
        )}
        <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs">
          {(['paid', 'billed'] as const).map(b => (
            <button key={b} onClick={() => setBasis(b)} className={`px-3 py-1.5 ${basis === b ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-gray-200'}`}
              title={b === 'paid' ? 'Rent received and bills paid in each month (cash basis)' : 'Rent due and bills billed in each month (the rent roll and the bills)'}>
              {b === 'paid' ? 'Cash (paid)' : 'Billed'}
            </button>
          ))}
        </div>
        {!phone && <label className="flex items-center gap-1.5 text-xs text-gray-400"><input type="checkbox" checked={showMonths} onChange={e => setShowMonths(e.target.checked)} /> Show each month</label>}
      </div>

      {!propertyId && <p className="text-sm text-gray-500 mt-6">Pick a property to see its statement.</p>}
      {err && <p className="text-sm text-red-400 mt-4">{err}</p>}
      {propertyId && !s && !err && <p className="text-sm text-gray-500 mt-6">Working out the statement…</p>}

      {s && (
        <>
          {/* What it counts */}
          <div className="card p-4 mt-4 grid gap-3 md:grid-cols-2 text-sm">
            <div>
              <p className="text-xs text-gray-500 mb-1">Utilities your tenants pay back{sectionTotal('REIMBURSEMENTS') ? ` · ${fmtMoney(sectionTotal('REIMBURSEMENTS'))}` : ''}</p>
              {!s.sections.some(x => x.key === 'REIMBURSEMENTS' && x.lines.length) && <p className="text-xs text-gray-600 mb-1">None in these months — tenants here don’t pay utilities back.</p>}
              <div className="flex flex-wrap rounded-lg overflow-hidden border border-white/10 text-xs w-fit">
                {([['income', 'Count as income'], ['offset', 'Take off the utilities'], ['exclude', 'Leave out']] as const).map(([v, label]) => (
                  <button key={v} onClick={() => void pick({ ...s.picks, reimbursements: v })} className={`px-3 py-1.5 ${s.picks.reimbursements === v ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-gray-200'}`}>{label}</button>
                ))}
              </div>
            </div>
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" className="mt-1" checked={s.picks.noFees} onChange={e => void pick({ ...s.picks, noFees: e.target.checked })} />
              <span>
                <span className="text-gray-200">Leave out every late fee and penalty</span>
                <span className="block text-xs text-gray-500">{fees.total > 0.004 ? `${fmtMoney(fees.total)} on ${fees.lines} line${fees.lines > 1 ? 's' : ''}: bills’ late fees and penalties, tax penalties, loan late fees, card fees` : 'None in these months'}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" className="mt-1" checked={s.picks.debtService} onChange={e => void pick({ ...s.picks, debtService: e.target.checked })} />
              <span>
                <span className="text-gray-200">Include debt service (loan payments)</span>
                <span className="block text-xs text-gray-500">{sectionTotal('DEBT_SERVICE') ? `${fmtMoney(sectionTotal('DEBT_SERVICE'))}, below net operating income` : 'No loan on this property in these months'}</span>
              </span>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input type="checkbox" className="mt-1" checked={s.picks.capital} onChange={e => void pick({ ...s.picks, capital: e.target.checked })} />
              <span>
                <span className="text-gray-200">Include capital improvements</span>
                <span className="block text-xs text-gray-500">{sectionTotal('CAPITAL') ? `${fmtMoney(sectionTotal('CAPITAL'))}, below net operating income` : 'None in these months'}</span>
              </span>
            </label>
            {(s.picks.off.length > 0 || Object.values(s.picks.charges).some(c => c.length) || s.picks.noFees || s.picks.reimbursements !== 'income' || s.picks.debtService || s.picks.capital) && (
              <button onClick={() => void pick({ off: [], charges: {}, reimbursements: 'income', noFees: false, debtService: false, capital: false })} className="text-xs text-gray-500 hover:text-amber-400 text-left md:col-span-2">Count everything again (reset my choices)</button>
            )}
          </div>

          <div className="card mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-gray-500 border-b border-white/10">
                  <th className="text-left py-2 pl-2 font-normal">{s.property.name} · {basis === 'paid' ? 'cash basis' : 'billed basis'}</th>
                  {cols.map(m => <th key={m} className="py-2 px-2 text-right font-normal whitespace-nowrap">{monthLabel(m)}</th>)}
                  <th className="py-2 px-2 text-right font-normal">Total</th>
                </tr>
              </thead>
              <tbody>
                {s.sections.filter(x => x.kind === 'income').flatMap(sec => sectionRows(sec) ?? [])}
                {totalRow('Total income', s.totals.months.income, s.totals.income, { tone: 'text-emerald-400' })}
                {s.sections.filter(x => x.kind === 'expense' && x.key !== 'CAPITAL' && x.key !== 'DEBT_SERVICE').flatMap(sec => sectionRows(sec) ?? [])}
                {totalRow('Total operating expenses', s.totals.months.operating, s.totals.operating)}
                {totalRow('Net operating income', s.totals.months.noi, s.totals.noi, { strong: true, tone: s.totals.noi >= 0 ? 'text-emerald-400' : 'text-red-400' })}
                {s.sections.filter(x => x.key === 'CAPITAL' || x.key === 'DEBT_SERVICE').flatMap(sec => sectionRows(sec) ?? [])}
                {(s.picks.capital || s.picks.debtService) && totalRow('Net cash flow', s.totals.months.net, s.totals.net, { strong: true, tone: s.totals.net >= 0 ? 'text-emerald-400' : 'text-red-400' })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-600 mt-2">
            Untick a line to leave it out; open a bill account’s kinds of charge to leave one out of its bills. Your choices are kept for this property.
            {basis === 'paid' ? ' Cash basis: rent received and bills paid in each month.' : ' Billed basis: the rent roll and the bills by the month billed.'}
          </p>
        </>
      )}
    </div>
  );
}
