import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getReturnedDeposits, matchReturnedDeposit, ignoreReturnedDeposit, RETURN_REASON_LABELS, type ReturnedDeposit } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';

const from = (source: string) => (source === 'BANK' ? "the bank's line" : source === 'EMAIL' ? "the bank's email" : "the bank's email and line");

/**
 * Checks the owner deposited that the bank says came back — its returned-item email or a "DEPOSITED ITEM RETURNED"
 * line (backend services/bouncedRent.ts). One Sollux could tie to a single rent check is marked bounced on that payment
 * on its own (listed here, Undo on the tenant's payment history); the rest wait here for the owner to say whose it was.
 * Shown only when there is one.
 */
export default function BouncedChecks() {
  const [rows, setRows] = useState<ReturnedDeposit[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [fees, setFees] = useState<Record<string, string>>({});

  const load = () => getReturnedDeposits().then(setRows).catch(() => setRows(r => r ?? []));
  useEffect(() => { void load(); }, []);
  useDataRefresh(() => { void load(); });

  async function act(id: string, fn: () => Promise<unknown>) {
    setBusy(id); setErr(null);
    try { await fn(); await load(); }
    catch (e) { setErr(describeApiError(e, 'That did not go through.')); }
    finally { setBusy(null); }
  }

  if (!rows || rows.length === 0) return null;
  const waiting = rows.filter(r => r.status === 'WAITING');
  const tied = rows.filter(r => r.status === 'MATCHED' && r.bounced);

  return (
    <div className="card p-4 mb-4" style={{ borderColor: waiting.length ? 'rgba(239,68,68,0.35)' : undefined }}>
      <p className="text-sm font-semibold text-white">Bounced checks</p>
      <p className="text-xs text-gray-500">Checks you deposited that your bank says came back. Once Sollux knows whose, the payment comes off that tenant&rsquo;s rent: what it paid is owed again.</p>
      {err && <p className="text-xs text-red-400 mt-1">{err}</p>}

      {waiting.map(r => (
        <div key={r.id} className="mt-3 rounded-lg p-3 text-xs" style={{ background: 'rgba(239,68,68,0.06)', border: '1px solid rgba(239,68,68,0.18)' }}>
          <p className="text-gray-200">
            <span className="text-red-400 font-medium">{fmtMoney(r.amount)}</span> returned {fmtDate(r.returnedOn, 'MMM d, yyyy')}
            {r.account ? ` · ${r.account}` : ''}{r.checkNumber ? ` · check #${r.checkNumber}` : ''}{r.reason ? ` · ${RETURN_REASON_LABELS[r.reason]}` : ''}
            {r.bankFee ? ` · bank fee ${fmtMoney(r.bankFee)}` : ''}
          </p>
          <p className="text-gray-500 mt-0.5">From {from(r.source)}{r.detail ? `: “${r.detail}”` : ''}</p>
          {r.candidates.length ? (
            <div className="mt-2 space-y-1.5">
              <p className="text-gray-400">Whose was it?</p>
              {r.candidates.map(c => (
                <button key={c.paymentIds.join(',')} disabled={!!busy}
                  onClick={() => {
                    const fee = parseFloat(fees[r.id] ?? '');
                    if (!confirm(`Mark ${c.tenant}'s ${fmtMoney(c.amount)} payment (paid ${fmtDate(c.paidDate, 'MMM d')}) bounced? It comes off their rent and is owed again.${fee > 0 ? ` A ${fmtMoney(fee)} fee is charged to them.` : ''}`)) return;
                    void act(r.id, () => matchReturnedDeposit(r.id, c.paymentIds, fee > 0 ? fee : null));
                  }}
                  className="block w-full text-left rounded px-2.5 py-1.5 text-gray-200 hover:text-white disabled:opacity-50" style={{ background: 'rgba(255,255,255,0.04)' }}>
                  <span className="text-white">{c.tenant}</span> · {c.place} · paid {fmtDate(c.paidDate, 'MMM d')}
                  {c.months.length ? ` for ${c.months.map(m => fmtDate(`${m}-01`, 'MMM yyyy')).join(' and ')}` : ''}
                  {c.paymentIds.length > 1 ? ` (${c.paymentIds.length} payments)` : ''}
                </button>
              ))}
              <label className="flex items-center gap-1.5 text-gray-400 pt-1">Charge the tenant a returned-check fee $
                <input type="number" min={0} step="0.01" value={fees[r.id] ?? ''} onChange={e => setFees(f => ({ ...f, [r.id]: e.target.value }))} placeholder="none" className="input-dark text-xs py-0.5 px-1.5 w-20" />
              </label>
            </div>
          ) : (
            <p className="text-gray-400 mt-2">No rent check of {fmtMoney(r.amount)} is logged in the 60 days before. If it was rent, open the tenant&rsquo;s payment history and use Edit → Bounced… on it, then set this one aside.</p>
          )}
          <button onClick={() => void act(r.id, () => ignoreReturnedDeposit(r.id))} disabled={!!busy} className="mt-2 text-gray-500 hover:text-gray-300 disabled:opacity-50">
            {busy === r.id ? 'Working…' : 'Not a rent check / handled already'}
          </button>
        </div>
      ))}

      {tied.length > 0 && (
        <div className="mt-3">
          <p className="text-xs text-gray-400 mb-1">Marked bounced lately</p>
          {tied.map(r => (
            <p key={r.id} className="text-xs text-gray-300 py-0.5">
              <span className="text-white">{r.bounced!.tenant}</span>&rsquo;s {fmtMoney(r.amount)} check · {r.bounced!.place} · returned {fmtDate(r.returnedOn, 'MMM d')} · from {from(r.source)}
              {' · '}<Link to={`/tenants/ledger/${r.bounced!.leaseId}`} className="text-amber-400 hover:text-amber-300">Ledger</Link>
              <span className="text-gray-600"> · Undo it on their payment history if it was not theirs</span>
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
