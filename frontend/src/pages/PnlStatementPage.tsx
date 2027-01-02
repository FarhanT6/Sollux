import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  getPnlStatement, savePnlPicks, getPnlFile, getProperties,
  type PnlBasis, type PnlPicks, type PnlStatementView, type PnlLineView, type PnlChargeView, type PnlSectionView, type PnlCountHow, type PnlPer,
} from '../api/client';
import type { Property } from '../types';
import { fmtMoney } from '../lib/money';
import { fmtDate } from '../lib/date';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';
import { printPdf, shareFile } from '../lib/native';
import { usePhone } from '../ios';
import BackLink from '../components/ui/BackLink';

/**
 * One property's profit and loss (operating) statement (backend services/pnlStatement.ts): income and expenses from
 * Sollux's records for the months picked, on the cash or billed basis, with what the owner leaves out — a whole line
 * (an account, a unit's rent, an expense), a kind of charge on a bill account's bills (a hauler's contamination
 * charge), every late fee and penalty at once — and the utilities tenants pay back counted as income, taken off the
 * utilities, left out, or left out with the bills they pay back; debt service and capital only when asked for.
 *
 * Each section is counted from the records, from one month (rent: that month's rent roll) or from its average month,
 * times the months shown; a line can be set by hand, lines of the owner's own added (landscaping, a one-time repair),
 * and a lender's adjustments put on (vacancy, management, reserves). The PDF and CSV are for lenders and buyers:
 * units, never tenants' names, and nothing about what was left out; plain or on the Sollux letterhead; the total, a
 * month and a year, or a column per month (a T-12). The choices are kept for the property, so it opens as it was left.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(2, 4)}`;
const monthLong = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;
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
const loadPrefs = (): { preset: Preset; basis: PnlBasis } => {
  try { return { preset: 'ytd', basis: 'paid', ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') }; } catch { return { preset: 'ytd', basis: 'paid' }; }
};
/** What a utility is in the files (they name no company). */
const UTILITY_KIND: Record<string, string> = { WATER: 'Water', SEWER: 'Sewer', TRASH: 'Trash', ELECTRIC: 'Electricity', GAS: 'Gas', SOLAR: 'Solar', INTERNET: 'Internet', PHONE: 'Phone' };
const LEFT_OUT: Record<string, string> = {
  owner: 'left out', 'debt-service': 'debt service left out', capital: 'capital left out', reimbursements: '', escrow: 'in the loan payment',
};
const SECTION_NAMES: Record<string, string> = {
  RENT: 'Rent', OTHER_INCOME: 'Other income', UTILITIES: 'Utilities', INSURANCE: 'Insurance', PROPERTY_TAX: 'Property tax', HOA: 'HOA',
  MAINTENANCE: 'Repairs and maintenance', MANAGEMENT: 'Property management', OTHER: 'Other expenses', CAPITAL: 'Capital improvements',
};
const INCOME_ADD = ['OTHER_INCOME', 'RENT'];
const EXPENSE_ADD = ['MAINTENANCE', 'UTILITIES', 'INSURANCE', 'PROPERTY_TAX', 'HOA', 'MANAGEMENT', 'OTHER', 'CAPITAL'];
const SUGGEST = ['Landscaping', 'Repairs', 'Pest control', 'Cleaning', 'Supplies', 'Pool service', 'Legal and professional fees', 'Advertising', 'Laundry', 'Parking', 'Storage'];
/** Property tax's late penalties, interest and payment fees (backend lib/pnlCoverage.ts FEE_KEY). */
const isTaxLate = (c: { key: string }) => c.key === 'late-fees-penalties';
const COUNTABLE = ['RENT', 'REIMBURSEMENTS', 'OTHER_INCOME', 'UTILITIES', 'INSURANCE', 'PROPERTY_TAX', 'HOA', 'MAINTENANCE', 'MANAGEMENT', 'OTHER'];
const seg = (on: boolean) => `px-2.5 py-1.5 ${on ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-gray-200'}`;
const newId = () => Math.random().toString(36).slice(2, 10);

/** A figure set by hand, or a line of the owner's own: the amount, a month or in all. */
function AmountEditor({ label, amount, per, onSave, onClear, onCancel, labelEditable, section, sections }: {
  label?: string; amount: number | null; per: PnlPer; onSave: (v: { amount: number; per: PnlPer; label?: string; section?: string }) => void;
  onClear?: () => void; onCancel: () => void; labelEditable?: boolean; section?: string; sections?: string[];
}) {
  const [a, setA] = useState(amount == null ? '' : String(amount));
  const [p, setP] = useState<PnlPer>(per);
  const [l, setL] = useState(label ?? '');
  const [sec, setSec] = useState(section ?? sections?.[0] ?? '');
  const n = Number(a);
  const ok = a.trim() !== '' && Number.isFinite(n) && (!labelEditable || l.trim());
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs py-1">
      {sections && (
        <select value={sec} onChange={e => setSec(e.target.value)} className="input-dark text-xs py-1 px-1.5">
          {sections.map(k => <option key={k} value={k}>{SECTION_NAMES[k] ?? k}</option>)}
        </select>
      )}
      {labelEditable && (
        <>
          <input autoFocus value={l} onChange={e => setL(e.target.value)} placeholder="What it is (e.g. Landscaping)" list="pnl-suggest" maxLength={120} className="input-dark text-xs py-1 px-2 w-48" />
          <datalist id="pnl-suggest">{SUGGEST.map(x => <option key={x} value={x} />)}</datalist>
        </>
      )}
      <span className="text-gray-500">$</span>
      <input autoFocus={!labelEditable} type="number" step="0.01" value={a} onChange={e => setA(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && ok) onSave({ amount: n, per: p, label: l.trim(), section: sec }); if (e.key === 'Escape') onCancel(); }}
        className="input-dark text-xs py-1 px-2 w-28" placeholder="0.00" />
      <div className="flex rounded-lg overflow-hidden border border-white/10">
        <button onClick={() => setP('month')} className={seg(p === 'month')}>a month</button>
        <button onClick={() => setP('total')} className={seg(p === 'total')}>in all</button>
      </div>
      <button disabled={!ok} onClick={() => onSave({ amount: n, per: p, label: l.trim(), section: sec })} className="text-amber-400 hover:text-amber-300 disabled:text-gray-600">Save</button>
      {onClear && <button onClick={onClear} className="text-gray-400 hover:text-white">Back to the records</button>}
      <button onClick={onCancel} className="text-gray-500 hover:text-white">Cancel</button>
    </div>
  );
}

