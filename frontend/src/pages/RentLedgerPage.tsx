import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import BackLink from '../components/ui/BackLink';
import { LoadFailed } from '../components/ui';
import { getRentLedger, getRentLedgerFile, type RentLedger, type RentLedgerHeading, type RentLedgerRow } from '../api/client';
import { fmtDate, todayISO } from '../lib/date';
import { fmtMoney } from '../lib/money';
import { printPdf, shareFile } from '../lib/native';
import { useDataRefresh } from '../lib/dataChanged';
import { usePhone } from '../ios';

type Preset = 'records' | 'year' | 'twelve' | 'movein' | 'custom';
const PRESETS: { key: Preset; label: string }[] = [
  { key: 'records', label: 'Since the records begin' },
  { key: 'year', label: 'This year' },
  { key: 'twelve', label: 'Last 12 months' },
  { key: 'movein', label: 'Since move-in' },
  { key: 'custom', label: 'Dates I choose' },
];

/** A balance: minus is a credit to the tenant. */
const bal = (n: number) => (n < -0.004 ? `−${fmtMoney(-n)}` : fmtMoney(n));

/**
 * A tenant's rent ledger: what came due and what was paid, line by line, with the balance after each — the shape of a
 * property manager's tenant ledger — for a range of dates, to download as a PDF (to print or hand over) or a CSV.
 * The balance agrees with the payment history's "past due after" and the back rent on file (lib/rentLedger.ts).
 */
