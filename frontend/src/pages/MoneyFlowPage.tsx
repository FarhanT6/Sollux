import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import BankCheck from '../components/money/BankCheck';
import PaidByMonth from '../components/money/PaidByMonth';
import {
  getMoneyFlow, getBankTrail, getProperties, getProjects, createExpense, createTransfer, createOtherIncome,
  addPlannedSpend, deletePlannedSpend, payPlannedSpend,
  type MoneyFlowT, type FlowOut, type FlowIn, type PlannedSpendT,
} from '../api/client';
import { fmtMoney } from '../lib/money';
import { fmtDate, todayISO, addMonthsIso } from '../lib/date';
import { describeApiError } from '../lib/apiError';
import { useDataRefresh } from '../lib/dataChanged';
import Overlay from '../components/ui/Overlay';
import { TRANSFER_PURPOSE_LABELS } from '../types';

/**
 * Where it went: what came in over a period (or since a sum of money came in, a large check), what the regular costs
 * took — mortgages and loans, the monthly bills, card payments — and the one-time costs: a property tax installment,
 * repairs and handyman work, materials, a demolition, money sent to a project abroad, personal one-offs. Rent should
 * cover the regular costs; the rest, and any extra money, is what the one-time costs come out of (services/moneyFlow.ts).
 */

type Preset = 'this-month' | 'last-month' | 'last-3' | 'this-year' | 'custom';
const PRESETS: [Preset, string][] = [['this-month', 'This month'], ['last-month', 'Last month'], ['last-3', 'Last 3 months'], ['this-year', 'This year'], ['custom', 'Dates…']];
const dayBefore = (iso: string) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
function rangeOf(p: Preset): [string, string] {
  const today = todayISO();
  if (p === 'last-month') { const start = addMonthsIso(today, -1); return [start, dayBefore(addMonthsIso(today, 0))]; }
  if (p === 'last-3') return [addMonthsIso(today, -2), today];
  if (p === 'this-year') return [`${today.slice(0, 4)}-01-01`, today];
  return [addMonthsIso(today, 0), today];
}