/** A percent or dollar figure that saves when it is left: blank for none, 0 for a line at $0. */
function NumberPick({ value, onSave, suffix, prefix, placeholder }: { value: number | null; onSave: (v: number | null) => void; suffix?: string; prefix?: string; placeholder: string }) {
  const [v, setV] = useState(value == null ? '' : String(value));
  useEffect(() => { setV(value == null ? '' : String(value)); }, [value]);
  const commit = () => { const n = v.trim() === '' ? null : Number(v); if (n !== value && (n == null || Number.isFinite(n))) onSave(n != null && n >= 0 ? n : null); };
  return (
    <span className="inline-flex items-center gap-1">
      {prefix && <span className="text-gray-500 text-xs">{prefix}</span>}
      <input type="number" step="0.01" min="0" value={v} onChange={e => setV(e.target.value)} onBlur={commit} onKeyDown={e => { if (e.key === 'Enter') commit(); }}
        placeholder={placeholder} className="input-dark text-xs py-1 px-2 w-24" />
      {suffix && <span className="text-gray-500 text-xs">{suffix}</span>}
    </span>
  );
}

export default function PnlStatementPage() {
  const { propertyId } = useParams<{ propertyId?: string }>();
  const navigate = useNavigate();
  const phone = usePhone();
  const [properties, setProperties] = useState<Property[]>([]);
  const prefs0 = useMemo(loadPrefs, []);
  const [preset, setPreset] = useState<Preset>(prefs0.preset);
  const [range, setRange] = useState(() => presetRange(prefs0.preset === 'custom' ? 'ytd' : prefs0.preset));
  const [basis, setBasis] = useState<PnlBasis>(prefs0.basis);
  const [s, setS] = useState<PnlStatementView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState<'income' | 'expense' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const seq = useRef(0);
  // Choices are saved one at a time, the latest last: two quick ticks on a slow server could be kept in the wrong order.
  const unsaved = useRef<PnlPicks | null>(null);
  const saving = useRef<Promise<void> | null>(null);

  useEffect(() => { getProperties().then(ps => setProperties(ps.filter(p => p.status !== 'SOLD'))).catch(() => {}); }, []);
  useEffect(() => { try { localStorage.setItem(PREFS, JSON.stringify({ preset, basis })); } catch { /* private window */ } }, [preset, basis]);

  const load = useCallback(async () => {
    // The statement is made again once the choice being saved is in.
    if (!propertyId || saving.current) return;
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
    seq.current++; // a statement asked for before this choice is not shown over it
    unsaved.current = next;
    if (saving.current) return;
    let failed: string | null = null;
    saving.current = (async () => {
      try { while (unsaved.current) { const p = unsaved.current; unsaved.current = null; await savePnlPicks(propertyId, p); } }
      catch (x) { unsaved.current = null; failed = describeApiError(x, 'Could not save that choice.'); }
    })();
    await saving.current;
    saving.current = null;
    await load();
    if (failed) setErr(failed);
  }
  const toggleLine = (key: string) => s && pick({ ...s.picks, off: s.picks.off.includes(key) ? s.picks.off.filter(k => k !== key) : [...s.picks.off, key] });
  const keysOf = (c: PnlChargeView) => c.keys ?? [c.key];
  const chargeOff = (line: string, c: PnlChargeView) => keysOf(c).some(k => (s?.picks.charges[line] ?? []).includes(k));
  const toggleCharge = (line: string, c: PnlChargeView) => {
    if (!s) return;
    const cur = (s.picks.charges[line] ?? []).filter(k => !keysOf(c).includes(k));
    pick({ ...s.picks, charges: { ...s.picks.charges, [line]: chargeOff(line, c) ? cur : [...cur, ...keysOf(c)] } });
  };
  /** How often, and in which months when there were only a few. */
  const howOften = (c: PnlChargeView) => {
    const ms = [...new Set((c.times ?? []).map(t => t.month))].sort();
    return `${c.bills} ${c.bills === 1 ? 'time' : 'times'}${ms.length && ms.length <= 3 && n > 3 ? ` · ${ms.map(monthLabel).join(', ')}` : ''}`;
  };
  /** A utility tenants reimburse: at its cost, with what they reimburse taken off under it. Null: not marked. */
  const setRepaid = (key: string, p: number | null) => {
    if (!s) return;
    const repaid = { ...s.picks.repaid };
    if (p) repaid[key] = Math.min(100, p); else delete repaid[key];
    void pick({ ...s.picks, repaid });
  };
  const setAdjust = (a: Partial<PnlPicks['adjust']>) => { if (s) void pick({ ...s.picks, adjust: { ...s.picks.adjust, ...a } }); };
  const setCount = (section: string, how: PnlCountHow) => {
    if (!s) return;
    // Kept as said, Records too: property tax and insurance count by the months they cover unless told otherwise.
    const count = { ...s.picks.count, [section]: how };
    pick({ ...s.picks, count });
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
    if (!s) return { total: 0, lines: 0, tax: 0 };
    let total = 0, lines = 0, tax = 0;
    for (const sec of s.sections.filter(x => x.included || x.key === 'REIMBURSEMENTS')) for (const l of sec.lines) {
      const late = sec.key === 'PROPERTY_TAX' ? (l.charges ?? []).filter(isTaxLate).reduce((t, c) => t + c.total, 0) : 0;
      tax += late;
      // Property tax's own are left off already unless they are asked for.
      const f = (l.charges ?? []).filter(c => c.fee).reduce((t, c) => t + c.total, 0) - (s.picks.taxLate ? 0 : late);
      if (f > 0.004) { total += f; lines++; }
    }
    return { total, lines, tax };
  }, [s]);
  const sectionTotal = (key: string) => s?.sections.find(x => x.key === key)?.lines.reduce((t, l) => t + (l.leftOutBy === 'owner' ? 0 : l.amount), 0) ?? 0;
  const billedBack = s?.sections.find(x => x.key === 'UTILITIES')?.lines.filter(l => l.billedBack).map(l => l.label) ?? [];
  // Utilities, and those marked as reimbursed by tenants (their recorded money is then not counted as well).
  const utilities = (s?.sections.find(x => x.key === 'UTILITIES')?.lines ?? []).filter(l => l.leftOutBy !== 'owner');
  const repaidLines = utilities.filter(l => l.repaid && l.included);
  const managementOnRecord = !!s?.sections.find(x => x.key === 'MANAGEMENT')?.lines.some(l => l.included && l.countedBy !== 'adjust' && Math.abs(l.amount) > 0.004);
  const recordedBack = sectionTotal('REIMBURSEMENTS');
  const utilityName = (l: PnlLineView) => {
    const kind = l.kind ? UTILITY_KIND[l.kind] : undefined;
    return !kind ? l.label : utilities.filter(x => x.kind === l.kind).length > 1 ? `${kind} (${l.label})` : kind;
  };
  const n = s?.months.length ?? 12;
  const cm = s?.countMonth ?? '';

  const columns = s?.picks.columns ?? 'total';
  const cols = (columns === 'months' || columns === 'both') && !phone && s ? s.months : [];
  // A month of the period beside it (÷ 12 for a year), unless each month has its own column.
  const perMonth = !cols.length && n > 1;
  const shareOf = columns === 'monthly';
  const cell = 'py-1.5 px-2 text-right whitespace-nowrap tabular-nums';
  const span = cols.length + 2 + (perMonth ? 1 : 0) + (shareOf ? 1 : 0);
  const pctOf = (v: number) => (s && Math.abs(s.totals.income) > 0.004 ? `${((v / s.totals.income) * 100).toFixed(1)}%` : '');
  const figureCells = (months: Record<string, number> | null, total: number, tone: string, extra = '') => [
    ...cols.map(m => <td key={m} className={`${cell} ${tone} ${extra}`}>{months?.[m] ? fmtMoney(months[m]) : '—'}</td>),
    <td key="tot" className={`${cell} ${tone} ${extra}`}>{fmtMoney(total)}</td>,
    ...(perMonth ? [<td key="mo" className={`${cell} ${tone} ${extra} opacity-70`}>{fmtMoney(total / n)}</td>] : []),
    ...(shareOf ? [<td key="pct" className={`${cell} text-gray-500 ${extra}`}>{pctOf(total)}</td>] : []),
  ];

  const tag = (l: PnlLineView, sec: PnlSectionView) => {
    switch (l.countedBy) {
      case 'month': return sec.key === 'RENT' && !l.cycle ? `${monthLabel(cm)} rent roll × ${n}` : l.cycle ? `${monthLabel(cm)}’s share of a bill every ${l.cycle} months × ${n}` : `${monthLabel(cm)} × ${n}`;
      case 'average': return `average month × ${n}`;
      case 'spread': return 'spread evenly';
      case 'covered': return l.missing ? 'estimated — nothing on file covers these months' : 'by the months it covers';
      case 'set': return `set by hand · ${fmtMoney(l.set!.amount)}${l.set!.per === 'month' ? ' a month' : ' in all'}`;
      case 'added': return `your line · ${fmtMoney(l.set!.amount)}${l.set!.per === 'month' ? ' a month' : ' in all'}`;
      case 'adjust': return 'adjustment';
      default: return null;
    }
  };

  const lineRow = (sec: PnlSectionView, l: PnlLineView) => {
    if (!s) return [];
    // Paid-back utilities taken off the utilities are counted there, not struck out here.
    const off = !l.included && !(l.leftOutBy === 'reimbursements' && s.picks.reimbursements === 'offset' && sec.key === 'REIMBURSEMENTS');
    const hasCharges = (l.charges?.length ?? 0) > 0;
    const t = tag(l, sec);
    const changed = l.countedBy !== 'actual' && l.countedBy !== 'added' && l.countedBy !== 'adjust' && Math.abs(l.actual - l.amount) > 0.004;
    const editable = l.countedBy !== 'adjust';
    return [
      <tr key={l.key} className="border-b border-white/5 hover:bg-white/[0.02] group">
        <td className="py-1.5 pl-2 pr-2">
          <label className="flex items-start gap-2 cursor-pointer">
            <input type="checkbox" className="mt-0.5" checked={!s.picks.off.includes(l.key)} onChange={() => toggleLine(l.key)}
              disabled={l.leftOutBy === 'debt-service' || l.leftOutBy === 'capital' || l.leftOutBy === 'escrow' || (l.leftOutBy === 'reimbursements' && (repaidLines.length > 0 || (s.picks.reimbursements !== 'income' && s.picks.reimbursements !== 'offset')))} />
            <span className={off ? 'text-gray-600 line-through' : 'text-gray-200'} title={l.who ? `On the lease: ${l.who} (not on the PDF or CSV)` : undefined}>
              {l.link ? <Link to={l.link} className="hover:text-amber-400" onClick={e => e.stopPropagation()}>{l.label}</Link> : l.label}
              {sec.key === 'UTILITIES' && l.kind && UTILITY_KIND[l.kind] && <span className="text-gray-500 no-underline"> · {UTILITY_KIND[l.kind]}</span>}
              {l.sub && <span className="text-gray-500 no-underline"> · {l.sub}{l.lateNote && s.picks.taxLate && !s.picks.noFees ? ` · ${l.lateNote}` : ''}</span>}
              {off && l.leftOutBy && LEFT_OUT[l.leftOutBy] && <span className="text-[10px] text-gray-500 ml-1.5 no-underline">({LEFT_OUT[l.leftOutBy]})</span>}
              {off && l.leftOutBy === 'reimbursements' && sec.key === 'UTILITIES' && <span className="text-[10px] text-gray-500 ml-1.5 no-underline">(tenants pay it back)</span>}
            </span>
          </label>
          <div className="ml-6 flex flex-wrap items-center gap-x-3 gap-y-0.5">
            {t && <span className="text-[11px] text-amber-400/80">{t}{changed ? ` · records ${fmtMoney(l.actual)}` : ''}</span>}
            {hasCharges && (
              <button onClick={() => setOpen(o => ({ ...o, [l.key]: !o[l.key] }))} className="text-[11px] text-gray-500 hover:text-amber-400">
                {open[l.key] ? '▾' : '▸'} {l.charges!.length} kind{l.charges!.length > 1 ? 's' : ''} of charge{l.chargesOff > 0.004 ? ` · ${fmtMoney(l.chargesOff)} left out` : ''}
              </button>
            )}
            {editable && editing !== l.key && (
              <button onClick={() => setEditing(l.key)} className="text-[11px] text-gray-600 hover:text-amber-400 sm:opacity-0 group-hover:opacity-100 focus:opacity-100">
                {l.addedId ? 'edit' : l.countedBy === 'set' ? 'change' : 'set the figure'}
              </button>
            )}
            {sec.key === 'UTILITIES' && l.included && !s.picks.repaid[l.key] && (
              <button onClick={() => setRepaid(l.key, 100)} className="text-[11px] text-gray-500 hover:text-amber-400">tenants reimburse this</button>
            )}
            {l.addedId && <button onClick={() => pick({ ...s.picks, added: s.picks.added.filter(a => a.id !== l.addedId) })} className="text-[11px] text-gray-600 hover:text-red-400 sm:opacity-0 group-hover:opacity-100 focus:opacity-100">remove</button>}
          </div>
          {editing === l.key && (
            <div className="ml-6">
              {l.addedId ? (
                <AmountEditor labelEditable label={l.label} amount={l.set?.amount ?? null} per={l.set?.per ?? 'month'} section={sec.key} sections={sec.kind === 'income' ? INCOME_ADD : EXPENSE_ADD}
                  onCancel={() => setEditing(null)}
                  onSave={v => { setEditing(null); void pick({ ...s.picks, added: s.picks.added.map(a => a.id === l.addedId ? { ...a, amount: v.amount, per: v.per, label: v.label || a.label, section: v.section || a.section } : a) }); }} />
              ) : (
                <AmountEditor amount={l.set?.amount ?? null} per={l.set?.per ?? (n > 1 ? 'month' : 'total')} onCancel={() => setEditing(null)}
                  onClear={l.set ? () => { setEditing(null); const set = { ...s.picks.set }; delete set[l.key]; void pick({ ...s.picks, set }); } : undefined}
                  onSave={v => { setEditing(null); void pick({ ...s.picks, set: { ...s.picks.set, [l.key]: { amount: v.amount, per: v.per } } }); }} />
              )}
            </div>
          )}
        </td>
        {figureCells(l.counted, l.amount, off ? 'text-gray-600' : sec.kind === 'income' ? 'text-emerald-400' : 'text-gray-200', off ? 'line-through' : '')}
      </tr>,
      l.repaid && !off ? (
        <tr key={`${l.key}:repaid`} className="border-b border-white/5">
          <td className="py-1.5 pl-9 pr-2 text-gray-400">
            Less: reimbursed by tenants{l.repaid.pct < 100 ? ` (${l.repaid.pct}%)` : ''}
            <button onClick={() => setRepaid(l.key, null)} className="ml-3 text-[11px] text-gray-500 hover:text-red-400">remove</button>
          </td>
          {figureCells(Object.fromEntries(Object.entries(l.repaid.months).map(([k, v]) => [k, -v])), -l.repaid.amount, 'text-emerald-400')}
        </tr>
      ) : null,
      hasCharges && open[l.key] ? (
        <tr key={`${l.key}:charges`}>
          <td colSpan={span} className="pb-2 pl-9 pr-2">
            <div className="rounded-lg p-2 space-y-1 text-xs" style={{ background: 'rgba(255,255,255,0.03)' }}>
              <p className="text-gray-500">What its bills charged in these months. Untick one to leave it out (the rest of the bill stays); open one to see each time it was charged and how that bill worded it.</p>
              {l.charges!.map(c => {
                const byTax = sec.key === 'PROPERTY_TAX' && !s.picks.taxLate && isTaxLate(c);
                const byAll = (c.fee && s.picks.noFees) || byTax;
                // From the picks, so a tick answers at once (the figures follow when the statement reloads).
                const isOff = byAll || chargeOff(l.key, c);
                const at = `${l.key}|${c.key}`;
                return (
                  <div key={c.key}>
                    <div className="flex items-start gap-2">
                      <input type="checkbox" className="mt-0.5" aria-label={`Count ${c.label}`} checked={!isOff} disabled={byAll} onChange={() => toggleCharge(l.key, c)} />
                      <button type="button" onClick={() => setOpen(o => ({ ...o, [at]: !o[at] }))} aria-expanded={!!open[at]} disabled={!c.times?.length} className="flex-1 min-w-0 text-left group/c">
                        <span className={isOff ? 'text-gray-600 line-through' : 'text-gray-300 group-hover/c:text-white'}>{c.label}</span>
                        {c.fee && <span className="text-[10px] px-1.5 ml-2 rounded-full bg-red-900/40 text-red-300">fee</span>}
                        <span className="text-gray-500 ml-2 group-hover/c:text-amber-400">{c.times?.length ? `${open[at] ? '▾' : '▸'} ` : '· '}{howOften(c)}</span>
                        {byAll && <span className="text-[10px] text-gray-500 ml-2">({byTax && !s.picks.noFees ? 'left off: tick “Include property tax late penalties and interest” to count it' : 'all fees left out'})</span>}
                      </button>
                      <span className={`tabular-nums ${isOff ? 'text-gray-600 line-through' : 'text-gray-300'}`}>{fmtMoney(c.total)}</span>
                    </div>
                    {open[at] && (
                      <div className="ml-6 mt-1 mb-2 pl-3 space-y-0.5 border-l border-white/10">
                        {(c.times ?? []).map((t, i) => (
                          <div key={i} className="flex items-baseline gap-3 text-[11px]">
                            <span className="w-20 shrink-0 text-gray-400 tabular-nums">{fmtDate(t.date)}</span>
                            <span className="flex-1 min-w-0 text-gray-500">{t.label}{t.month !== t.date.slice(0, 7) ? ` (${monthLabel(t.month)} bill)` : ''}</span>
                            <span className="text-gray-400 tabular-nums">{fmtMoney(t.amount)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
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
      {figureCells(months, total, `${o.tone ?? 'text-white'} ${o.strong ? 'font-semibold' : 'font-medium'}`)}
    </tr>
  );

  const sectionRows = (sec: PnlSectionView) => {
    if (!s || !sec.lines.length) return null;
    const note = sec.key === 'REIMBURSEMENTS' && !sec.included ? (repaidLines.length ? ' — not counted: the utilities below show what tenants reimburse' : s.picks.reimbursements === 'offset' ? ' — taken off the utilities' : ' — left out') : !sec.included ? ' — left out' : '';
    return [
      <tr key={`${sec.key}:head`}><td colSpan={span} className="pt-4 pb-1 pl-2 text-xs uppercase tracking-wide text-gray-500">{sec.label}{note}</td></tr>,
      ...sec.lines.flatMap(l => lineRow(sec, l)),
      ...(sec.key === 'UTILITIES' && s.offset && s.offset.total ? [
        <tr key="offset" className="border-b border-white/5">
          <td className="py-1.5 pl-8 text-gray-400">Less: paid back by tenants</td>
          {figureCells(Object.fromEntries(Object.entries(s.offset.months).map(([k, v]) => [k, -v])), -s.offset.total, 'text-emerald-400')}
        </tr>,
      ] : []),
      sec.included ? <tr key={`${sec.key}:total`}>
        <td className="py-1.5 pl-2 text-gray-400 text-xs">Total {sec.label.toLowerCase()}</td>
        {figureCells(sec.months, sec.total, 'text-gray-400 text-xs')}
      </tr> : null,
    ];
  };

  const addRow = (kind: 'income' | 'expense') => s && (
    <tr key={`add:${kind}`}>
      <td colSpan={span} className="py-1.5 pl-2">
        {adding === kind ? (
          <AmountEditor labelEditable amount={null} per="month" sections={kind === 'income' ? INCOME_ADD : EXPENSE_ADD} onCancel={() => setAdding(null)}
            onSave={v => { setAdding(null); void pick({ ...s.picks, added: [...s.picks.added, { id: newId(), section: v.section!, label: v.label!, amount: v.amount, per: v.per }] }); }} />
        ) : (
          <button onClick={() => setAdding(kind)} className="text-xs text-gray-500 hover:text-amber-400">
            + Add {kind === 'income' ? 'income (laundry, parking, a unit not in Sollux…)' : 'an expense (landscaping, a repair, pest control…)'}
          </button>
        )}
      </td>
    </tr>
  );

  const propertyPicker = (
    <select value={propertyId ?? ''} onChange={e => navigate(`/pnl/${e.target.value}`, { replace: true })} className="input-dark text-sm py-1.5 px-2 max-w-[260px]">
      {!propertyId && <option value="">Pick a property…</option>}
      {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
    </select>
  );
  const countable = s ? s.sections.filter(x => COUNTABLE.includes(x.key) && x.lines.some(l => l.countedBy !== 'added' && l.countedBy !== 'adjust')) : [];
  const anyChoice = s && (s.picks.off.length > 0 || Object.values(s.picks.charges).some(c => c.length) || s.picks.noFees || s.picks.taxLate || s.picks.reimbursements !== 'income' || s.picks.debtService || s.picks.capital
    || Object.keys(s.picks.count).length > 0 || Object.keys(s.picks.set).length > 0 || s.picks.spread || Object.values(s.picks.adjust).some(v => v != null) || Object.keys(s.picks.repaid).length > 0);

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
            <button onClick={() => void printPdf(() => getPnlFile(propertyId!, 'pdf', { ...range, basis }), 'P&L statement.pdf').catch(() => alert('Could not print it. Download the PDF and print that.'))} className="btn text-xs">Print</button>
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
          <option value="t12">Last 12 months (T-12)</option>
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
            <button key={b} onClick={() => setBasis(b)} className={seg(basis === b)}
              title={b === 'paid' ? 'Rent received and bills paid in each month (cash basis)' : 'Rent due and bills billed in each month (the rent roll and the bills)'}>
              {b === 'paid' ? 'Cash (paid)' : 'Billed'}
            </button>
          ))}
        </div>
        {s && (
          <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs">
            {([['total', 'Total & per month', 'The whole period, and a month of it beside (a year ÷ 12)'], ['monthly', '+ % of income', 'The same, with each line’s share of the income'],
              ['months', 'Each month', 'A column for each month and the total'], ['both', 'Both', 'The PDF has the total and per month first, then a page with every month']] as const).map(([v, label, hint]) => (
              <button key={v} onClick={() => void pick({ ...s.picks, columns: v })} className={seg(columns === v)} title={`${hint} — on the page and in the PDF`}>{label}</button>
            ))}
          </div>
        )}
      </div>

      {!propertyId && <p className="text-sm text-gray-500 mt-6">Pick a property to see its statement.</p>}
      {err && <p className="text-sm text-red-400 mt-4">{err}</p>}
      {propertyId && !s && !err && <p className="text-sm text-gray-500 mt-6">Working out the statement…</p>}

      {s && (
        <>
          <div className="grid gap-4 lg:grid-cols-2 mt-4">
            {/* What it counts */}
            <div className="card p-4 grid gap-3 text-sm content-start">
              <div>
                <p className="text-gray-200">Utilities your tenants reimburse</p>
                {utilities.length > 0 && (
                  <>
                    <p className="text-xs text-gray-500 mb-2">Mark the ones they pay you back for. Each stays on the statement at its full cost with “Less: reimbursed by tenants” under it, so it doesn’t lower your profit.</p>
                    <div className="flex flex-wrap gap-2 text-xs">
                      {utilities.map(l => {
                        const on = !!s.picks.repaid[l.key];
                        return (
                          <button key={l.key} onClick={() => setRepaid(l.key, on ? null : 100)} aria-pressed={on}
                            className={`px-2.5 py-1.5 rounded-lg border ${on ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' : 'text-gray-400 hover:text-gray-200 border-white/10'}`}>{on ? '✓ ' : ''}{utilityName(l)}</button>
                        );
                      })}
                    </div>
                    {repaidLines.length > 0 && (
                      <div className="grid gap-1.5 mt-2 text-xs">
                        {repaidLines.map(l => (
                          <label key={l.key} className="flex flex-wrap items-center gap-2"><span className="text-gray-300 w-40">{utilityName(l)}</span>
                            <NumberPick value={l.repaid!.pct} suffix="% reimbursed" placeholder="100" onSave={v => setRepaid(l.key, v)} /><span className="text-gray-500 tabular-nums">{fmtMoney(l.repaid!.amount)} of {fmtMoney(l.amount)}</span></label>
                        ))}
                      </div>
                    )}
                  </>
                )}
                <p className="text-xs text-gray-500 mt-3 mb-1">
                  {repaidLines.length > 0
                    ? recordedBack ? `Sollux has ${fmtMoney(recordedBack)} from tenants for utilities on record in these months. It isn’t counted as well, so nothing counts twice.` : 'Sollux has no money from tenants for utilities on record in these months, so this is your own figure; a lender may ask for proof.'
                    : recordedBack ? `On record from tenants in these months: ${fmtMoney(recordedBack)}` : 'Nothing on record from tenants for utilities in these months.'}
                </p>
                {!repaidLines.length && (recordedBack || billedBack.length > 0 || s.picks.reimbursements !== 'income') && <div className="flex flex-wrap rounded-lg overflow-hidden border border-white/10 text-xs w-fit">
                  {([['income', 'Count as income'], ['offset', 'Take off the utilities'], ['exclude', 'Leave out'], ['neither', 'Leave out with their bills']] as const).map(([v, label]) => (
                    <button key={v} onClick={() => void pick({ ...s.picks, reimbursements: v })} className={seg(s.picks.reimbursements === v)}>{label}</button>
                  ))}
                </div>}
                {s.picks.reimbursements === 'neither' && !repaidLines.length && (
                  <p className="text-xs text-gray-500 mt-1">{billedBack.length ? `Leaves out the money tenants pay back and the bills it pays: ${billedBack.join(', ')}.` : 'No bill here is set up as one tenants pay back, so only the money is left out.'}</p>
                )}
              </div>
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="checkbox" className="mt-1" checked={s.picks.noFees} onChange={e => void pick({ ...s.picks, noFees: e.target.checked })} />
                <span>
                  <span className="text-gray-200">Leave out every late fee and penalty</span>
                  <span className="block text-xs text-gray-500">{fees.total > 0.004 ? `${fmtMoney(fees.total)} on ${fees.lines} line${fees.lines > 1 ? 's' : ''}: bills’ late fees and penalties, ${s.picks.taxLate ? 'tax penalties, ' : ''}loan late fees, card fees` : 'None in these months'}</span>
                </span>
              </label>
              <label className={`flex items-start gap-2 ${s.picks.noFees ? 'opacity-60' : 'cursor-pointer'}`}>
                <input type="checkbox" className="mt-1" checked={s.picks.taxLate && !s.picks.noFees} disabled={s.picks.noFees} onChange={e => void pick({ ...s.picks, taxLate: e.target.checked })} />
                <span>
                  <span className="text-gray-200">Include property tax late penalties and interest</span>
                  <span className="block text-xs text-gray-500">{fees.tax > 0.004 ? `${fmtMoney(fees.tax)} in these months${s.picks.noFees ? ' — left off with every late fee' : s.picks.taxLate ? '' : ' — not on the statement, PDF or CSV'}; the Taxes page keeps the record either way` : 'None in these months'}</span>
                </span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer">
                <input type="checkbox" className="mt-1" checked={s.picks.spread} onChange={e => void pick({ ...s.picks, spread: e.target.checked })} />
                <span>
                  <span className="text-gray-200">Spread property tax and insurance evenly over the months</span>
                  <span className="block text-xs text-gray-500">As a T-12 shows them; the totals stay the same</span>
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
              <div className="border-t border-white/5 pt-3">
                <p className="text-gray-200">A lender’s adjustments</p>
                <p className="text-xs text-gray-500 mb-2">What lenders and buyers look for. Leave one blank to keep it off the statement; enter 0 to show it at $0.</p>
                <div className="grid gap-2 text-xs">
                  <label className="flex flex-wrap items-center gap-2"><span className="text-gray-300 w-40">Vacancy and credit loss</span><NumberPick value={s.picks.adjust.vacancyPct} suffix="% of rent" placeholder="e.g. 5" onSave={v => setAdjust({ vacancyPct: v })} /></label>
                  <label className="flex flex-wrap items-center gap-2"><span className="text-gray-300 w-40">Property management</span><NumberPick value={s.picks.adjust.managementPct} suffix="% of income" placeholder="e.g. 6" onSave={v => setAdjust({ managementPct: v })} /></label>
                  <div className="flex flex-wrap items-center gap-2 sm:pl-[168px] -mt-1">
                    <button onClick={() => setAdjust({ managementPct: s.picks.adjust.managementPct === 0 ? null : 0 })} aria-pressed={s.picks.adjust.managementPct === 0}
                      className={`px-2.5 py-1.5 rounded-lg border ${s.picks.adjust.managementPct === 0 ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' : 'text-gray-400 hover:text-gray-200 border-white/10'}`}>{s.picks.adjust.managementPct === 0 ? '✓ ' : ''}Self-managed ($0)</button>
                    <span className="text-gray-500">{s.picks.adjust.managementPct === 0
                      ? managementOnRecord ? 'Management costs are on record in these months, so they are shown instead.' : 'On the statement as “Property management (self-managed)”.'
                      : 'Lenders often count 5–8% even when you manage it yourself.'}</span>
                  </div>
                  <label className="flex flex-wrap items-center gap-2"><span className="text-gray-300 w-40">Replacement reserves</span><NumberPick value={s.picks.adjust.reservesPerUnit} prefix="$" suffix={`a unit a year · ${s.units} unit${s.units === 1 ? '' : 's'}`} placeholder="e.g. 250" onSave={v => setAdjust({ reservesPerUnit: v })} /></label>
                </div>
              </div>
            </div>

            {/* How each part is counted */}
            <div className="card p-4 text-sm space-y-3 content-start">
              <div>
                <p className="text-gray-200">How each part is counted</p>
                <p className="text-xs text-gray-500">From the records, or one month (rent: that month’s rent roll) or the average month × {n} — so rent logged for only part of the year still reads as {n === 12 ? 'a full year' : `${n} months`}.</p>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-gray-400">The month:</span>
                <select value={cm} onChange={e => void pick({ ...s.picks, countMonth: e.target.value })} className="input-dark text-xs py-1 px-1.5">
                  {s.months.map(m => <option key={m} value={m}>{monthLong(m)}</option>)}
                </select>
                <button onClick={() => void pick({ ...s.picks, count: { ...s.picks.count, RENT: 'month', REIMBURSEMENTS: 'month', UTILITIES: 'month' } })} className="text-amber-400 hover:text-amber-300">Rent and utilities from {monthLabel(cm)}</button>
                {Object.keys(s.picks.count).length > 0 && <button onClick={() => void pick({ ...s.picks, count: {} })} className="text-gray-500 hover:text-white">All from the records</button>}
              </div>
              <div className="space-y-1.5">
                {countable.map(sec => (
                  <div key={sec.key} className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-gray-300 w-40">{sec.label}</span>
                    <div className="flex rounded-lg overflow-hidden border border-white/10 text-[11px]">
                      <button onClick={() => setCount(sec.key, 'actual')} className={seg(sec.how === 'actual')}>Records</button>
                      <button onClick={() => setCount(sec.key, 'month')} className={seg(sec.how === 'month')}>{monthLabel(cm)} × {n}</button>
                      <button onClick={() => setCount(sec.key, 'average')} className={seg(sec.how === 'average')}>Average × {n}</button>
                      {s.coverable.includes(sec.key) && <button onClick={() => setCount(sec.key, 'covered')} className={seg(sec.how === 'covered')} title={sec.key === 'PROPERTY_TAX' ? 'Each tax year’s tax over the months it covers (July to June in California)' : 'Each policy’s premium over the days of its term'}>Months it covers</button>}
                    </div>
                    <span className="text-xs text-gray-500 tabular-nums">{fmtMoney(sec.total)}</span>
                  </div>
                ))}
              </div>
              <div className="border-t border-white/5 pt-3">
                <p className="text-gray-200">The PDF and CSV</p>
                <p className="text-xs text-gray-500 mb-2">For a lender or buyer: units, never tenants’ names; Trash, Electricity, Insurance instead of companies and account numbers; nothing about what you left out.</p>
                <div className="flex flex-wrap gap-2 text-xs">
                  <div className="flex rounded-lg overflow-hidden border border-white/10">
                    <button onClick={() => void pick({ ...s.picks, style: 'plain' })} className={seg(s.picks.style === 'plain')}>Plain</button>
                    <button onClick={() => void pick({ ...s.picks, style: 'branded' })} className={seg(s.picks.style === 'branded')}>Sollux letterhead</button>
                    <button onClick={() => void pick({ ...s.picks, style: 'summary' })} className={seg(s.picks.style === 'summary')} title="Net operating income large, with each month’s, income and expenses side by side and the share of income">Owner summary</button>
                  </div>
                  <div className="flex rounded-lg overflow-hidden border border-white/10">
                    <button onClick={() => void pick({ ...s.picks, detail: 'lines' })} className={seg(s.picks.detail === 'lines')}>Every line</button>
                    <button onClick={() => void pick({ ...s.picks, detail: 'summary' })} className={seg(s.picks.detail === 'summary')} title="Rent as one line, utilities by kind (Water, Trash…), each other part as one line">Totals by kind</button>
                  </div>
                </div>
                {s.picks.style === 'summary' && <p className="text-xs text-gray-500 mt-2">The owner summary is one page of totals with each month’s net operating income; for a column per month, use the letterhead.</p>}
              </div>
              {anyChoice && (
                <button onClick={() => void pick({ ...s.picks, off: [], charges: {}, reimbursements: 'income', noFees: false, taxLate: false, debtService: false, capital: false, count: {}, set: {}, spread: false, adjust: { vacancyPct: null, managementPct: null, reservesPerUnit: null }, repaid: {} })}
                  className="text-xs text-gray-500 hover:text-amber-400 text-left">Count everything from the records again (keeps your own lines and the file’s look)</button>
              )}
            </div>
          </div>

          {s.gaps.length > 0 && (
            <div className="card mt-4 p-4 text-sm space-y-3" style={{ borderColor: 'rgba(245,166,35,0.35)' }}>
              <p className="text-amber-300 font-medium">{s.gaps.length === 1 ? 'One stretch has' : `${s.gaps.length} stretches have`} nothing on file to count from</p>
              {s.gaps.map(g => {
                const tax = g.section === 'PROPERTY_TAX';
                return (
                  <div key={g.key} className="border-t border-white/5 pt-3 first:border-0 first:pt-0">
                    <p className="text-gray-200">
                      {tax ? `${g.label} isn’t on file` : `No policy on file: ${g.label.charAt(0).toLowerCase()}${g.label.slice(1)}`}
                      {g.estimate != null
                        ? <> — {tax ? g.period : 'those days'} {g.estimate ? <>are estimated at <span className="text-white">{fmtMoney(g.estimate)}</span></> : 'count nothing'} from {g.estimatedFrom}{tax ? ' (the nearest tax year)' : ''}.</>
                        : '.'}
                    </p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1.5 text-xs">
                      {tax ? (
                        <Link to={`/portfolio/${s.property.id}?tab=Tax`} className="text-amber-400 hover:text-amber-300">Look it up or add its bill (Tax tab)</Link>
                      ) : (
                        <>
                          <Link to={`/portfolio/${s.property.id}?tab=Insurance`} className="text-amber-400 hover:text-amber-300">Add the policy and its premium (Insurance tab)</Link>
                          <Link to="/import" className="text-amber-400 hover:text-amber-300">Upload its declarations page or a bill</Link>
                        </>
                      )}
                      <button onClick={() => setEditing(g.key)} className="text-amber-400 hover:text-amber-300">Enter a figure by hand</button>
                      {g.estimate != null && g.estimate > 0 && (
                        <button onClick={() => void pick({ ...s.picks, set: { ...s.picks.set, [g.key]: { amount: g.estimate!, per: 'total' } } })} className="text-gray-300 hover:text-white">Use the estimate</button>
                      )}
                      <button onClick={() => toggleLine(g.key)} className="text-gray-500 hover:text-white">{tax ? 'Leave these months out' : 'There was no insurance then — leave it out'}</button>
                    </div>
                  </div>
                );
              })}
              <p className="text-xs text-gray-500">The statement counts the estimate until you add the record, enter a figure or leave it out. The PDF and CSV say that months nothing on file covers were estimated.</p>
            </div>
          )}

          <div className="card mt-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-gray-500 border-b border-white/10">
                  <th className="text-left py-2 pl-2 font-normal">{s.property.name} · {basis === 'paid' ? 'cash basis' : 'billed basis'}</th>
                  {cols.map(m => <th key={m} className="py-2 px-2 text-right font-normal whitespace-nowrap">{monthLabel(m)}</th>)}
                  <th className="py-2 px-2 text-right font-normal">{range.from.endsWith('-01') && range.to === `${range.from.slice(0, 4)}-12` ? range.from.slice(0, 4) : n === 12 ? '12 months' : 'Total'}</th>
                  {perMonth && <th className="py-2 px-2 text-right font-normal">Per month</th>}
                  {shareOf && <th className="py-2 px-2 text-right font-normal">% of income</th>}
                </tr>
              </thead>
              <tbody>
                {s.sections.filter(x => x.kind === 'income').flatMap(sec => sectionRows(sec) ?? [])}
                {addRow('income')}
                {totalRow('Total income', s.totals.months.income, s.totals.income, { tone: 'text-emerald-400' })}
                {s.sections.filter(x => x.kind === 'expense' && x.key !== 'CAPITAL' && x.key !== 'DEBT_SERVICE').flatMap(sec => sectionRows(sec) ?? [])}
                {addRow('expense')}
                {totalRow('Total operating expenses', s.totals.months.operating, s.totals.operating)}
                {totalRow('Net operating income', s.totals.months.noi, s.totals.noi, { strong: true, tone: s.totals.noi >= 0 ? 'text-emerald-400' : 'text-red-400' })}
                {s.sections.filter(x => x.key === 'CAPITAL' || x.key === 'DEBT_SERVICE').flatMap(sec => sectionRows(sec) ?? [])}
                {(s.picks.capital || s.picks.debtService) && totalRow('Net cash flow', s.totals.months.net, s.totals.net, { strong: true, tone: s.totals.net >= 0 ? 'text-emerald-400' : 'text-red-400' })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-600 mt-2">
            Untick a line to leave it out; open a bill account’s kinds of charge to leave one out of its bills; set a line’s figure by hand or add your own. Your choices are kept for this property.
            {basis === 'paid' ? ' Cash basis: rent received and bills paid in each month.' : ' Billed basis: the rent roll and the bills by the month billed.'}
          </p>
        </>
      )}
    </div>
  );
}
