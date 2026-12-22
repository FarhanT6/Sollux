/**
 * Check against the provider's account activity (account page → More…, phone and computer). The owner uploads the
 * provider's Account Activity page (screenshots or a PDF) or pastes it; Sollux reads its charges and payments and sets
 * them against the bills and payments on file: a payment the provider put on a newer charge (the older one then reads
 * as two months unpaid, and a fee follows), one it never credited, payments either side lacks, and what each says is
 * open — with the words to send the provider. A payment on the wrong charge or not credited is also an alert and a
 * to-do (backend services/providerActivity.ts). Nothing on file is changed.
 */
import { useState } from 'react';
import { checkProviderActivity, type ProviderActivityFinding, type ProviderActivityRead } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import Overlay from '../ui/Overlay';

const toBase64 = (f: File) => new Promise<string>((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
  fr.onerror = () => reject(fr.error);
  fr.readAsDataURL(f);
});

const KIND: Record<ProviderActivityFinding['kind'], { label: string; tone: string }> = {
  misapplied: { label: 'Wrong charge', tone: 'text-red-300' },
  fee_after: { label: 'Fee after it', tone: 'text-red-300' },
  not_credited: { label: 'Not credited', tone: 'text-amber-300' },
  not_logged: { label: 'Not in Sollux', tone: 'text-sky-300' },
  gap: { label: 'Difference', tone: 'text-gray-300' },
};

type Result = Awaited<ReturnType<typeof checkProviderActivity>>;

export default function ProviderActivityDialog({ accountId, provider, owedNow, onClose }: { accountId: string; provider: string; owedNow: number | null; onClose: () => void }) {
  const [files, setFiles] = useState<File[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [copied, setCopied] = useState(false);
  const [showRead, setShowRead] = useState(false);

  async function check() {
    setBusy(true); setErr(null);
    try {
      setResult(await checkProviderActivity(accountId, {
        files: await Promise.all(files.map(async f => ({ fileData: await toBase64(f), filename: f.name }))),
        ...(text.trim() ? { text } : {}),
        owedNow,
      }));
    } catch (e) { setErr(describeApiError(e, 'Could not read that page.')); }
    finally { setBusy(false); }
  }
  function copy(words: string) {
    void navigator.clipboard?.writeText(words).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }).catch(() => window.prompt('Copy the message:', words));
  }

  const wrong = result?.findings.filter(f => f.kind === 'misapplied') ?? [];
  const missing = result?.findings.filter(f => f.kind === 'not_credited') ?? [];
  const headline = !result ? null
    : wrong.length ? `${provider} put ${wrong.length === 1 ? `your ${fmtMoney(wrong[0].amount)} payment` : `${wrong.length} payments`} on the wrong charge`
    : missing.length ? `${provider} may not have credited ${missing.length === 1 ? `your ${fmtMoney(missing[0].amount)} payment` : `${missing.length} payments`}`
    : 'Every payment went on the right charge';
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-2xl space-y-4 max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div>
          <p className="text-sm font-semibold text-white">Check against {provider}'s account activity</p>
          <p className="text-xs text-gray-500 mt-1">
            Upload {provider}'s <b className="text-gray-300">Account Activity</b> page — the charges with what is still open of each, and the payments — as screenshots or a PDF, or paste it.
            Sollux checks each payment went on the charge it was for, and words a message to send them if not. Nothing on file is changed.
          </p>
        </div>

        {!result && (
          <div className="space-y-3">
            <input type="file" multiple accept="image/*,application/pdf" onChange={e => setFiles(Array.from(e.target.files ?? []))} className="text-xs text-gray-400 max-w-full" />
            <textarea value={text} onChange={e => setText(e.target.value)} rows={4} placeholder="…or paste the page's text here" className="input-dark text-xs w-full" />
            {err && <p className="text-xs text-red-300">{err}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={onClose} className="btn text-xs">Cancel</button>
              <button onClick={() => void check()} disabled={busy || (!files.length && !text.trim())} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Reading…' : 'Check it'}</button>
            </div>
          </div>
        )}

        {result && (
          <>
            <div className="rounded-lg p-3" style={{ background: wrong.length || missing.length ? 'rgba(248,113,113,0.08)' : 'rgba(52,211,153,0.08)' }}>
              <p className={`text-sm font-medium ${wrong.length || missing.length ? 'text-red-200' : 'text-emerald-300'}`}>{headline}</p>
              {result.alerted > 0 && <p className="text-xs text-gray-400 mt-1">Added to your to-dos for this account, with the message below.</p>}
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg p-3" style={{ background: 'rgba(245,166,35,0.08)' }}>
                <p className="text-gray-400">{provider} shows open</p>
                <p className="text-gray-100 mt-1 text-base tabular-nums">{fmtMoney(result.providerOpen)}</p>
              </div>
              <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.04)' }}>
                <p className="text-gray-400">Sollux reads owed</p>
                <p className="text-gray-100 mt-1 text-base tabular-nums">{owedNow != null ? fmtMoney(owedNow) : '—'}</p>
              </div>
            </div>

            {result.findings.length > 0 && (
              <ul className="space-y-2">
                {result.findings.map((f, k) => (
                  <li key={k} className="text-xs leading-relaxed">
                    <span className={`font-medium ${KIND[f.kind].tone}`}>{KIND[f.kind].label}</span>
                    <span className="text-gray-300"> — {f.text}</span>
                  </li>
                ))}
              </ul>
            )}

            {result.message && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <p className="text-xs text-gray-400">What to send {provider}</p>
                  <button onClick={() => copy(result.message!)} className="btn text-xs">{copied ? 'Copied' : 'Copy'}</button>
                </div>
                <pre className="text-xs text-gray-200 whitespace-pre-wrap rounded-lg p-3 font-sans" style={{ background: 'rgba(255,255,255,0.04)' }}>{result.message}</pre>
              </div>
            )}

            <div className="text-xs">
              <button onClick={() => setShowRead(v => !v)} className="text-left text-gray-400 hover:text-gray-200">{showRead ? 'Hide' : 'Show'} what was read ({result.activity.charges.length} charges, {result.activity.payments.length} payments; against {result.bills} bills and {result.payments} payments in Sollux)</button>
              {showRead && <ReadTables read={result.activity} />}
            </div>

            <div className="flex justify-end gap-2">
              <button onClick={() => { setResult(null); setFiles([]); setText(''); }} className="btn text-xs">Check another page</button>
              <button onClick={onClose} className="btn btn-primary text-xs">Done</button>
            </div>
          </>
        )}
      </div>
    </Overlay>
  );
}