export default function RentLedgerPage() {
  const { leaseId } = useParams<{ leaseId: string }>();
  const [params, setParams] = useSearchParams();
  const phone = usePhone();
  const today = todayISO();
  const [data, setData] = useState<{ heading: RentLedgerHeading; ledger: RentLedger } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const preset = (PRESETS.find(p => p.key === params.get('range'))?.key ?? 'records') as Preset;
  const [notes, setNotes] = useState(params.get('notes') !== '0');
  const [customFrom, setCustomFrom] = useState(params.get('from') ?? '');
  const [customTo, setCustomTo] = useState(params.get('to') ?? '');

  const range = useMemo((): { from: string | null; to: string | null } => {
    const start = data?.heading.leaseStart ?? null;
    switch (preset) {
      case 'year': return { from: `${today.slice(0, 4)}-01-01`, to: null };
      case 'twelve': { const y = Number(today.slice(0, 4)) - 1; return { from: `${y}${today.slice(4, 8)}01`, to: null }; }
      case 'movein': return { from: start, to: null };
      case 'custom': return { from: customFrom || null, to: customTo || null };
      default: return { from: null, to: null };
    }
  }, [preset, today, data?.heading.leaseStart, customFrom, customTo]);

  const load = (quiet = false) => {
    if (!leaseId) return;
    if (!quiet) setError(null);
    getRentLedger(leaseId, range).then(setData).catch(e => { if (!quiet) setError(e); });
  };
  useEffect(() => { load(); }, [leaseId, range.from, range.to, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  useDataRefresh(() => load(true));

  function choose(p: Preset) {
    const next = new URLSearchParams(params);
    next.set('range', p);
    if (p !== 'custom') { next.delete('from'); next.delete('to'); }
    setParams(next, { replace: true });
    if (p === 'custom' && data) { setCustomFrom(customFrom || data.ledger.from); setCustomTo(customTo || data.ledger.to); }
  }
  async function download(format: 'pdf' | 'csv') {
    if (!leaseId || !data) return;
    setBusy(format);
    try {
      const blob = await getRentLedgerFile(leaseId, format, { ...range, notes });
      const last = (data.heading.tenants[0] ?? 'Tenant').trim().split(/\s+/).pop();
      await shareFile(blob, `Rent ledger - ${last} - ${data.ledger.from} to ${data.ledger.to}.${format}`);
    } catch { alert('Could not make the file. Try again.'); }
    finally { setBusy(null); }
  }
  function print() {
    if (!leaseId) return;
    printPdf(() => getRentLedgerFile(leaseId, 'pdf', { ...range, notes }), 'Rent ledger.pdf').catch(() => alert('Could not print it. Download the PDF and print that.'));
  }

  if (error && !data) return <LoadFailed what="this ledger" error={error} onRetry={() => setAttempt(n => n + 1)} back={{ to: '/tenants', label: 'Back to tenants & rent' }} />;
  if (!data) return <div className="p-6 text-sm text-gray-500">Loading the ledger…</div>;
  const { heading: h, ledger: l } = data;
  const term = h.leaseType === 'FIXED_TERM' && h.leaseStart && h.leaseEnd
    ? `${fmtDate(h.leaseStart)} – ${fmtDate(h.leaseEnd)}`
    : h.leaseStart ? `Month-to-month from ${fmtDate(h.leaseStart)}` : 'Month-to-month';

  return (
    <div className="p-4 sm:p-6 max-w-6xl">
      <BackLink fallback="/tenants" className="text-xs text-gray-500 hover:text-gray-300">← Back</BackLink>
      <div className="flex items-start justify-between gap-4 mt-2 flex-wrap">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-white">Rent ledger · {h.tenants.join(', ') || 'Tenant'}</h1>
          <p className="text-sm text-gray-400 mt-0.5">{h.premises}</p>
          <p className="text-xs text-gray-500 mt-0.5">
            {fmtMoney(h.rent)} a month, due the {ordinal(h.rentDueDay)} · {term}
            {h.depositHeld > 0.005 && <> · {fmtMoney(h.depositHeld)} deposit held</>}
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button onClick={() => void download('pdf')} disabled={!!busy} className="btn btn-primary text-sm">{busy === 'pdf' ? 'Making…' : 'Download PDF'}</button>
          <button onClick={print} className="btn text-sm">Print</button>
          <button onClick={() => void download('csv')} disabled={!!busy} className="btn text-sm" title="For a spreadsheet">{busy === 'csv' ? 'Making…' : 'CSV'}</button>
        </div>
      </div>

      <div className="flex items-center gap-3 flex-wrap mt-4 text-sm">
        <select value={preset} onChange={e => choose(e.target.value as Preset)} className="input-dark text-sm py-1.5" aria-label="Dates">
          {PRESETS.map(p => <option key={p.key} value={p.key} disabled={p.key === 'movein' && !h.leaseStart}>{p.label}</option>)}
        </select>
        {preset === 'custom' && (
          <span className="flex items-center gap-2">
            <input type="date" value={customFrom} max={customTo || today} onChange={e => setCustomFrom(e.target.value)} className="input-dark text-sm py-1" aria-label="From" />
            <span className="text-gray-500">to</span>
            <input type="date" value={customTo} min={customFrom} max={today} onChange={e => setCustomTo(e.target.value)} className="input-dark text-sm py-1" aria-label="To" />
          </span>
        )}
        <label className="flex items-center gap-1.5 text-gray-400 text-xs cursor-pointer" title="Who paid and how, which month each payment was for, your notes — in the files too">
          <input type="checkbox" checked={notes} onChange={e => setNotes(e.target.checked)} /> Comments
        </label>
        <span className="text-xs text-gray-500">{fmtDate(l.from)} – {fmtDate(l.to)}</span>
        {preset === 'records' && h.leaseStart && l.recordsFrom > h.leaseStart && (
          <span className="text-xs text-gray-500" title="Payments from before then were never entered, so what was owed then is the balance forward">· records begin {fmtDate(l.recordsFrom)}</span>
        )}
        <Link to={`/timeline?lease=${h.leaseId}`} className="text-xs text-gray-400 hover:text-amber-400 ml-auto">Timeline →</Link>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4">
        <Tile label={`Balance forward ${fmtDate(l.from, 'M/d/yy')}`} value={bal(l.balanceForward)} />
        <Tile label="Charges" value={fmtMoney(l.totals.charges)} />
        <Tile label="Payments and credits" value={fmtMoney(l.totals.payments)} />
        <Tile label={l.to === h.today ? 'Balance due today' : `Balance ${fmtDate(l.to, 'M/d/yy')}`} value={bal(l.closing)} strong={l.closing > 0.005} />
      </div>

      {l.balanceForward < -0.005 && l.from <= l.recordsFrom && (
        <div className="mt-3 rounded-lg px-3 py-2 text-xs text-gray-300" style={{ background: 'rgba(245,166,35,0.07)', border: '1px solid rgba(245,166,35,0.25)' }}>
          <span className="text-amber-400 font-medium">The ledger opens with a {fmtMoney(-l.balanceForward)} credit.</span>{' '}
          Today’s back rent is less than the rent due less the payments logged since the records begin — usually back rent set by hand, a payment logged twice, or rent paid that was never logged.
          {' '}To start from the figure you know, open the payment history and set the past due after the first payment you’re sure of (click its Past due after); the lines before it stay as they are. Or start the ledger later.
        </div>
      )}

      {phone ? <LedgerCards ledger={l} notes={notes} /> : <LedgerTable ledger={l} notes={notes} today={h.today} />}

      <p className="text-xs text-gray-500 mt-3">
        Lines in italics are listed for the record and don't change the balance. A balance below zero is a credit to the tenant.
        The balance is the same one the payment history and back rent use; a figure that looks wrong there is fixed on the payment (Edit) or with Set back rent….
      </p>
    </div>
  );
}

function ordinal(d: number) { return `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`; }

function Tile({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="card px-3 py-2.5" style={strong ? { borderColor: 'rgba(239,68,68,0.35)' } : undefined}>
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-lg font-semibold mt-0.5 tabular-nums ${strong ? 'text-red-400' : 'text-white'}`}>{value}</p>
    </div>
  );
}

const still = (r: RentLedgerRow) => r.balance == null;

function LedgerTable({ ledger: l, notes, today }: { ledger: RentLedger; notes: boolean; today: string }) {
  const th = 'px-3 py-2 text-xs font-medium text-gray-400 text-left';
  const num = 'px-3 py-2 text-right tabular-nums whitespace-nowrap';
  return (
    <div className="card mt-4 overflow-x-auto">
      <table className="w-full text-sm">
        <thead style={{ borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          <tr>
            <th className={th}>Date</th><th className={th}>Description</th>
            <th className={`${th} text-right`}>Charge</th><th className={`${th} text-right`}>Payment</th><th className={`${th} text-right`}>Balance</th>
            {notes && <th className={th}>Comments</th>}
          </tr>
        </thead>
        <tbody>
          <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
            <td className="px-3 py-2 text-gray-400 whitespace-nowrap">{fmtDate(l.from, 'M/d/yy')}</td>
            <td className="px-3 py-2 text-white font-medium">Balance forward</td>
            <td /><td />
            <td className={`${num} text-white font-medium`}>{bal(l.balanceForward)}</td>
            {notes && <td />}
          </tr>
          {l.rows.map(r => (
            <tr key={r.id} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }} className={still(r) ? 'text-gray-500 italic' : 'text-gray-200'}>
              <td className="px-3 py-2 whitespace-nowrap text-gray-400 not-italic">{fmtDate(r.date, 'M/d/yy')}</td>
              <td className="px-3 py-2">{r.description}</td>
              <td className={num}>{r.charge != null ? fmtMoney(r.charge) : ''}</td>
              <td className={`${num} ${r.payment != null ? 'text-emerald-400' : ''}`}>{r.payment != null ? fmtMoney(r.payment) : ''}</td>
              <td className={`${num} ${r.balance != null && r.balance < -0.004 ? 'text-emerald-400' : ''}`}>{r.balance != null ? bal(r.balance) : ''}</td>
              {notes && <td className="px-3 py-2 text-xs text-gray-500 max-w-xs">{r.note}</td>}
            </tr>
          ))}
          {l.rows.length === 0 && (
            <tr><td colSpan={notes ? 6 : 5} className="px-3 py-4 text-sm text-gray-500">Nothing came due or was paid in these dates.</td></tr>
          )}
        </tbody>
        <tfoot style={{ borderTop: '1px solid rgba(255,255,255,0.15)' }}>
          <tr className="font-medium">
            <td />
            <td className="px-3 py-2 text-white">Totals · {l.to === today ? 'balance due today' : `balance on ${fmtDate(l.to)}`}</td>
            <td className={`${num} text-white`}>{fmtMoney(l.totals.charges)}</td>
            <td className={`${num} text-emerald-400`}>{fmtMoney(l.totals.payments)}</td>
            <td className={`${num} ${l.closing > 0.005 ? 'text-red-400' : 'text-white'}`}>{bal(l.closing)}</td>
            {notes && <td />}
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** On a phone: one card a line, newest first (the balance due is what is looked for first). */
function LedgerCards({ ledger: l, notes }: { ledger: RentLedger; notes: boolean }) {
  const rows = [...l.rows].reverse();
  return (
    <div className="mt-4 space-y-1.5">
      {rows.map(r => (
        <div key={r.id} className="card px-3 py-2">
          <div className="flex items-baseline justify-between gap-3">
            <p className={`text-sm ${still(r) ? 'text-gray-500 italic' : 'text-gray-100'}`}>{r.description}</p>
            <p className={`text-sm tabular-nums whitespace-nowrap ${r.payment != null ? 'text-emerald-400' : 'text-gray-100'}`}>
              {r.charge != null ? `+${fmtMoney(r.charge)}` : r.payment != null ? `−${fmtMoney(r.payment)}` : ''}
            </p>
          </div>
          <div className="flex items-baseline justify-between gap-3 mt-0.5">
            <p className="text-xs text-gray-500">{fmtDate(r.date)}{notes && r.note ? ` · ${r.note}` : ''}</p>
            {r.balance != null && <p className="text-xs text-gray-400 tabular-nums whitespace-nowrap">bal. {bal(r.balance)}</p>}
          </div>
        </div>
      ))}
      <div className="card px-3 py-2 flex justify-between text-sm">
        <span className="text-gray-400">Balance forward · {fmtDate(l.from)}</span>
        <span className="text-white tabular-nums">{bal(l.balanceForward)}</span>
      </div>
    </div>
  );
}
