import { useEffect, useState } from 'react';
import {
  getWaitingDeposits, scanWaitingDeposits, recordWaitingDeposit, ignoreWaitingDeposit, undoDeposit,
  type WaitingDeposit, type LoggedDeposit,
} from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';
import DepositRead from './DepositRead';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthWord = (m: string) => MONTHS[Number(m.slice(5, 7)) - 1] ?? m;

/**
 * Check deposits the bank feed showed — a total and no names ("DEPOSIT ID NUMBER 100245 $4,218.40" for seven tenants'
 * checks). Sollux works out which tenants' checks make the total (backend services/checkDeposits.ts): one set of
 * tenants who pay by check, each paying what they owed, is logged on its own (listed here with Undo); one it is less
 * sure of is offered with Record these; otherwise the checks are read from the bank's deposit details.
 */
export default function CheckDeposits() {
  const [data, setData] = useState<{ waiting: WaitingDeposit[]; logged: LoggedDeposit[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reading, setReading] = useState<WaitingDeposit | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = () => getWaitingDeposits().then(setData).catch(() => setData(d => d ?? { waiting: [], logged: [] }));
  useEffect(() => { void load(); }, []);
  useDataRefresh(() => { void load(); });

  async function act(id: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(id); setErr(null); setMsg(null);
    try { await fn(); if (done) setMsg(done); await load(); }
    catch (e) { setErr(describeApiError(e, 'That did not go through.')); }
    finally { setBusy(null); }
  }
  async function scan() {
    setBusy('scan'); setErr(null); setMsg(null);
    try { const r = await scanWaitingDeposits(); setData(r); setMsg(r.found ? `Found ${r.found} check deposit${r.found === 1 ? '' : 's'} in the last 60 days.` : 'No new check deposits in the last 60 days.'); }
    catch (e) { setErr(describeApiError(e, 'Could not look at the bank.')); }
    finally { setBusy(null); }
  }

  if (!data) return null;
  const { waiting, logged } = data;

  return (
    <div className="card p-4 mb-4">
      <div className="flex items-start justify-between gap-3 mb-1">
        <div>
          <p className="text-sm font-semibold text-white">Check deposits</p>
          <p className="text-xs text-gray-500">The bank shows a deposit&rsquo;s total, not the checks in it. Sollux works out which tenants&rsquo; checks add up to it; when only one set of tenants does, it logs them itself.</p>
        </div>
        <button onClick={() => void scan()} disabled={!!busy} className="text-xs text-gray-400 hover:text-amber-400 whitespace-nowrap disabled:opacity-50">{busy === 'scan' ? 'Looking…' : 'Look again'}</button>
      </div>
      {msg && <p className="text-xs text-emerald-400 mt-1">{msg}</p>}
      {err && <p className="text-xs text-red-400 mt-1">{err}</p>}
      {waiting.length === 0 && logged.length === 0 && (
        <p className="text-xs text-gray-500 mt-2">No check deposits in the last 60 days on accounts watched for rent payments.</p>
      )}

      <div className="space-y-3 mt-3">
        {waiting.map(d => {
          const a = d.answer;
          return (
            <div key={d.id} className="rounded-lg p-3" style={{ border: '1px solid rgba(245,166,35,0.25)', background: 'rgba(245,166,35,0.04)' }}>
              <p className="text-sm text-white">
                <span className="font-semibold">{fmtMoney(d.total)}</span> check deposit · {fmtDate(d.date)}{d.account ? <span className="text-gray-500"> · {d.account}</span> : null}
              </p>
              {d.note && <p className="text-xs text-gray-500 mt-0.5">{d.note}</p>}
              {a.status === 'ONE' ? (
                <>
                  <p className="text-xs text-gray-300 mt-1.5">
                    These {a.picks.length === 1 ? 'tenant’s payment adds' : `${a.picks.length} tenants’ payments add`} up to it exactly, and no other set does:
                  </p>
                  <ul className="mt-1 space-y-0.5">
                    {a.picks.map(p => (
                      <li key={p.leaseId} className="text-xs text-gray-300 flex justify-between gap-3">
                        <span className="min-w-0">
                          {p.tenant ?? 'A tenant'}{p.place ? <span className="text-gray-500"> · {p.place}</span> : null}
                          {p.kind === 'SAME_AS_LAST' && <span className="text-gray-500"> · same as their last check</span>}
                          {a.alreadyLogged.includes(p.leaseId) && <span className="text-amber-400"> · a check payment is already logged near this date</span>}
                        </span>
                        <span className="tabular-nums whitespace-nowrap">
                          {fmtMoney(p.amount)} <span className="text-gray-500">({monthWord(p.month)} rent {fmtMoney(p.rent)}{p.utilities > 0.005 ? ` + utilities ${fmtMoney(p.utilities)}` : ''})</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                  {a.among === 'all' && <p className="text-xs text-gray-500 mt-1">Not all of them have paid by check before — make sure before recording.</p>}
                  {a.alsoFits && <p className="text-xs text-gray-500 mt-1">They pay by check; a tenant who hasn&rsquo;t before could make the same total, so it waits for you.</p>}
                </>
              ) : (
                <p className="text-xs text-gray-400 mt-1.5">
                  {a.status === 'SEVERAL'
                    ? `More than one set of tenants’ payments adds up to ${fmtMoney(d.total)} — read the checks to tell which.`
                    : `No set of tenants’ payments adds up to ${fmtMoney(d.total)} exactly (a check for a different amount, or one already logged) — read the checks.`}
                </p>
              )}
              <div className="flex items-center gap-3 flex-wrap mt-2">
                {a.status === 'ONE' && (
                  <button disabled={!!busy} className="btn btn-primary text-xs px-3 py-1.5 disabled:opacity-50"
                    onClick={() => void act(d.id, () => recordWaitingDeposit(d.id, a.picks.map(p => ({ leaseId: p.leaseId, amount: p.amount, month: p.month, rent: p.rent, utilities: p.utilities }))), `Recorded the ${fmtMoney(d.total)} deposit as ${a.picks.length} check${a.picks.length === 1 ? '' : 's'}.`)}>
                    {busy === d.id ? 'Recording…' : 'Record these'}
                  </button>
                )}
                <button disabled={!!busy} onClick={() => setReading(d)} className={`${a.status === 'ONE' ? 'text-xs text-gray-400 hover:text-amber-400' : 'btn btn-primary text-xs px-3 py-1.5'} disabled:opacity-50`}>
                  {a.status === 'ONE' ? 'Read the checks instead' : 'Read the checks…'}
                </button>
                <button disabled={!!busy} onClick={() => void act(d.id, () => ignoreWaitingDeposit(d.id))} className="text-xs text-gray-500 hover:text-gray-300 disabled:opacity-50"
                  title="Your own deposit, not tenants' rent — or its checks are already logged by hand">Not rent / logged already</button>
              </div>
            </div>
          );
        })}

        {logged.length > 0 && (
          <div>
            <p className="text-xs text-gray-500 mb-1">Recorded lately</p>
            <div className="space-y-1.5">
              {logged.map(d => (
                <div key={d.id} className="text-xs flex items-start justify-between gap-3">
                  <span className="text-gray-300 min-w-0">
                    <span className="text-white">{fmtMoney(d.total)}</span> · {fmtDate(d.date)}{d.account ? ` · ${d.account}` : ''}
                    {d.note && <span className="block text-gray-500">{d.note}</span>}
                  </span>
                  {d.key && (
                    <button disabled={!!busy} onClick={() => { if (confirm('Take back every payment recorded from this deposit? It goes back to the list to work out.')) void act(d.id, () => undoDeposit(d.key!), 'Undone — the deposit is back in the list.'); }}
                      className="text-gray-500 hover:text-red-400 whitespace-nowrap disabled:opacity-50">Undo</button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {reading && (
        <DepositRead prefill={{ bankAccountId: reading.bankAccountId, postDate: reading.date, total: reading.total, account: reading.account }}
          onClose={() => { setReading(null); void load(); }} onRecorded={() => void load()} />
      )}
    </div>
  );
}
