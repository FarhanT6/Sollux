import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { createNotice, getNoticeDraft, previewNoticePdf, type NoticeContent, type NoticeDraft } from '../../api/client';
import type { Lease } from '../../types';
import { fmtMoney } from '../../lib/money';
import { describeApiError as apiError } from '../../lib/apiError';

/**
 * A 3-day notice being written: Sollux fills it in from the lease (who it is to, the premises, each
 * month owed on its due day, who the rent is paid to), every field can be changed, and the preview
 * beside it is the PDF itself in the owner's form — what prints is what is shown.
 */
export default function NoticeComposer({ leases, leaseId: initialLease, onCancel }: { leases: Lease[]; leaseId?: string; onCancel: () => void }) {
  const navigate = useNavigate();
  const [leaseId, setLeaseId] = useState(initialLease ?? '');
  const [draft, setDraft] = useState<NoticeDraft | null>(null);
  const [c, setC] = useState<NoticeContent | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft(null); setC(null); setErr(null);
    if (!leaseId) return;
    let live = true;
    setLoading(true);
    getNoticeDraft(leaseId)
      .then(d => { if (live) { setDraft(d); setC(d.content); } })
      .catch(e => { if (live) setErr(apiError(e, 'Could not fill in the notice for this lease.')); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [leaseId]);

  // The PDF preview, redrawn a moment after each change.
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [drawing, setDrawing] = useState(false);
  const urlRef = useRef<string | null>(null);
  useEffect(() => {
    if (!c) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setDrawing(true);
      previewNoticePdf(c, ctl.signal).then(blob => {
        const url = URL.createObjectURL(blob);
        if (urlRef.current) URL.revokeObjectURL(urlRef.current);
        urlRef.current = url;
        setPdfUrl(url);
      }).catch(() => { /* typing on; the next one draws */ }).finally(() => setDrawing(false));
    }, 450);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [c]);
  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  const total = useMemo(() => (c ? Math.round(c.lines.reduce((s, l) => s + (Number(l.amount) || 0), 0) * 100) / 100 : 0), [c]);
  const set = (patch: Partial<NoticeContent>) => setC(x => (x ? { ...x, ...patch } : x));
  const setPay = (patch: Partial<NoticeContent['payable']>) => setC(x => (x ? { ...x, payable: { ...x.payable, ...patch } } : x));
  const setLine = (i: number, patch: Partial<NoticeContent['lines'][number]>) =>
    setC(x => (x ? { ...x, lines: x.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) } : x));

  const missing = c ? [
    !c.to.trim() && 'who it is to', !c.premises.trim() && 'the premises', !c.lines.some(l => Number(l.amount) > 0) && 'a month owed',
    !c.signer.trim() && 'who signs it', !c.payable.name.trim() && 'who the rent is paid to', !c.payable.address.trim() && 'where it is paid',
  ].filter(Boolean) as string[] : [];

  async function save() {
    if (!c || missing.length) return;
    setSaving(true); setErr(null);
    try {
      const lines = c.lines.filter(l => Number(l.amount) > 0).map(l => ({ amount: Math.round(Number(l.amount) * 100) / 100, dueDate: l.dueDate }));
      const n = await createNotice(leaseId, { ...c, lines });
      navigate(`/notices/${n.id}`);
    } catch (e) { setErr(apiError(e, 'Could not save the notice.')); setSaving(false); }
  }

  const field = 'input-dark w-full text-sm mt-1';
  const label = 'block text-xs text-gray-400';
  return (
    <div className="card p-4 sm:p-5 mb-5">
      <div className="flex items-center justify-between gap-3 mb-3">
        <p className="text-sm text-white font-medium">New 3-day notice</p>
        <button onClick={onCancel} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
      </div>
      <label className={label}>Lease
        <select value={leaseId} onChange={e => setLeaseId(e.target.value)} className={field}>
          <option value="">Choose the tenant…</option>
          {leases.map(l => {
            const prop = l.unit?.property;
            const tenants = l.leaseTenants?.map(lt => lt.tenant.fullName).join(', ');
            return <option key={l.id} value={l.id}>{tenants || 'No tenant'} · {prop?.nickname || prop?.address}{l.unit?.unitLabel ? ` · ${l.unit.unitLabel}` : ''}</option>;
          })}
        </select>
      </label>
      {loading && <p className="text-xs text-gray-500 mt-3">Filling in the notice…</p>}
      {err && <p className="text-xs text-red-400 mt-3">{err}</p>}

      {c && draft && (
        <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] gap-5 mt-4">
          <div className="space-y-3 min-w-0">
            {draft.warnings.map(w => <p key={w} className="text-xs text-amber-400">{w}</p>)}
            <label className={label}>To (everyone on the lease)<input className={field} value={c.to} onChange={e => set({ to: e.target.value })} /></label>
            <label className={label}>Premises<input className={field} value={c.premises} onChange={e => set({ premises: e.target.value })} /></label>

            <div>
              <div className="flex items-baseline justify-between">
                <span className={label}>Rent owed, by the day each month was due</span>
                <span className="text-xs text-gray-500">Back rent on file {fmtMoney(draft.backRent)}{draft.thisMonthOwed > 0 ? ` · this month ${fmtMoney(draft.thisMonthOwed)}` : ''}</span>
              </div>
              <div className="mt-1 space-y-1.5">
                {c.lines.map((l, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <span className="text-gray-500 text-sm">$</span>
                    <input type="number" step="0.01" min="0" value={l.amount} onChange={e => setLine(i, { amount: e.target.value === '' ? 0 : Number(e.target.value) })} className="input-dark text-sm w-28 text-right" />
                    <span className="text-xs text-gray-500">due</span>
                    <input type="date" value={l.dueDate} onChange={e => setLine(i, { dueDate: e.target.value })} className="input-dark text-sm w-40" />
                    <button onClick={() => set({ lines: c.lines.filter((_, j) => j !== i) })} className="text-gray-500 hover:text-red-400 text-sm px-1" title="Take this month off">×</button>
                  </div>
                ))}
                <button onClick={() => set({ lines: [...c.lines, { amount: c.lines.at(-1)?.amount ?? 0, dueDate: c.lines.at(-1)?.dueDate ?? c.noticeDate }] })} className="text-xs text-amber-400 hover:text-amber-300">+ Add a month</button>
              </div>
              <p className="text-sm text-white mt-2">Total amount due <span className="font-semibold">{fmtMoney(total)}</span></p>
              <p className="text-[11px] text-gray-500 mt-1">Rent only: a 3-day notice may not include late fees, utilities or other charges.</p>
            </div>

            <div className="grid sm:grid-cols-2 gap-3">
              <label className={label}>Dated<input type="date" className={field} value={c.noticeDate} onChange={e => set({ noticeDate: e.target.value })} /></label>
              <label className={label}>Signed by (person authorized to give notice)<input className={field} value={c.signer} onChange={e => set({ signer: e.target.value })} /></label>
            </div>

            <p className="text-xs text-gray-300 pt-1">The rent is payable to <span className="text-gray-500">— kept for the next notice</span></p>
            <div className="grid sm:grid-cols-2 gap-3">
              <label className={label}>Name<input className={field} value={c.payable.name} onChange={e => setPay({ name: e.target.value })} /></label>
              <label className={label}>Phone<input className={field} value={c.payable.phone} onChange={e => setPay({ phone: e.target.value })} placeholder="(555) 123-4567" /></label>
              <label className={`${label} sm:col-span-2`}>Address (in person and by mail)<input className={field} value={c.payable.address} onChange={e => setPay({ address: e.target.value })} /></label>
              <label className={label}>Zelle email<input className={field} value={c.payable.email} onChange={e => setPay({ email: e.target.value })} placeholder="Leave empty to leave Zelle off" /></label>
              <label className={label}>In person, days and hours<input className={field} value={c.payable.hours} onChange={e => setPay({ hours: e.target.value })} /></label>
            </div>

            <div className="flex items-center gap-3 pt-2 flex-wrap">
              <button onClick={save} disabled={saving || missing.length > 0} className="btn btn-primary text-sm disabled:opacity-40">{saving ? 'Saving…' : 'Save notice'}</button>
              {missing.length > 0 && <span className="text-xs text-gray-500">Still needs {missing.join(', ')}.</span>}
            </div>
          </div>

          <div className="min-w-0">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs text-gray-500">Preview — the PDF as it prints</span>
              {drawing && <span className="text-xs text-gray-600">Updating…</span>}
            </div>
            <div className="rounded-lg overflow-hidden bg-white" style={{ aspectRatio: '8.5 / 11' }}>
              {pdfUrl ? <iframe title="3-day notice preview" src={`${pdfUrl}#toolbar=0&navpanes=0&view=FitH`} className="w-full h-full border-0" />
                : <div className="w-full h-full grid place-items-center text-gray-400 text-xs">Drawing the notice…</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
