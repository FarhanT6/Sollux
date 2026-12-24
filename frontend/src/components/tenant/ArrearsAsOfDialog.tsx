import { useEffect, useState } from 'react';
import { arrearsAsOf, type ArrearsAsOf } from '../../api/client';
import { describeApiError } from '../../lib/apiError';
import { fmtMoney } from '../../lib/money';
import { fmtDate, lastMonthISO, todayISO } from '../../lib/date';
import Overlay from '../ui/Overlay';

type Mode = 'total' | 'dated';

/** The first day after a month ends: "2026-06" → "2026-07-01". */
const dayAfter = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
};
const monthsBetween = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7));
const monthWords = (m: string) => fmtDate(`${m}-01`, 'MMMM yyyy');

/**
 * Back rent from a figure you know, with the working shown before anything is saved:
 * - what the tenant owes in all today, this month included — the figure an owner keeps; this month's rent still owed
 *   is counted on its own, so back rent is the rest;
 * - or a dated figure — the total on a 3-day notice, a ledger's balance at a month's end — carried forward with what
 *   Sollux has on record since: payments made on or after its date come off; months that have ended since go on, less
 *   what was paid toward them. Its date follows the month it covers (the day after) until a notice date is typed:
 *   dated today, a balance from June took none of the payments since off and read $8,000 for $2,300.
 */
