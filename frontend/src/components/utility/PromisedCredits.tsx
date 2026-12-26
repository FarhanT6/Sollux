import { useState } from 'react';
import { addPromisedCredit, deletePromisedCredit, updatePromisedCredit, type PromisedCreditT } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { billMonthName } from '../../lib/billMonths';

/**
 * Credits the provider promised on this account (services/promisedCredits.ts): a charge waived — a hauler's
 * contamination charge, a late fee taken off — that shows on a later bill. Logged here with what it was for, the day
 * it was agreed, a reference and the bill it should be on; while it waits it comes off Owed now. When that bill is
 * filed Sollux reads it: the credit is marked as on it (the line, or the balance it carried in), or, if it is not,
 * there is an alert and a to-do with the words to send.
 */
type Bill = { id: string; statementDate: string; billMonth?: string | null; billNth?: number | null };
type Draft = { id?: string; amount: string; reason: string; promisedOn: string; expectedBy: string; forStatementId: string; reference: string; notes: string };

const billName = (b: Bill | undefined) => (b ? (b.billMonth ? billMonthName(b.billMonth, b.billNth) : fmtDate(b.statementDate, 'MMM d, yyyy')) : null);
const STATUS: Record<PromisedCreditT['status'], { label: string; cls: string }> = {
  PENDING: { label: 'Waiting for the bill', cls: 'text-amber-300' },
  APPLIED: { label: 'On the bill', cls: 'text-emerald-400' },
  MISSING: { label: 'Not on the bill', cls: 'text-red-400' },
  CANCELLED: { label: 'Taken back', cls: 'text-gray-500' },
};