function ReadTables({ read }: { read: ProviderActivityRead }) {
  return (
    <div className="grid sm:grid-cols-2 gap-3 mt-2">
      <table className="w-full">
        <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-2 font-normal">Charge</th><th className="py-1 pr-2 font-normal text-right">Amount</th><th className="py-1 font-normal text-right">Open</th></tr></thead>
        <tbody>
          {[...read.charges].reverse().map((c, k) => (
            <tr key={k} className="border-t border-white/5">
              <td className="py-1 pr-2 text-gray-300">{fmtDate(c.date, 'MMM d, yyyy')}<span className="block text-gray-500">{c.description}</span></td>
              <td className="py-1 pr-2 text-right tabular-nums text-gray-400">{c.amount != null ? fmtMoney(c.amount) : '—'}</td>
              <td className={`py-1 text-right tabular-nums ${c.balance > 0.005 ? 'text-amber-300' : 'text-gray-500'}`}>{c.balance > 0.005 ? fmtMoney(c.balance) : 'closed'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table className="w-full">
        <thead><tr className="text-gray-500 text-left"><th className="py-1 pr-2 font-normal">Payment</th><th className="py-1 font-normal text-right">Amount</th></tr></thead>
        <tbody>
          {[...read.payments].reverse().map((p, k) => (
            <tr key={k} className="border-t border-white/5">
              <td className="py-1 pr-2 text-gray-300">{fmtDate(p.date, 'MMM d, yyyy')}{p.credit ? <span className="text-gray-500"> · credit</span> : null}{p.reference ? <span className="block text-gray-500">{p.reference}</span> : null}</td>
              <td className="py-1 text-right tabular-nums text-gray-200">{fmtMoney(p.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
