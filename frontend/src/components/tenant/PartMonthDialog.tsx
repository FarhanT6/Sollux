import { useEffect, useState } from 'react';
import { getLease, updateLease } from '../../api/client';
import type { Lease } from '../../types';
import { describeApiError } from '../../lib/apiError';
import { fmtMoney } from '../../lib/money';
import { fmtDate, addMonthsIso } from '../../lib/date';
import { autoProrated, monthRentDue } from '../../lib/rentDue';
import Overlay from '../ui/Overlay';

type Choice = 'start' | 'next' | 'none';

/**
 * The part month at move-in: in the move-in month, or the month after it with the move-in month charged in full
 * (owners who take a full month at move-in and the prorated rest the next month), and its amount. Saved on the lease
 * (`proratedNextMonth`, `firstMonthRent`); months already in back rent are worked out again by the server.
 */
export default function PartMonthDialog({ leaseId, tenant, onClose, onSaved }: { leaseId: string; tenant: string; onClose: () => void; onSaved: () => void }) {
  const [lease, setLease] = useState<Lease | null>(null);
  const [choice, setChoice] = useState<Choice>('start');
  const [amount, setAmount] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getLease(leaseId).then(l => {
      setLease(l);
      const rent = Number(l.rentAmount);
      const fm = l.firstMonthRent != null ? Number(l.firstMonthRent) : null;
      setChoice(l.proratedNextMonth ? 'next' : fm != null && Math.abs(fm - rent) < 0.005 ? 'none' : 'start');
      setAmount(fm != null && Math.abs(fm - rent) >= 0.005 ? String(fm) : '');
    }).catch(e => setErr(describeApiError(e, 'Could not load the lease.')));
  }, [leaseId]);

  if (!lease) {
    return (
      <Shell tenant={tenant} onClose={onClose}>
        <p className="text-xs text-gray-500">{err || 'Loading…'}</p>
      </Shell>
    );
  }
  if (!lease.startDate) {
    return (
      <Shell tenant={tenant} onClose={onClose}>
        <p className="text-xs text-gray-400">The lease has no move-in date. Add it on the lease (property page → the unit → Edit lease) first.</p>
      </Shell>
    );
  }

  const start = lease.startDate.slice(0, 10);
  const rent = Number(lease.rentAmount);
  const byDays = autoProrated(rent, start);
  const moveIn = start.slice(0, 7);
  const after = addMonthsIso(start, 1).slice(0, 7);
  const typed = parseFloat(amount);
  const part = Number.isFinite(typed) ? typed : byDays;
  // What each of the two months asks with the choice as it stands.
  const draft = {
    ...lease,
    proratedNextMonth: choice === 'next',
    firstMonthRent: choice === 'none' ? rent : Number.isFinite(typed) ? typed : null,
  };
  const label = (m: string) => fmtDate(`${m}-01`, 'MMM yyyy');
  const needsAmount = choice !== 'none' && part == null;

  async function save() {
    setBusy(true); setErr('');
    try {
      await updateLease(leaseId, { proratedNextMonth: choice === 'next', firstMonthRent: draft.firstMonthRent });
      onSaved(); onClose();
    } catch (e) { setErr(describeApiError(e, 'Could not save it.')); }
    finally { setBusy(false); }
  }

  return (
    <Shell tenant={tenant} onClose={onClose}>
      <p className="text-xs text-gray-500">Moved in {fmtDate(start, 'MMM d, yyyy')} · rent {fmtMoney(rent)} a month.</p>
      <div className="space-y-1.5 text-xs">
        {([
          ['start', `The part month is ${label(moveIn)}, the move-in month`],
          ['next', `${label(moveIn)} charged in full, the part month is ${label(after)}`],
          ['none', 'No part month: every month in full'],
        ] as [Choice, string][]).map(([v, text]) => (
          <label key={v} className="flex items-center gap-2 text-gray-300">
            <input type="radio" name="part-month" checked={choice === v} onChange={() => setChoice(v)} className="accent-amber-500" />
            {text}
          </label>
        ))}
      </div>
      {choice !== 'none' && (
        <label className="block text-xs">
          <span className="text-gray-400">Part month's rent</span>
          <input type="number" min={0} step="0.01" value={amount} onChange={e => setAmount(e.target.value)}
            placeholder={byDays != null ? `${byDays} (by days)` : 'amount'} className="input-dark text-sm w-40 mt-1 block" />
          <span className="text-[11px] text-gray-600">{byDays != null ? `Blank = by days from ${fmtDate(start, 'MMM d')} (${fmtMoney(byDays)}).` : 'Moved in on the 1st: type the part month you charged.'}</span>
        </label>
      )}
      {!needsAmount && (
        <div className="rounded-lg p-3 text-xs space-y-1" style={{ background: 'rgba(255,255,255,0.03)' }}>
          {[moveIn, after].map(m => (
            <div key={m} className="flex justify-between text-gray-300"><span>{label(m)}</span><span className="tabular-nums">{fmtMoney(monthRentDue(draft, m))}</span></div>
          ))}
          <p className="text-gray-500 pt-1">Then {fmtMoney(rent)} a month. A month already in back rent is worked out again with its new figure.</p>
        </div>
      )}
      {err && <p className="text-xs text-red-400">{err}</p>}
      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="btn text-sm">Cancel</button>
        <button onClick={() => void save()} disabled={busy || needsAmount} className="btn-primary text-sm px-4 py-2 disabled:opacity-40">{busy ? 'Saving…' : 'Save'}</button>
      </div>
    </Shell>
  );
}

function Shell({ tenant, onClose, children }: { tenant: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="w-full max-w-md rounded-xl p-5 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between">
          <div>
            <p className="text-sm font-semibold text-white">Part month at move-in — {tenant}</p>
            <p className="text-xs text-gray-500 mt-0.5">Which month was prorated, and by how much.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </Overlay>
  );
}