export default function PromisedCredits({ accountId, providerName, credits, bills, nextBillOn, cycleDays, open, onOpenChange, onChange, className = '' }: {
  accountId: string; providerName: string; credits: PromisedCreditT[]; bills: Bill[];
  /** When the next bill is expected (the account's next fetch) and how far apart its bills come: a new credit is checked by the first bill after the day it was agreed. */
  nextBillOn?: string | null; cycleDays?: number | null;
  /** The form, opened from the account's More menu too. */
  open: boolean; onOpenChange: (open: boolean) => void;
  onChange: (credits: PromisedCreditT[]) => void; className?: string;
}) {
  // The first bill expected after the day it was agreed: the next bill, a cycle on at a time (it was the next fetch's
  // day even when that had passed, before the day it was agreed).
  const billAfter = (agreed: string): string => {
    const step = Math.max(7, cycleDays ?? 30) * 86_400_000;
    let at = nextBillOn ? Date.parse(`${nextBillOn}T00:00:00Z`) : Date.parse(`${agreed}T00:00:00Z`) + step;
    const from = Date.parse(`${agreed}T00:00:00Z`);
    while (at <= from) at += step;
    return new Date(at).toISOString().slice(0, 10);
  };
  const fresh = (): Draft => { const agreed = todayISO(); return { amount: '', reason: '', promisedOn: agreed, expectedBy: billAfter(agreed), forStatementId: '', reference: '', notes: '' }; };
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const editing = draft ?? (open ? fresh() : null);
  const set = (p: Partial<Draft>) => setDraft({ ...(editing ?? fresh()), ...p });
  const close = () => { setDraft(null); setErr(null); onOpenChange(false); };
  const recent = [...bills].sort((a, b) => b.statementDate.localeCompare(a.statementDate)).slice(0, 12);
  const named = (id: string | null) => billName(bills.find(b => b.id === id));

  async function save() {
    if (!editing) return;
    const amount = Number(editing.amount);
    if (!(amount > 0)) { setErr('Enter the amount of the credit.'); return; }
    if (!editing.reason.trim()) { setErr('Say what was waived.'); return; }
    setBusy(true); setErr(null);
    try {
      const fields = {
        amount, reason: editing.reason.trim(), promisedOn: editing.promisedOn || todayISO(), expectedBy: editing.expectedBy || null,
        forStatementId: editing.forStatementId || null, reference: editing.reference.trim() || null, notes: editing.notes.trim() || null,
      };
      onChange(editing.id ? await updatePromisedCredit(accountId, editing.id, fields) : await addPromisedCredit(accountId, fields));
      close();
    } catch (e) { setErr(describeApiError(e, 'Not saved.')); }
    finally { setBusy(false); }
  }
  async function act(c: PromisedCreditT, what: 'APPLIED' | 'CANCELLED' | 'PENDING' | 'delete') {
    if (what === 'delete' && !confirm(`Delete the ${fmtMoney(c.amount)} credit for ${c.reason}? It is forgotten, not checked.`)) return;
    setBusy(true); setErr(null);
    try { onChange(what === 'delete' ? await deletePromisedCredit(accountId, c.id) : await updatePromisedCredit(accountId, c.id, { status: what })); }
    catch (e) { setErr(describeApiError(e, 'Not saved.')); }
    finally { setBusy(false); }
  }

  if (!credits.length && !editing) return null;
  const input = 'input-dark text-sm w-full';
  const label = 'block text-xs text-gray-500 mb-1';
  const pending = credits.filter(c => c.status === 'PENDING').reduce((t, c) => t + c.amount, 0);
  return (
    <div className={`card p-4 space-y-3 ${className}`}>
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-sm font-medium text-white mr-auto">Credits promised</p>
        {pending > 0.005 && <p className="text-xs text-gray-400">{fmtMoney(pending)} waiting — left out of Owed now until the bill shows it</p>}
        {!editing && <button onClick={() => { setDraft(fresh()); onOpenChange(true); }} className="text-xs text-amber-400 hover:text-amber-300">+ Credit promised</button>}
      </div>

      {credits.map(c => {
        const st = STATUS[c.status];
        const checked = named(c.checkedStatementId);
        return (
          <div key={c.id} className="rounded-lg p-3 text-sm" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <span className="font-medium text-white tabular-nums">{fmtMoney(c.amount)}</span>
              <span className="text-gray-300 mr-auto">{c.reason}</span>
              <span className={`text-xs ${st.cls}`}>{c.status === 'APPLIED' && checked ? `On the ${checked} bill` : c.status === 'MISSING' && checked ? `Not on the ${checked} bill` : st.label}</span>
            </div>
            <p className="text-xs text-gray-500 mt-1">
              Agreed {fmtDate(c.promisedOn, 'MMM d, yyyy')}{c.reference ? ` · ref ${c.reference}` : ''}
              {c.forStatementId && named(c.forStatementId) ? ` · off the ${named(c.forStatementId)} bill` : ''}
              {c.status === 'PENDING' ? ` · Sollux checks ${c.expectedBy ? `the bill around ${fmtDate(c.expectedBy, 'MMM d, yyyy')}` : 'the next bill'}` : ''}
            </p>
            {c.checkNote && <p className={`text-xs mt-1 ${c.status === 'MISSING' ? 'text-red-300' : 'text-gray-400'}`}>{c.checkNote}</p>}
            {c.status === 'MISSING' && <p className="text-xs text-gray-400 mt-1">The account&apos;s to-do has the words to send {providerName}.</p>}
            {c.notes && <p className="text-xs text-gray-500 mt-1 italic">“{c.notes}”</p>}
            <div className="flex flex-wrap gap-3 mt-2 text-xs">
              {(c.status === 'PENDING' || c.status === 'MISSING') && <button disabled={busy} onClick={() => void act(c, 'APPLIED')} className="text-emerald-400 hover:text-emerald-300">It was credited</button>}
              {c.status !== 'PENDING' && <button disabled={busy} onClick={() => void act(c, 'PENDING')} className="text-gray-400 hover:text-white">Wait for the next bill again</button>}
              <button disabled={busy} onClick={() => setDraft({ id: c.id, amount: String(c.amount), reason: c.reason, promisedOn: c.promisedOn.slice(0, 10), expectedBy: c.expectedBy?.slice(0, 10) ?? '', forStatementId: c.forStatementId ?? '', reference: c.reference ?? '', notes: c.notes ?? '' })} className="text-gray-400 hover:text-white">Edit</button>
              {c.status !== 'CANCELLED' && <button disabled={busy} onClick={() => void act(c, 'CANCELLED')} className="text-gray-500 hover:text-white">They took it back</button>}
              <button disabled={busy} onClick={() => void act(c, 'delete')} className="text-gray-500 hover:text-red-400">Delete</button>
            </div>
          </div>
        );
      })}

      {editing && (
        <div className="rounded-lg p-3 space-y-3" style={{ background: 'rgba(245,166,35,0.05)', border: '1px solid rgba(245,166,35,0.2)' }}>
          <p className="text-xs text-gray-400">A charge {providerName} agreed to take off. It comes off Owed now while you wait, and Sollux checks the bill it should be on: marked as credited when it is there, or you get an alert and the words to send them when it is not. Several things waived? Add each one.</p>
          <div className="grid grid-cols-2 md:grid-cols-6 gap-3 items-end">
            <div><span className={label}>Amount</span><input type="number" step="0.01" className={input} value={editing.amount} onChange={e => set({ amount: e.target.value })} /></div>
            <div className="col-span-2 md:col-span-3"><span className={label}>What was waived</span><input className={input} value={editing.reason} maxLength={200} onChange={e => set({ reason: e.target.value })} placeholder="e.g. Contamination charge" /></div>
            <div className="col-span-2"><span className={label}>Off which bill (optional)</span>
              <select className={input} value={editing.forStatementId} onChange={e => set({ forStatementId: e.target.value })}>
                <option value="">—</option>{recent.map(b => <option key={b.id} value={b.id}>{billName(b)}</option>)}
              </select></div>
            <div><span className={label}>Agreed on</span><input type="date" className={input} value={editing.promisedOn} onChange={e => set({ promisedOn: e.target.value, ...(!editing.id && e.target.value && (!editing.expectedBy || editing.expectedBy <= e.target.value) ? { expectedBy: billAfter(e.target.value) } : {}) })} /></div>
            <div className="col-span-2"><span className={label}>On the bill around</span><input type="date" className={input} value={editing.expectedBy} onChange={e => set({ expectedBy: e.target.value })} title="The first bill dated on or after this day is the one it should be on; blank: a week after it was agreed" /></div>
            <div className="col-span-2 md:col-span-3"><span className={label}>Reference (optional)</span><input className={input} value={editing.reference} maxLength={120} onChange={e => set({ reference: e.target.value })} placeholder="Ticket or confirmation number, who agreed" /></div>
            <div className="col-span-2 md:col-span-6"><span className={label}>Note (optional)</span><input className={input} value={editing.notes} maxLength={1000} onChange={e => set({ notes: e.target.value })} /></div>
          </div>
          <div className="flex items-center gap-3">
            <button onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs">{busy ? 'Saving…' : editing.id ? 'Save' : 'Log the credit'}</button>
            <button onClick={close} disabled={busy} className="text-xs text-gray-500 hover:text-white">Cancel</button>
          </div>
        </div>
      )}
      {err && <p className="text-xs text-red-400">{err}</p>}
    </div>
  );
}