const card = { background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' };
// What an expense logged here can be, and what a project transfer can be for.
const COST_KINDS: [string, string][] = [
  ['REPAIRS_MAINTENANCE', 'Repairs & maintenance'], ['HANDYMAN', 'Handyman / labor'], ['SUPPLIES', 'Materials & supplies'],
  ['CAPITAL_IMPROVEMENT', 'Improvement, demolition, rebuild'], ['PROPERTY_TAX', 'Property tax'], ['LANDSCAPING', 'Landscaping'],
  ['LEGAL', 'Legal'], ['PERMITS', 'Permits'], ['CITATIONS_FINES', 'Citations & fines'], ['TRAVEL', 'Travel'], ['MEDICAL', 'Medical'], ['OTHER', 'Other'],
];
const PROJECT_METHODS = ['TapTap Send', 'Bank wire', 'Remitly', 'Wise', 'Western Union', 'bKash', 'Through someone', 'Cash (hand-carried)', 'Other'];
const INCOME_KINDS: [string, string][] = [
  ['OTHER', 'Other income (a check, a sale, a settlement)'], ['LOAN_RECEIVED', 'Loan received'], ['INTERNATIONAL', 'Money from abroad'],
  ['APPLIANCE_SALE', 'Appliance business — sale'], ['APPLIANCE_SERVICE', 'Appliance business — service'], ['HANDYMAN_SERVICE', 'Handyman work for others'],
  ['LAUNDRY', 'Laundry'], ['GOVERNMENT_BENEFIT', 'Government benefit'], ['SECURITY_DEPOSIT', 'Security deposit collected'], ['DEPOSIT_REFUND_IN', 'Deposit returned to me'],
];

type View = 'summary' | 'months' | 'bank';
const VIEWS: [View, string][] = [['summary', 'Summary'], ['months', 'Month by month'], ['bank', 'Bank check']];

export default function MoneyFlowPage() {
  const [params, setParams] = useSearchParams();
  const view: View = (VIEWS.find(([v]) => v === params.get('view'))?.[0]) ?? 'summary';
  const setView = (v: View) => setParams(p => { const n = new URLSearchParams(p); if (v === 'summary') n.delete('view'); else n.set('view', v); return n; }, { replace: true });
  const [bankGap, setBankGap] = useState<{ unrecorded: number; connected: boolean } | null>(null);
  const [preset, setPreset] = useState<Preset>('this-month');
  const [[from, to], setRange] = useState<[string, string]>(rangeOf('this-month'));
  const [start, setStart] = useState<string>('');
  const [data, setData] = useState<MoneyFlowT | null>(null);
  const [err, setErr] = useState('');
  const [group, setGroup] = useState('');
  const [adding, setAdding] = useState<'cost' | 'income' | null>(null);
  const [paying, setPaying] = useState<PlannedSpendT | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});

  const load = () => {
    // What the bank shows went out with no record here: the summary points at the bank check when there is any.
    getBankTrail(from, to).then(b => setBankGap({ unrecorded: b.summary.outUnrecorded.total, connected: b.connected })).catch(() => setBankGap(null));
    return getMoneyFlow(from, to, start || null).then(d => { setData(d); setErr(''); }).catch(e => setErr(describeApiError(e, 'Could not work it out.')));
  };
  useEffect(() => { if (view === 'summary') void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [from, to, start, view]);
  useDataRefresh(() => { if (view === 'summary') void load(); });

  function pick(p: Preset) { setPreset(p); setStart(''); if (p !== 'custom') setRange(rangeOf(p)); }
  function startFrom(id: string) {
    setStart(id);
    const s = data?.sums.find(x => x.id === id);
    if (s) { setPreset('custom'); setRange([s.date, todayISO()]); }
  }

  const oneTime = useMemo(() => (data?.outs ?? []).filter(o => o.kind === 'oneTime' && (!group || o.group === group)), [data, group]);
  const plannedTotal = (data?.planned ?? []).reduce((t, p) => t + p.amount, 0);
  const d = data;

  return (
    <div className="p-4 md:p-6 max-w-6xl">
      <div className="flex items-start justify-between gap-3 flex-wrap mb-4">
        <div>
          <h1 className="text-xl font-semibold text-white">Where it went</h1>
          <p className="text-sm text-gray-500 mt-0.5 max-w-2xl">What came in, what the regular costs took — loans, bills, cards — and the one-time costs, so you can see where the money went.</p>
        </div>
        <div className="flex gap-2">
          <button onClick={() => setAdding('income')} className="btn text-sm">+ Money in</button>
          <button onClick={() => setAdding('cost')} className="btn btn-primary text-sm">+ One-time cost</button>
        </div>
      </div>

      <div className="flex gap-1 mb-4 border-b border-white/10 overflow-x-auto">
        {VIEWS.map(([v, label]) => (
          <button key={v} onClick={() => setView(v)} className={`px-3 py-2 text-sm whitespace-nowrap -mb-px border-b-2 ${view === v ? 'border-amber-400 text-white' : 'border-transparent text-gray-400 hover:text-white'}`}>{label}</button>
        ))}
      </div>

      {view === 'months' && <PaidByMonth />}

      {view !== 'months' && <div className="flex flex-wrap items-center gap-2 mb-4">
        <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs">
          {PRESETS.map(([p, label]) => (
            <button key={p} onClick={() => pick(p)} className={`px-3 py-1.5 ${preset === p && !start ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-white'}`}>{label}</button>
          ))}
        </div>
        {(preset === 'custom' || start) && (
          <div className="flex items-center gap-1 text-xs">
            <input type="date" className="input-dark text-xs" value={from} onChange={e => setRange([e.target.value, to])} />
            <span className="text-gray-500">to</span>
            <input type="date" className="input-dark text-xs" value={to} onChange={e => setRange([from, e.target.value])} />
          </div>
        )}
        {view === 'summary' && (d?.sums.length ?? 0) > 0 && (
          <label className="flex items-center gap-2 text-xs text-gray-400">
            Start from money that came in
            <select className="input-dark text-xs max-w-[260px]" value={start} onChange={e => (e.target.value ? startFrom(e.target.value) : pick('this-month'))}>
              <option value="">—</option>
              {d!.sums.map(s => <option key={s.id} value={s.id}>{fmtMoney(s.amount)} · {fmtDate(s.date)} · {s.what}</option>)}
            </select>
          </label>
        )}
      </div>}

      {view === 'bank' && <BankCheck from={from} to={to} />}

      {view === 'summary' && err && <p className="text-sm text-red-400 mb-3">{err}</p>}
      {view === 'summary' && !d && !err && <p className="text-sm text-gray-500">Working it out…</p>}

      {view === 'summary' && d && (
        <>
          {bankGap?.connected && bankGap.unrecorded > 0.005 && (
            <button onClick={() => setView('bank')} className="w-full text-left rounded-xl px-4 py-3 mb-4 text-sm" style={{ ...card, border: '1px solid rgba(245,166,35,0.35)' }}>
              <span className="text-gray-300">Your bank shows </span><span className="text-amber-300 font-semibold">{fmtMoney(bankGap.unrecorded)}</span>
              <span className="text-gray-300"> went out in these dates with no record in Sollux — not counted below. </span><span className="text-amber-400">See the bank check →</span>
            </button>
          )}
          {d.fromSum && (
            <div className="rounded-xl p-4 mb-4" style={{ ...card, border: '1px solid rgba(245,166,35,0.35)' }}>
              <p className="text-sm text-gray-300 mb-2">Of the <span className="text-white font-semibold">{fmtMoney(d.fromSum.amount)}</span> that came in {fmtDate(d.fromSum.date)} ({d.fromSum.what}):</p>
              <div className="space-y-1 text-sm max-w-xl">
                <Row label="One-time costs since" value={-d.fromSum.oneTime} />
                <Row label={d.fromSum.shortfall > 0 ? 'Rent fell short of the regular costs by' : 'Rent covered the regular costs'} value={d.fromSum.shortfall > 0 ? -d.fromSum.shortfall : null}
                  note={d.fromSum.shortfall > 0 ? 'taken from it' : `with ${fmtMoney(d.regularLeft)} to spare`} />
                <Row label="Left of it" value={d.fromSum.left} strong />
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
            <Tile label="Came in" value={d.in.total} hint={d.in.extra > 0.005 ? `${fmtMoney(d.in.regular)} regular · ${fmtMoney(d.in.extra)} extra` : 'rent and regular income'} />
            <Tile label="Regular costs" value={d.regular.total} hint="loans, bills, cards" />
            <Tile label="One-time costs" value={d.oneTime.total} hint={`${d.outs.filter(o => o.kind === 'oneTime').length} payments`} accent />
            <Tile label={d.left < 0 ? 'Short' : 'Left'} value={d.left} hint={d.left < 0 ? 'more went out than came in' : 'of what came in'} tone={d.left < 0 ? 'bad' : 'good'} />
          </div>
          <p className="text-xs text-gray-500 mb-3">
            Rent and regular income {fmtMoney(d.in.regular)} − regular costs {fmtMoney(d.regular.total)} = {' '}
            <span className={d.regularLeft < 0 ? 'text-red-400' : 'text-emerald-400'}>{d.regularLeft < 0 ? `${fmtMoney(-d.regularLeft)} short` : `${fmtMoney(d.regularLeft)} left over`}</span>
            {d.regularLeft < 0 ? ' — taken from other money' : ' for one-time costs'}.
          </p>
          <SplitBar regular={d.regular.total} oneTime={d.oneTime.total} left={d.left} />

          <div className="grid md:grid-cols-3 gap-4 mt-5">
            <div className="md:col-span-2 rounded-xl p-4" style={card}>
              <div className="flex items-center justify-between gap-2 mb-2 flex-wrap">
                <p className="text-sm font-semibold text-white">One-time costs · {fmtMoney(d.oneTime.total)}</p>
              </div>
              <div className="flex flex-wrap gap-1.5 mb-3">
                <Chip on={!group} onClick={() => setGroup('')}>All</Chip>
                {d.oneTime.groups.map(g => <Chip key={g.group} on={group === g.group} onClick={() => setGroup(group === g.group ? '' : g.group)}>{g.group} {fmtMoney(g.total)}</Chip>)}
              </div>
              {oneTime.length === 0 ? <p className="text-xs text-gray-500">No one-time costs in these dates. + One-time cost adds one — a repair, materials, money sent to a project.</p> : (
                <div className="divide-y divide-white/5">
                  {oneTime.map(o => <OutRow key={o.ref} o={o} />)}
                </div>
              )}
              {d.planned.length > 0 && (
                <div className="mt-4 pt-3" style={{ borderTop: '1px solid rgba(255,255,255,0.08)' }}>
                  <p className="text-sm font-semibold text-white mb-1">Coming up · {fmtMoney(plannedTotal)}</p>
                  <p className="text-xs text-gray-500 mb-2">One-time costs still to pay. Paid turns each into the record it is.</p>
                  <div className="divide-y divide-white/5">
                    {d.planned.map(p => (
                      <div key={p.id} className="flex items-center gap-3 py-2 text-sm">
                        <span className="text-xs text-gray-500 w-20 shrink-0">due {fmtDate(p.dueDate, 'MMM d')}</span>
                        <span className="flex-1 min-w-0"><span className="text-gray-200">{p.description}</span>{(p.for || p.payee) && <span className="block text-xs text-gray-500 truncate">{[p.for, p.payee && `to ${p.payee}`].filter(Boolean).join(' · ')}</span>}</span>
                        <span className="text-gray-200 tabular-nums">{fmtMoney(p.amount)}</span>
                        <button onClick={() => setPaying(p)} className="text-xs text-amber-400 hover:text-amber-300">Paid</button>
                        <button onClick={() => { if (confirm('Remove this?')) void deletePlannedSpend(p.id); }} className="text-xs text-gray-500 hover:text-red-400">✕</button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-4">
              <Groups title="Regular costs" total={d.regular.total} groups={d.regular.groups} lines={d.outs.filter(o => o.kind === 'regular')} open={open} setOpen={setOpen} />
              <Groups title="Came in" total={d.in.total} groups={d.in.groups} lines={d.ins} open={open} setOpen={setOpen} income />
              {d.oneTime.groups.some(g => g.group === 'Projects') && (
                <p className="text-xs text-gray-500">Money sent to a project is kept on <Link to="/projects" className="text-amber-400 hover:text-amber-300">Projects</Link>, with each transfer's fee and rate.</p>
              )}
            </div>
          </div>
          <p className="text-xs text-gray-600 mt-5 max-w-3xl">
            Built from what is in Sollux: rent and income logged, bills and loans paid, card payments, property tax payments, expenses, cash and app spending, and money sent to projects.
            Money that left your bank with no record here is not counted — the Bank check lists it from your bank's own lines.
          </p>
        </>
      )}

      {adding === 'cost' && <CostForm onClose={() => setAdding(null)} />}
      {adding === 'income' && <IncomeForm onClose={() => setAdding(null)} onSaved={id => { if (id) startFrom(id); }} />}
      {paying && <PayForm p={paying} onClose={() => setPaying(null)} />}
    </div>
  );
}

function Row({ label, value, note, strong }: { label: string; value: number | null; note?: string; strong?: boolean }) {
  return (
    <div className={`flex justify-between gap-3 ${strong ? 'pt-1 font-semibold' : ''}`} style={strong ? { borderTop: '1px solid rgba(255,255,255,0.1)' } : undefined}>
      <span className={strong ? 'text-white' : 'text-gray-400'}>{label}{note ? <span className="text-gray-500"> · {note}</span> : null}</span>
      {value != null && <span className={`tabular-nums ${value < 0 ? 'text-gray-200' : strong ? 'text-emerald-400' : 'text-gray-200'}`}>{value < 0 ? `−${fmtMoney(-value)}` : fmtMoney(value)}</span>}
    </div>
  );
}

function Tile({ label, value, hint, accent, tone }: { label: string; value: number; hint: string; accent?: boolean; tone?: 'good' | 'bad' }) {
  return (
    <div className="rounded-xl px-4 py-3" style={{ ...card, ...(accent ? { border: '1px solid rgba(245,166,35,0.3)' } : {}) }}>
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-xl font-semibold tabular-nums mt-0.5 ${tone === 'bad' ? 'text-red-400' : tone === 'good' ? 'text-emerald-400' : 'text-white'}`}>{fmtMoney(Math.abs(value))}</p>
      <p className="text-[11px] text-gray-600 mt-0.5">{hint}</p>
    </div>
  );
}

/** Where what came in went: the regular costs, the one-time costs and what is left, as shares of one bar. */
function SplitBar({ regular, oneTime, left }: { regular: number; oneTime: number; left: number }) {
  const total = regular + oneTime + Math.max(0, left);
  if (total <= 0) return null;
  const pct = (n: number) => `${Math.max(0, (n / total) * 100)}%`;
  return (
    <div>
      <div className="flex h-3 rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.06)' }} aria-label="Where it went">
        <div style={{ width: pct(regular), background: '#6b7280' }} title={`Regular costs ${fmtMoney(regular)}`} />
        <div style={{ width: pct(oneTime), background: '#d28e05' }} title={`One-time costs ${fmtMoney(oneTime)}`} />
        {left > 0 && <div style={{ width: pct(left), background: 'rgba(52,211,153,0.55)' }} title={`Left ${fmtMoney(left)}`} />}
      </div>
      <div className="flex gap-4 text-[11px] text-gray-500 mt-1.5 flex-wrap">
        <span><span className="inline-block w-2 h-2 rounded-sm mr-1 align-middle" style={{ background: '#6b7280' }} />Regular {Math.round((regular / total) * 100)}%</span>
        <span><span className="inline-block w-2 h-2 rounded-sm mr-1 align-middle" style={{ background: '#d28e05' }} />One-time {Math.round((oneTime / total) * 100)}%</span>
        {left > 0 && <span><span className="inline-block w-2 h-2 rounded-sm mr-1 align-middle" style={{ background: 'rgba(52,211,153,0.55)' }} />Left {Math.round((left / total) * 100)}%</span>}
      </div>
    </div>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button onClick={onClick} className={`text-xs px-2 py-1 rounded-md ${on ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-white'}`} style={on ? undefined : { background: 'rgba(255,255,255,0.04)' }}>{children}</button>;
}

function OutRow({ o }: { o: FlowOut }) {
  return (
    <div className="flex items-center gap-3 py-2 text-sm">
      <span className="text-xs text-gray-500 w-16 shrink-0">{fmtDate(o.date, 'MMM d')}</span>
      <span className="flex-1 min-w-0">
        <span className="text-gray-200">{o.what}</span>
        <span className="block text-xs text-gray-500 truncate">{[o.group, o.for, o.how].filter(Boolean).join(' · ')}</span>
      </span>
      <span className="text-gray-200 tabular-nums">{fmtMoney(o.amount)}</span>
    </div>
  );
}

function Groups({ title, total, groups, lines, open, setOpen, income }: {
  title: string; total: number; groups: { group: string; total: number; count: number }[]; lines: (FlowOut | FlowIn)[];
  open: Record<string, boolean>; setOpen: (f: (o: Record<string, boolean>) => Record<string, boolean>) => void; income?: boolean;
}) {
  return (
    <div className="rounded-xl p-4" style={card}>
      <p className="text-sm font-semibold text-white mb-2">{title} · {fmtMoney(total)}</p>
      {groups.length === 0 && <p className="text-xs text-gray-500">Nothing in these dates.</p>}
      {groups.map(g => {
        const key = `${title}|${g.group}`;
        return (
          <div key={g.group} className="py-1" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
            <button onClick={() => setOpen(o => ({ ...o, [key]: !o[key] }))} className="w-full flex justify-between gap-2 text-sm text-left">
              <span className="text-gray-300">{open[key] ? '▾' : '▸'} {g.group} <span className="text-gray-600 text-xs">{g.count}</span></span>
              <span className={`tabular-nums ${income ? 'text-emerald-400' : 'text-gray-200'}`}>{fmtMoney(g.total)}</span>
            </button>
            {open[key] && (
              <div className="pl-4 mt-1 mb-1 space-y-0.5">
                {lines.filter(l => l.group === g.group).map(l => (
                  <div key={l.ref} className="flex justify-between gap-2 text-xs">
                    <span className="text-gray-500 truncate">{fmtDate(l.date, 'MMM d')} · {l.what}{'for' in l && l.for ? ` · ${l.for}` : ''}</span>
                    <span className="text-gray-300 tabular-nums">{fmtMoney(l.amount)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** A one-time cost: for a property, a project, or personal — paid already, or still to pay (Coming up). */
function CostForm({ onClose }: { onClose: () => void }) {
  const [properties, setProperties] = useState<{ id: string; name: string }[]>([]);
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [f, setF] = useState({ forWhat: 'property' as 'property' | 'project' | 'personal', propertyId: '', projectId: '', amount: '', date: todayISO(), description: '', kind: 'REPAIRS_MAINTENANCE', purpose: 'MATERIALS', payee: '', method: 'TapTap Send', later: false });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    getProperties().then((ps: any[]) => setProperties(ps.map(p => ({ id: p.id, name: p.nickname || p.address })))).catch(() => {});
    getProjects().then(ps => setProjects(ps.map((p: any) => ({ id: p.id, name: p.name })))).catch(() => {});
  }, []);
  const set = (patch: Partial<typeof f>) => setF(prev => ({ ...prev, ...patch }));
  async function save() {
    const amount = parseFloat(f.amount.replace(/[$,]/g, ''));
    if (!(amount > 0)) { setErr('Enter the amount.'); return; }
    if (!f.description.trim()) { setErr('Say what it was.'); return; }
    if (f.forWhat === 'property' && !f.propertyId) { setErr('Choose the property.'); return; }
    if (f.forWhat === 'project' && !f.projectId) { setErr('Choose the project, or add it on Projects first.'); return; }
    setSaving(true); setErr('');
    try {
      if (f.later) {
        await addPlannedSpend({ amount, dueDate: f.date, description: f.description.trim(), category: f.forWhat === 'project' ? f.purpose : f.kind,
          propertyId: f.forWhat === 'property' ? f.propertyId : null, projectId: f.forWhat === 'project' ? f.projectId : null, personal: f.forWhat === 'personal', payee: f.payee || null });
      } else if (f.forWhat === 'project') {
        await createTransfer(f.projectId, { date: f.date, amountUsd: amount, method: f.method || null, recipient: f.payee || null, purpose: f.purpose, notes: f.description.trim() });
      } else {
        await createExpense({ propertyId: f.forWhat === 'property' ? f.propertyId : null, category: f.kind, amount, date: f.date, vendor: f.payee || null, description: f.description.trim(),
          isCapEx: f.kind === 'CAPITAL_IMPROVEMENT', isPersonal: f.forWhat === 'personal' } as any);
      }
      onClose();
    } catch (e) { setErr(describeApiError(e, 'Could not save it.')); }
    finally { setSaving(false); }
  }
  const label = 'block text-xs text-gray-500 mb-1';
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.55)' }} onClick={onClose}>
      <div className="w-full max-w-md rounded-xl p-5 space-y-3 max-h-[90vh] overflow-y-auto" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <div>
            <p className="font-semibold text-white">One-time cost</p>
            <p className="text-xs text-gray-500">Not a monthly bill: a repair, materials, a demolition, a tax installment, money sent to a project.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs w-fit">
          {(['property', 'project', 'personal'] as const).map(k => (
            <button key={k} onClick={() => set({ forWhat: k })} className={`px-3 py-1.5 ${f.forWhat === k ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-white'}`}>{k === 'property' ? 'A property' : k === 'project' ? 'A project' : 'Personal'}</button>
          ))}
        </div>
        {f.forWhat === 'property' && (
          <div><label className={label}>Property</label>
            <select className="input-dark w-full text-sm" value={f.propertyId} onChange={e => set({ propertyId: e.target.value })}>
              <option value="">Choose…</option>{properties.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select></div>
        )}
        {f.forWhat === 'project' && (
          <div><label className={label}>Project</label>
            {projects.length ? (
              <select className="input-dark w-full text-sm" value={f.projectId} onChange={e => set({ projectId: e.target.value })}>
                <option value="">Choose…</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            ) : <p className="text-xs text-gray-400">No projects yet — <Link to="/projects" className="text-amber-400 hover:text-amber-300">add it on Projects</Link> (a build abroad, with its budget), then come back.</p>}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <div><label className={label}>Amount</label><input className="input-dark w-full text-sm" inputMode="decimal" placeholder="0.00" value={f.amount} onChange={e => set({ amount: e.target.value })} /></div>
          <div><label className={label}>{f.later ? 'Due' : 'Paid on'}</label><input type="date" className="input-dark w-full text-sm" value={f.date} onChange={e => set({ date: e.target.value })} /></div>
          <div className="col-span-2"><label className={label}>What it was</label><input className="input-dark w-full text-sm" placeholder={f.forWhat === 'project' ? 'Second floor slab' : 'Demolition and excavation — first half'} value={f.description} onChange={e => set({ description: e.target.value })} /></div>
          {f.forWhat === 'project' ? (
            <>
              <div><label className={label}>For</label><select className="input-dark w-full text-sm" value={f.purpose} onChange={e => set({ purpose: e.target.value })}>{Object.entries(TRANSFER_PURPOSE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
              <div><label className={label}>Sent by</label><select className="input-dark w-full text-sm" value={f.method} onChange={e => set({ method: e.target.value })}>{PROJECT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}</select></div>
            </>
          ) : (
            <div className="col-span-2"><label className={label}>Kind</label><select className="input-dark w-full text-sm" value={f.kind} onChange={e => set({ kind: e.target.value })}>{COST_KINDS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          )}
          <div className="col-span-2"><label className={label}>{f.forWhat === 'project' ? 'Sent to' : 'Paid to'}</label><input className="input-dark w-full text-sm" placeholder={f.forWhat === 'project' ? 'Who received it' : 'Who was paid'} value={f.payee} onChange={e => set({ payee: e.target.value })} /></div>
        </div>
        {f.kind === 'PROPERTY_TAX' && f.forWhat !== 'project' && (
          <p className="text-xs text-gray-400">To mark the county's installment paid as well, log it from <Link to="/taxes" className="text-amber-400 hover:text-amber-300">Taxes → Log a tax payment</Link> instead — it shows here either way.</p>
        )}
        <label className="flex items-center gap-2 text-sm text-gray-300">
          <input type="checkbox" checked={f.later} onChange={e => set({ later: e.target.checked })} /> Not paid yet — it is coming up
        </label>
        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-sm">Cancel</button>
          <button onClick={() => void save()} disabled={saving} className="btn btn-primary text-sm">{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </Overlay>
  );
}

/** Money that came in outside rent: a large check, a sale, a loan received — what one-time costs come out of. */
function IncomeForm({ onClose, onSaved }: { onClose: () => void; onSaved: (id: string | null) => void }) {
  const [f, setF] = useState({ amount: '', date: todayISO(), description: '', category: 'OTHER', method: 'Check', recurring: false });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const set = (patch: Partial<typeof f>) => setF(prev => ({ ...prev, ...patch }));
  async function save() {
    const amount = parseFloat(f.amount.replace(/[$,]/g, ''));
    if (!(amount > 0)) { setErr('Enter the amount.'); return; }
    setSaving(true); setErr('');
    try {
      const made: any = await createOtherIncome({ category: f.category as any, description: f.description.trim() || undefined, amount, receivedDate: f.date, method: f.method || undefined, isRecurring: f.recurring });
      onSaved(amount >= 1000 && !f.recurring ? made?.id ?? null : null);
      onClose();
    } catch (e) { setErr(describeApiError(e, 'Could not save it.')); }
    finally { setSaving(false); }
  }
  const label = 'block text-xs text-gray-500 mb-1';
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.55)' }} onClick={onClose}>
      <div className="w-full max-w-md rounded-xl p-5 space-y-3" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <div>
            <p className="font-semibold text-white">Money in</p>
            <p className="text-xs text-gray-500">Outside rent: a large check, a sale, a loan received. From $1,000 up you can start Where it went from it.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div><label className={label}>Amount</label><input className="input-dark w-full text-sm" inputMode="decimal" placeholder="0.00" value={f.amount} onChange={e => set({ amount: e.target.value })} /></div>
          <div><label className={label}>Came in on</label><input type="date" className="input-dark w-full text-sm" value={f.date} onChange={e => set({ date: e.target.value })} /></div>
          <div className="col-span-2"><label className={label}>What it was</label><input className="input-dark w-full text-sm" placeholder="Check from the sale" value={f.description} onChange={e => set({ description: e.target.value })} /></div>
          <div className="col-span-2"><label className={label}>Kind</label><select className="input-dark w-full text-sm" value={f.category} onChange={e => set({ category: e.target.value })}>{INCOME_KINDS.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
          <div className="col-span-2"><label className={label}>How</label><input className="input-dark w-full text-sm" placeholder="Check, transfer, cash…" value={f.method} onChange={e => set({ method: e.target.value })} /></div>
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-300"><input type="checkbox" checked={f.recurring} onChange={e => set({ recurring: e.target.checked })} /> Comes every month (regular income)</label>
        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-sm">Cancel</button>
          <button onClick={() => void save()} disabled={saving} className="btn btn-primary text-sm">{saving ? 'Saving…' : 'Save'}</button>
        </div>
      </div>
    </Overlay>
  );
}

/** A coming-up cost paid: the day, the amount, how it was sent (for a project). */
function PayForm({ p, onClose }: { p: PlannedSpendT; onClose: () => void }) {
  const [date, setDate] = useState(todayISO());
  const [amount, setAmount] = useState(String(p.amount));
  const [method, setMethod] = useState('TapTap Send');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  async function save() {
    const a = parseFloat(amount.replace(/[$,]/g, ''));
    if (!(a > 0)) { setErr('Enter the amount.'); return; }
    setSaving(true); setErr('');
    try { await payPlannedSpend(p.id, { date, amount: a, method: p.projectId ? method : null }); onClose(); }
    catch (e) { setErr(describeApiError(e, 'Could not mark it paid.')); }
    finally { setSaving(false); }
  }
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.55)' }} onClick={onClose}>
      <div className="w-full max-w-sm rounded-xl p-5 space-y-3" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <p className="font-semibold text-white">Paid: {p.description}</p>
        <div className="grid grid-cols-2 gap-3">
          <label className="block"><span className="block text-xs text-gray-500 mb-1">Paid on</span><input type="date" className="input-dark w-full text-sm" value={date} onChange={e => setDate(e.target.value)} /></label>
          <label className="block"><span className="block text-xs text-gray-500 mb-1">Amount</span><input className="input-dark w-full text-sm" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></label>
          {p.projectId && <label className="block col-span-2"><span className="block text-xs text-gray-500 mb-1">Sent by</span><select className="input-dark w-full text-sm" value={method} onChange={e => setMethod(e.target.value)}>{PROJECT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}</select></label>}
        </div>
        {err && <p className="text-xs text-red-400">{err}</p>}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-sm">Cancel</button>
          <button onClick={() => void save()} disabled={saving} className="btn btn-primary text-sm">{saving ? 'Saving…' : 'Mark paid'}</button>
        </div>
      </div>
    </Overlay>
  );
}