export default function ArrearsAsOfDialog({ leaseId, tenant, onClose, onSaved }: { leaseId: string; tenant: string; onClose: () => void; onSaved: () => void }) {
  const [mode, setMode] = useState<Mode>('total');
  const [amount, setAmount] = useState('');
  const [through, setThrough] = useState(lastMonthISO());
  const [asOf, setAsOf] = useState(dayAfter(lastMonthISO()));
  const [asOfTyped, setAsOfTyped] = useState(false);
  const [preview, setPreview] = useState<ArrearsAsOf | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const n = parseFloat(amount);
  const body = mode === 'total' ? { amount: n, total: true } : { amount: n, through, asOf };

  useEffect(() => {
    setPreview(null); setErr('');
    if (!(n >= 0) || (mode === 'dated' && (!through || !asOf))) return;
    const t = setTimeout(() => {
      arrearsAsOf(leaseId, body).then(setPreview).catch(e => setErr(describeApiError(e, 'Could not work it out.')));
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaseId, n, mode, through, asOf]);

  async function save() {
    setBusy(true);
    try { await arrearsAsOf(leaseId, { ...body, save: true }); onSaved(); onClose(); }
    catch (e) { setErr(describeApiError(e, 'Could not save it.')); }
    finally { setBusy(false); }
  }

  // A figure dated well after the rent it covers: were the payments in between already in it?
  const late = mode === 'dated' && through && asOf ? monthsBetween(through, asOf.slice(0, 7)) : 0;
  const seg = (on: boolean) => `px-3 py-1.5 ${on ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-gray-200'}`;
  const inAll = preview ? Math.round((preview.balance + (preview.thisMonth ?? 0)) * 100) / 100 : null;

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="w-full max-w-lg rounded-xl p-5 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <div>
            <p className="text-sm font-semibold text-white">Set back rent — {tenant}</p>
            <p className="text-xs text-gray-500 mt-0.5">From a figure you know. Sollux shows the working before anything is saved.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs w-fit">
          <button onClick={() => setMode('total')} className={seg(mode === 'total')}>What’s owed now, in all</button>
          <button onClick={() => setMode('dated')} className={seg(mode === 'dated')}>A notice or an older figure</button>
        </div>

        {mode === 'total' ? (
          <div className="text-xs">
            <label className="block"><span className="text-gray-400">Owed today, everything — this month’s rent included</span>
              <input type="number" min={0} step="0.01" className="input-dark w-full text-sm mt-1" placeholder="2300" value={amount} onChange={e => setAmount(e.target.value)} autoFocus /></label>
            <p className="text-[11px] text-gray-600 mt-1.5">The figure you keep for what’s owed right now. This month’s rent still owed is counted on its own; back rent is the rest.</p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-2 text-xs">
              <label className="block"><span className="text-gray-400">Owed</span>
                <input type="number" min={0} step="0.01" className="input-dark w-full text-sm mt-1" placeholder="22550" value={amount} onChange={e => setAmount(e.target.value)} autoFocus /></label>
              <label className="block"><span className="text-gray-400">For rent through</span>
                <input type="month" className="input-dark w-full text-sm mt-1" value={through} max={lastMonthISO()}
                  onChange={e => { if (!e.target.value) return; setThrough(e.target.value); if (!asOfTyped) setAsOf(dayAfter(e.target.value)); }} /></label>
              <label className="block"><span className="text-gray-400">As of</span>
                <input type="date" className="input-dark w-full text-sm mt-1" value={asOf} max={todayISO()} onChange={e => { if (e.target.value) { setAsOf(e.target.value); setAsOfTyped(true); } }} /></label>
            </div>
            <p className="text-[11px] text-gray-600">The day the figure was true: the day after the month it covers for a balance you kept, or a 3-day notice’s date. Payments made on or after it come off; payments before it are taken as already in the figure.</p>
            {late >= 2 && (
              <div className="rounded-lg p-2.5 text-xs text-amber-200" style={{ background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.25)' }}>
                This figure is dated {late} months after the rent it covers, so the payments between {monthWords(dayAfter(through).slice(0, 7))} and {fmtDate(asOf)} are taken as already in it — only a 3-day notice dated then would be.
                {' '}If {n >= 0 ? fmtMoney(n) : 'it'} is what was owed at the end of {monthWords(through)}, date it {fmtDate(dayAfter(through))}.
                <button onClick={() => { setAsOf(dayAfter(through)); setAsOfTyped(false); }} className="ml-2 text-amber-400 hover:text-amber-300 underline">Date it {fmtDate(dayAfter(through))}</button>
              </div>
            )}
          </>
        )}

        {err && <p className="text-xs text-red-400">{err}</p>}
        {preview && (
          <div className="rounded-lg p-3 text-xs space-y-1" style={{ background: 'rgba(255,255,255,0.03)' }}>
            <div className="flex justify-between text-gray-300"><span>{mode === 'total' ? 'Owed today, in all' : `Owed through ${monthWords(through)}, as of ${fmtDate(asOf)}`}</span><span className="tabular-nums">{fmtMoney(n)}</span></div>
            {preview.lines.map((l, i) => (
              <div key={i} className="flex justify-between text-gray-400">
                <span>{mode === 'total' ? l.label : `${fmtDate(l.date)} · ${l.label}`}</span>
                <span className={`tabular-nums ${l.amount < 0 ? 'text-emerald-400' : 'text-red-400'}`}>{l.amount < 0 ? '−' : '+'}{fmtMoney(Math.abs(l.amount))}</span>
              </div>
            ))}
            <div className="flex justify-between text-white font-semibold pt-1 border-t border-white/10"><span>Back rent now</span><span className="tabular-nums">{fmtMoney(preview.balance)}</span></div>
            {inAll != null && preview.thisMonth > 0.004 && (
              <div className="flex justify-between text-gray-300"><span>With this month’s {fmtMoney(preview.thisMonth)} still owed, in all</span><span className="tabular-nums">{fmtMoney(inAll)}</span></div>
            )}
            {mode === 'total' && n >= 0 && preview.thisMonth - n > 0.004 && (
              <p className="text-amber-300">That is less than this month’s rent still owed: log the payment made for this month instead, and back rent will be nothing.</p>
            )}
            <p className="text-gray-500">Sollux has {fmtMoney(preview.current)} in back rent now{Math.abs(preview.current - preview.balance) > 0.5 ? ` — ${fmtMoney(Math.abs(preview.current - preview.balance))} ${preview.current > preview.balance ? 'too high' : 'too low'}` : ' — it matches'}.</p>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn text-sm">Cancel</button>
          <button onClick={() => void save()} disabled={!preview || busy} className="btn-primary text-sm px-4 py-2 disabled:opacity-40">{busy ? 'Saving…' : preview ? `Set back rent to ${fmtMoney(preview.balance)}` : 'Set back rent'}</button>
        </div>
      </div>
    </Overlay>
  );
}
