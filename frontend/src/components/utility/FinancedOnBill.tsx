import { useCallback, useEffect, useState } from 'react';
import { addFinanced, deleteFinanced, getFinanced, readFinanced, updateFinanced, type FinancedFields, type FinancedItem } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { filesToPayload } from '../../lib/files';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';

/**
 * Financed on this bill (routes/financed.ts): what is being paid off with the bill — a phone on the carrier's
 * installment plan, equipment on a utility bill — each with its monthly part of the bill, payments made of all,
 * what is left and the month it is paid off; the counts move on by themselves each month. Added by hand or read
 * from the carrier's equipment page or a bill (a screenshot works). The bill already holds these payments, so
 * nothing here is counted again in costs.
 */
type Draft = { id?: string; label: string; lineLast4: string; monthly: string; paymentsMade: string; paymentsTotal: string; remaining: string; totalAmount: string };
const EMPTY: Draft = { label: '', lineLast4: '', monthly: '', paymentsMade: '', paymentsTotal: '', remaining: '', totalAmount: '' };
const monthLabel = (ym: string) => fmtDate(`${ym}-01`, 'MMM yyyy');
const n = (v: string) => (v.trim() === '' ? null : Number(v));

export default function FinancedOnBill({ accountId, providerName, compact = false, always = false, className = '' }: {
  accountId: string; providerName: string; compact?: boolean;
  /** Shown with nothing on it yet (a phone account, or the owner chose to add one); otherwise only once something is. */
  always?: boolean; className?: string;
}) {
  const [data, setData] = useState<{ items: FinancedItem[]; summary: { count: number; monthly: number; remaining: number; lastPayoff: string | null } } | null>(null);
  const [drafts, setDrafts] = useState<Draft[] | null>(null);
  const [asOf, setAsOf] = useState(todayISO());
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => getFinanced(accountId).then(setData).catch(() => setData({ items: [], summary: { count: 0, monthly: 0, remaining: 0, lastPayoff: null } })), [accountId]);
  useEffect(() => { void load(); }, [load]);
  useDataRefresh(load);

  const setD = (i: number, p: Partial<Draft>) => setDrafts(ds => ds && ds.map((d, j) => (j === i ? { ...d, ...p } : d)));
  const fields = (d: Draft): FinancedFields | null => {
    const monthly = n(d.monthly), made = n(d.paymentsMade), total = n(d.paymentsTotal);
    if (!d.label.trim() || !(monthly! > 0) || made == null || !(total! > 0) || made > total!) return null;
    return { label: d.label.trim(), lineLast4: /^\d{4}$/.test(d.lineLast4) ? d.lineLast4 : null, monthly: monthly!, paymentsMade: made, paymentsTotal: total!, remaining: n(d.remaining), totalAmount: n(d.totalAmount), asOf };
  };

  async function read(files: FileList | null) {
    if (!files?.length) return;
    setReading(true); setErr(null);
    try {
      const r = await readFinanced(accountId, await filesToPayload(files));
      setAsOf(r.asOf);
      setDrafts(r.items.map(x => ({ label: x.label, lineLast4: x.lineLast4 ?? '', monthly: String(x.monthly), paymentsMade: String(x.paymentsMade), paymentsTotal: String(x.paymentsTotal), remaining: x.remaining != null ? String(x.remaining) : '', totalAmount: x.totalAmount != null ? String(x.totalAmount) : '' })));
    } catch (e) { setErr(describeApiError(e, 'Could not read that page.')); }
    finally { setReading(false); }
  }

  async function save() {
    if (!drafts) return;
    const rows = drafts.map(fields);
    if (rows.some(r => !r)) { setErr('Each needs a name, a monthly payment and payments made of all.'); return; }
    setBusy(true); setErr(null);
    try {
      for (const [i, r] of rows.entries()) {
        const id = drafts[i].id;
        if (id) await updateFinanced(id, r!); else await addFinanced(accountId, r!);
      }
      setDrafts(null); await load();
    } catch (e) { setErr(describeApiError(e, 'Could not save.')); }
    finally { setBusy(false); }
  }

  const live = data?.items.filter(i => !i.now.done) ?? [];
  if (!data || (!always && !data.items.length && !drafts)) return null;
  const done = data?.items.filter(i => i.now.done) ?? [];
  const input = 'input-dark text-sm w-full';
  const label = 'text-[11px] text-gray-500 block mb-0.5';

  return (
    <div className={`card ${compact ? 'p-3' : 'p-4'} ${className}`}>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 mb-2">
        <div className="flex-1 min-w-[14rem]">
          <p className="text-sm font-semibold text-white">Financed on this bill</p>
          <p className="text-xs text-gray-500">
            {data?.summary.count
              ? `${data.summary.count} item${data.summary.count === 1 ? '' : 's'} · ${fmtMoney(data.summary.monthly)}/mo of the bill · ${fmtMoney(data.summary.remaining)} left${data.summary.lastPayoff ? ` · all paid off ${monthLabel(data.summary.lastPayoff)}` : ''}`
              : `Phones or equipment you pay off with ${providerName}'s bill.`}
          </p>
        </div>
        {!drafts && (
          <div className="flex gap-2 shrink-0">
            <label className="btn text-xs cursor-pointer">{reading ? 'Reading…' : 'Read a screenshot'}
              <input type="file" accept="application/pdf,image/*" multiple className="hidden" disabled={reading} onChange={e => { void read(e.target.files); e.target.value = ''; }} />
            </label>
            <button className="btn text-xs" onClick={() => { setAsOf(todayISO()); setDrafts([{ ...EMPTY }]); }}>+ Add</button>
          </div>
        )}
      </div>

      {live.map(i => {
        const pct = Math.round((i.now.made / i.paymentsTotal) * 100);
        return (
          <div key={i.id} className="py-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-sm text-gray-200">{i.label}{i.lineLast4 && !i.label.includes(i.lineLast4) ? <span className="text-xs text-gray-500"> · line ending {i.lineLast4}</span> : null}</span>
              <span className="text-sm text-white tabular-nums">{fmtMoney(i.monthly)}/mo</span>
            </div>
            <div className="financed-track h-1.5 rounded-full mt-1.5 overflow-hidden">
              <div className="financed-bar h-full rounded-full" style={{ width: `${pct}%` }} />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mt-1 text-xs text-gray-500">
              <span>{i.now.made} of {i.paymentsTotal} paid · {fmtMoney(i.now.remaining)} left{i.totalAmount ? ` of ${fmtMoney(i.totalAmount)}` : ''} · paid off {monthLabel(i.now.payoffMonth)}</span>
              <span className="flex gap-3">
                <button className="hover:text-white" onClick={() => { setAsOf(todayISO()); setDrafts([{ id: i.id, label: i.label, lineLast4: i.lineLast4 ?? '', monthly: String(i.monthly), paymentsMade: String(i.now.made), paymentsTotal: String(i.paymentsTotal), remaining: String(i.now.remaining), totalAmount: i.totalAmount != null ? String(i.totalAmount) : '' }]); }}>Edit</button>
                <button className="hover:text-white" onClick={() => { if (confirm(`Mark ${i.label} paid off?`)) void updateFinanced(i.id, { paidOff: true }).then(load); }}>Paid off</button>
                <button className="hover:text-red-400" onClick={() => { if (confirm(`Remove ${i.label}?`)) void deleteFinanced(i.id).then(load); }}>Remove</button>
              </span>
            </div>
          </div>
        );
      })}
      {done.length > 0 && <p className="text-xs text-gray-600 pt-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>Paid off: {done.map(i => `${i.label} (${monthLabel(i.now.payoffMonth)})`).join(', ')}</p>}

      {drafts && (
        <div className="space-y-3 pt-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          {drafts.map((d, i) => (
            <div key={i} className="grid grid-cols-2 md:grid-cols-4 gap-2 rounded-lg p-2" style={{ background: 'rgba(255,255,255,0.03)' }}>
              <div className="col-span-2"><span className={label}>What it is</span><input className={input} value={d.label} onChange={e => setD(i, { label: e.target.value })} placeholder="iPhone 16 Pro" /></div>
              <div><span className={label}>Line (last 4)</span><input className={input} inputMode="numeric" maxLength={4} value={d.lineLast4} onChange={e => setD(i, { lineLast4: e.target.value.replace(/\D/g, '') })} /></div>
              <div><span className={label}>Monthly</span><input className={input} type="number" step="0.01" inputMode="decimal" value={d.monthly} onChange={e => setD(i, { monthly: e.target.value })} /></div>
              <div><span className={label}>Payments made</span><input className={input} type="number" inputMode="numeric" value={d.paymentsMade} onChange={e => setD(i, { paymentsMade: e.target.value })} /></div>
              <div><span className={label}>Of (in all)</span><input className={input} type="number" inputMode="numeric" value={d.paymentsTotal} onChange={e => setD(i, { paymentsTotal: e.target.value })} placeholder="24" /></div>
              <div><span className={label}>Left to pay</span><input className={input} type="number" step="0.01" inputMode="decimal" value={d.remaining} onChange={e => setD(i, { remaining: e.target.value })} /></div>
              <div><span className={label}>Full price</span><input className={input} type="number" step="0.01" inputMode="decimal" value={d.totalAmount} onChange={e => setD(i, { totalAmount: e.target.value })} /></div>
              {drafts.length > 1 && <button className="col-span-2 md:col-span-4 text-left text-xs text-gray-500 hover:text-red-400" onClick={() => setDrafts(ds => ds && ds.filter((_, j) => j !== i))}>Leave this one out</button>}
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-gray-500">True as of</span>
            <input type="date" className="input-dark text-xs" value={asOf} onChange={e => setAsOf(e.target.value)} />
            <span className="text-gray-600">— each month after counts one more payment.</span>
          </div>
          {err && <p className="text-xs text-red-400">{err}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn text-xs" onClick={() => { setDrafts(null); setErr(null); }}>Cancel</button>
            <button className="btn btn-primary text-xs disabled:opacity-50" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : drafts.length > 1 ? `Save ${drafts.length}` : 'Save'}</button>
          </div>
        </div>
      )}
      {!drafts && err && <p className="text-xs text-red-400 mt-1">{err}</p>}
    </div>
  );
}
