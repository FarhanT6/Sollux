import { useState } from 'react';
import { Link } from 'react-router-dom';
import { setRentFigure, type RentForecast, type TenantForecast } from '../../api/client';
import { describeApiError } from '../../lib/apiError';
import { fmtDate } from '../../lib/date';
import { k0, rentGroups, type RentGroup } from '../../lib/forecast';
import { fmtMoney } from '../../lib/money';

/**
 * What each tenant is likely to pay in a month and why (backend lib/rentForecast.ts), the ones not expected in full
 * first, with their last six months beside it. The owner's own figure for a tenant — for this month or every month —
 * replaces what their record says until it is cleared.
 */

const GROUPS: Record<RentGroup, { label: string; hint: string; cls: string }> = {
  NONE: { label: 'Nothing expected', hint: 'nothing more is counted from these', cls: 'text-red-400' },
  PART: { label: 'Part expected', hint: 'counted at what they usually pay', cls: 'text-amber-400' },
  FULL: { label: 'In full', hint: 'expected to pay the month', cls: 'text-emerald-400' },
  IN: { label: 'Paid', hint: 'the month is in', cls: 'text-emerald-400' },
};
const STATE = {
  full: { cls: 'bg-emerald-500', word: 'paid in full' },
  part: { cls: 'bg-amber-500', word: 'paid part' },
  none: { cls: 'bg-red-500', word: 'paid nothing' },
} as const;

/** The last six months, oldest first. The height says it as well as the color: full, half, a stub. */
function Record6({ t }: { t: TenantForecast }) {
  if (!t.record.length) return <span className="text-[11px] text-gray-600">no record</span>;
  const words = t.record.map(r => `${fmtDate(`${r.month}-01`, 'MMM')}: ${STATE[r.state].word}${r.state === 'part' ? ` (${k0(r.paid)} of ${k0(r.due)})` : ''}`).join('\n');
  return (
    <span className="inline-flex items-end gap-0.5 h-3.5" title={words} role="img" aria-label={`Last ${t.record.length} months. ${words.replace(/\n/g, '. ')}`}>
      {t.record.map(r => <span key={r.month} className={`w-1.5 rounded-sm ${STATE[r.state].cls} ${r.state === 'full' ? 'h-3.5' : r.state === 'part' ? 'h-2' : 'h-1'}`} />)}
    </span>
  );
}

export default function RentForecastList({ tenants, month, showProperty = true, onSaved }: { tenants: TenantForecast[]; month: string; showProperty?: boolean; onSaved: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const groups = rentGroups(tenants, month);
  if (!groups.length) return <p className="text-sm text-gray-500 py-6 text-center">No rent is owed for {fmtDate(`${month}-01`, 'MMMM yyyy')}.</p>;
  return (
    <div className="space-y-5">
      {groups.map(g => {
        const G = GROUPS[g.key];
        const due = g.rows.reduce((s, t) => s + t.months[month].due, 0), likely = g.rows.reduce((s, t) => s + t.months[month].likely, 0);
        return (
          <section key={g.key}>
            <div className="flex items-baseline justify-between gap-3 pb-1.5 border-b border-white/10">
              <p className="text-xs"><span className={`font-semibold ${G.cls}`}>{G.label}</span> <span className="text-gray-500">· {g.rows.length} · {G.hint}</span></p>
              <p className="text-xs tabular-nums text-gray-400 whitespace-nowrap"><span className="text-gray-200 font-medium">{k0(likely)}</span> of {k0(due)}</p>
            </div>
            <ul>
              {g.rows.map(t => {
                const f = t.months[month];
                return (
                  <li key={t.leaseId} className="py-2.5 border-b border-white/5">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm">
                          {t.tenantId ? <Link to={`/tenants/${t.tenantId}`} className="text-gray-100 hover:text-amber-400 font-medium">{t.tenant}</Link> : <span className="text-gray-100 font-medium">{t.tenant}</span>}
                          <span className="text-xs text-gray-500"> {t.unit}{showProperty ? ` · ${t.property}` : ''}</span>
                        </p>
                        <p className="text-xs text-gray-400 mt-0.5">{f.why}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-sm tabular-nums font-semibold text-gray-100">{fmtMoney(f.likely)}</p>
                        <p className="text-[11px] tabular-nums text-gray-500">of {fmtMoney(f.due)}{f.back > 0.5 ? ` + back rent` : ''}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 mt-1.5">
                      <Record6 t={t} />
                      {f.basis === 'OWNER' && <span className="text-[11px] text-amber-400">your figure</span>}
                      <button className="text-[11px] text-amber-400 hover:text-amber-300 ml-auto" onClick={() => setEditing(e => (e === t.leaseId ? null : t.leaseId))}>
                        {editing === t.leaseId ? 'Close' : f.basis === 'OWNER' ? 'Change your figure…' : 'I expect something else…'}
                      </button>
                    </div>
                    {editing === t.leaseId && <FigureForm t={t} f={f} month={month} onDone={() => { setEditing(null); onSaved(); }} />}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function FigureForm({ t, f, month, onDone }: { t: TenantForecast; f: RentForecast; month: string; onDone: () => void }) {
  const mine = t.figures.find(x => x.month === month) ?? t.figures.find(x => x.month === null) ?? null;
  const [amount, setAmount] = useState(mine ? String(mine.amount) : '');
  const [every, setEvery] = useState(mine ? mine.month === null : false);
  const [note, setNote] = useState(mine?.note ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const name = fmtDate(`${month}-01`, 'MMMM');
  const typed = parseFloat(amount), ok = Number.isFinite(typed) && typed >= 0;

  async function send(run: () => Promise<unknown>) {
    setBusy(true); setErr('');
    try { await run(); onDone(); }
    catch (e) { setErr(describeApiError(e, 'Could not save it.')); setBusy(false); }
  }
  const save = () => send(() => setRentFigure(t.leaseId, { month: every ? null : month, amount: typed, note: note.trim() || null }));
  const clear = () => send(() => setRentFigure(t.leaseId, { month: mine!.month, amount: null }));

  return (
    <form className="mt-2.5 rounded-lg p-3 space-y-2.5" style={{ background: 'rgba(255,255,255,0.03)' }} onSubmit={e => { e.preventDefault(); if (ok && !busy) void save(); }}>
      <label className="block text-xs text-gray-400">
        Everything you expect from {t.tenant} in the month, back rent included
        <input type="number" min={0} step="0.01" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder={f.due.toFixed(2)} className="input-dark text-sm w-40 mt-1 block" />
      </label>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-gray-300">
        <label className="flex items-center gap-1.5"><input type="radio" checked={!every} onChange={() => setEvery(false)} className="accent-amber-500" />{name} only</label>
        <label className="flex items-center gap-1.5"><input type="radio" checked={every} onChange={() => setEvery(true)} className="accent-amber-500" />Every month, until I change it</label>
      </div>
      <input value={note} onChange={e => setNote(e.target.value)} maxLength={300} placeholder="Why (optional): agreed to $500 a month until spring" className="input-dark text-sm w-full" />
      {err && <p className="text-xs text-red-400">{err}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={!ok || busy} className="btn-primary text-xs px-3 py-1.5 disabled:opacity-40">{busy ? 'Saving…' : 'Save'}</button>
        {mine && <button type="button" disabled={busy} onClick={() => void clear()} className="btn text-xs">Go back to their record</button>}
      </div>
    </form>
  );
}
