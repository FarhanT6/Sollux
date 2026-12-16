import { useMemo, useState } from 'react';
import { startWalletsFresh, type WalletsT } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { openingFromNow, recordedBalanceOn } from '../../lib/walletPeriods';
import Overlay from '../ui/Overlay';

/**
 * Start fresh from a day (backend startFresh): each wallet ticked counts from it with the balance it had
 * then. Nothing is deleted — what came before stays listed as history. For an owner who lost track for
 * a while: the balance that day can be typed, or what they have now, and Sollux works back to the day
 * from what is recorded since.
 */
export default function WalletFreshStart({ data, only, onClose, onSaved }: {
  data: WalletsT;
  /** Opened from one wallet: only it is ticked. */
  only?: string;
  onClose: () => void;
  onSaved: (d: WalletsT) => void;
}) {
  const today = todayISO();
  const [date, setDate] = useState(`${today.slice(0, 7)}-01`);
  const [picked, setPicked] = useState<Set<string>>(new Set(only ? [only] : data.wallets.map(w => w.id)));
  // What was typed, per wallet: the balance that day, or what is there now.
  const [typed, setTyped] = useState<Record<string, { then?: string; now?: string }>>({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const rows = useMemo(() => data.wallets.map(w => {
    const t = typed[w.id] ?? {};
    const recorded = recordedBalanceOn(w, date);
    // What is recorded from the day to today: the balance then plus this is the balance now.
    const since = -openingFromNow(w, date, 0);
    const sinceThen = (opening: number) => Math.round((opening + since) * 100) / 100;
    let then: number | null = null;
    if (t.then !== undefined && t.then !== '') then = Number(t.then);
    else if (t.now !== undefined && t.now !== '') then = openingFromNow(w, date, Number(t.now));
    else then = recorded;
    const now = then == null ? null : sinceThen(then);
    return { w, recorded, then, now, t };
  }), [data, typed, date, today]);

  const set = (id: string, which: 'then' | 'now', v: string) => setTyped(x => ({ ...x, [id]: { [which]: v } }));
  const toggle = (id: string) => setPicked(p => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  async function save() {
    const chosen = rows.filter(r => picked.has(r.w.id));
    if (!chosen.length) { setErr('Tick at least one.'); return; }
    if (!date || date > today) { setErr('Pick a day that has come.'); return; }
    setSaving(true); setErr('');
    try {
      onSaved(await startWalletsFresh(date, chosen.map(r => ({ walletId: r.w.id, openingBalance: r.then ?? 0 }))));
    } catch (e) { setErr(describeApiError(e, 'Not saved.')); setSaving(false); }
  }

  const label = fmtDate(date, 'MMM d, yyyy');
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)', paddingTop: 'calc(16px + var(--safe-top))', paddingBottom: 'calc(16px + var(--safe-bottom))' }} onClick={onClose}>
      <div className="w-full max-w-2xl max-h-full flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="p-5 pb-3 flex items-start justify-between gap-3 flex-shrink-0">
          <div>
            <p className="text-sm font-semibold text-white">Start fresh from a date</p>
            <p className="text-xs text-gray-500 mt-0.5">Everything before {label} stays listed under each wallet as history — nothing is deleted — but stops counting in its balance. From {label} on, the balance is what you had that day plus what&rsquo;s recorded since.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto min-h-0 flex-1 space-y-3 text-sm" style={{ overscrollBehavior: 'contain' }}>
          <label className="block">
            <span className="block text-xs text-gray-400 mb-1">Start counting from</span>
            <input type="date" className="input-dark text-sm" value={date} max={today} onChange={e => { setDate(e.target.value); setTyped({}); }} />
          </label>
          <p className="text-xs text-gray-500">For each one, type what you had on {label} — or, if you don&rsquo;t know, what you have now and Sollux works back to {label} from what&rsquo;s recorded since.</p>
          <div className="space-y-2">
            {rows.map(({ w, recorded, then, now, t }) => {
              const on = picked.has(w.id);
              return (
                <div key={w.id} className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="flex items-center gap-2 mr-auto min-w-[8rem] cursor-pointer">
                      <input type="checkbox" checked={on} onChange={() => toggle(w.id)} />
                      <span className="text-gray-200">{w.label}</span>
                      <span className="text-xs text-gray-500">now {fmtMoney(w.balance)}</span>
                    </label>
                    <label className={on ? '' : 'opacity-40'}>
                      <span className="block text-[11px] text-gray-500 mb-0.5">Had on {fmtDate(date, 'MMM d')}</span>
                      <input type="number" step="0.01" disabled={!on} className="input-dark text-sm w-32" placeholder="0.00"
                        value={t.then ?? (t.now !== undefined && then != null ? String(then) : recorded != null && t.now === undefined ? String(recorded) : '')}
                        onChange={e => set(w.id, 'then', e.target.value)} />
                    </label>
                    <label className={on ? '' : 'opacity-40'}>
                      <span className="block text-[11px] text-gray-500 mb-0.5">or have now</span>
                      <input type="number" step="0.01" disabled={!on} className="input-dark text-sm w-32" placeholder={now != null ? String(now) : '0.00'}
                        value={t.now ?? ''} onChange={e => set(w.id, 'now', e.target.value)} />
                    </label>
                  </div>
                  {on && (
                    <p className="text-[11px] text-gray-500 mt-1.5">
                      {t.now !== undefined && t.now !== '' && then != null
                        ? <>With {fmtMoney(Number(t.now))} now, you had {fmtMoney(then)} on {fmtDate(date, 'MMM d')} by what&rsquo;s recorded since.</>
                        : then != null && now != null
                          ? <>Starting with {fmtMoney(then)}, it holds {fmtMoney(now)} today by what&rsquo;s recorded since.</>
                          : <>Starting with $0.00 unless you type what you had.</>}
                      {recorded != null && t.then === undefined && t.now === undefined && <> (Sollux&rsquo;s records say {fmtMoney(recorded)} on {fmtDate(date, 'MMM d')}.)</>}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          {err && <p className="text-xs text-red-400">{err}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="btn text-xs">Cancel</button>
            <button onClick={() => void save()} disabled={saving || !picked.size} className="btn btn-primary text-xs disabled:opacity-40">
              {saving ? 'Saving…' : `Start ${picked.size === 1 ? data.wallets.find(w => picked.has(w.id))?.label ?? 'it' : `${picked.size} wallets`} fresh from ${fmtDate(date, 'MMM d')}`}
            </button>
          </div>
        </div>
      </div>
    </Overlay>
  );
}
