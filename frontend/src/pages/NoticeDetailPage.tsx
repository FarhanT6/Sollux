import { useEffect, useRef, useState } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { LoadFailed } from '../components/ui';
import { getNotice, getNoticeFile, deleteNotice } from '../api/client';
import type { RentNotice } from '../types';
import { fmtDate } from '../lib/date';
import { fmtMoney } from '../lib/money';
import { printPdf, shareFile } from '../lib/native';
import { useDataRefresh } from '../lib/dataChanged';

/**
 * A 3-day notice as served, in the owner's own form: the PDF shown as it prints, to download, print or
 * open; the Word file to change by hand. Both are made from what the notice said when it was saved.
 */
export default function NoticeDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [notice, setNotice] = useState<RentNotice | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const urlRef = useRef<string | null>(null);
  const pdf = useRef<Blob | null>(null);

  useEffect(() => {
    if (!id) return;
    setLoadError(null); setLoading(true); pdf.current = null;
    getNotice(id).then(setNotice).catch(setLoadError).finally(() => setLoading(false));
    getNoticeFile(id, 'pdf').then(blob => {
      pdf.current = blob;
      const url = URL.createObjectURL(blob);
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = url; setPdfUrl(url);
    }).catch(() => setPdfUrl(null));
  }, [id, attempt]);
  useDataRefresh(() => { if (id) getNotice(id).then(setNotice).catch(() => {}); });
  useEffect(() => () => { if (urlRef.current) URL.revokeObjectURL(urlRef.current); }, []);

  async function download(format: 'pdf' | 'docx') {
    if (!id || !notice) return;
    setBusy(format);
    try { await shareFile(await getNoticeFile(id, format), `${notice.fileName ?? '3 Day Notice'}.${format}`); }
    catch { alert('Could not make the file. Try again.'); }
    finally { setBusy(null); }
  }
  async function print() {
    if (!id || !notice) return;
    setBusy('print');
    try { await printPdf(async () => pdf.current ?? getNoticeFile(id, 'pdf'), `${notice.fileName ?? '3 Day Notice'}.pdf`); }
    catch { alert('Could not print it. Download the PDF and print that.'); }
    finally { setBusy(null); }
  }
  async function handleDelete() {
    if (!confirm('Delete this notice record? This cannot be undone.')) return;
    await deleteNotice(id!);
    navigate('/tenants?tab=notices', { replace: true });
  }

  if (loading) return <div className="p-6 text-gray-500">Loading…</div>;
  if (!notice) return <LoadFailed what="this notice" error={loadError ?? { response: { status: 404 } }} onRetry={() => setAttempt(n => n + 1)} back={{ to: '/tenants?tab=notices', label: 'Back to notices' }} />;

  const property = notice.lease?.unit?.property;
  const tenants = notice.content?.to || notice.lease?.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || 'Tenant';
  return (
    <div className="p-4 sm:p-6 max-w-5xl mx-auto">
      <Link to="/tenants?tab=notices" className="text-xs text-gray-500 hover:text-gray-300">← 3-day notices</Link>
      <div className="flex items-start justify-between gap-4 mt-2 mb-4 flex-wrap">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold text-white">3-day notice · {tenants}</h1>
          <p className="text-sm text-gray-400 mt-0.5">
            {property?.nickname || property?.address}{notice.lease?.unit?.unitLabel ? ` · ${notice.lease.unit.unitLabel}` : ''} · dated {fmtDate(notice.noticeDate, 'MMMM d, yyyy')} · {fmtMoney(Number(notice.totalDue))} due
          </p>
        </div>
        <div className="flex gap-2 flex-wrap">
          <button onClick={() => download('pdf')} disabled={!!busy} className="btn btn-primary text-sm">{busy === 'pdf' ? 'Making…' : 'Download PDF'}</button>
          <button onClick={() => download('docx')} disabled={!!busy} className="btn text-sm" title="The same notice as a Word file, to change by hand">{busy === 'docx' ? 'Making…' : 'Download Word'}</button>
          <button onClick={() => void print()} disabled={!!busy} className="btn text-sm">{busy === 'print' ? 'Opening…' : 'Print'}</button>
          <button onClick={handleDelete} className="text-sm text-red-500 hover:text-red-400 border border-red-900/50 px-3 py-1.5 rounded-lg">Delete</button>
        </div>
      </div>
      <div className="rounded-lg overflow-hidden bg-white mx-auto max-w-3xl" style={{ aspectRatio: '8.5 / 11' }}>
        {pdfUrl ? <iframe title="3-day notice" src={`${pdfUrl}#view=FitH`} className="w-full h-full border-0" />
          : <div className="w-full h-full grid place-items-center text-gray-400 text-sm">Drawing the notice…</div>}
      </div>
    </div>
  );
}
