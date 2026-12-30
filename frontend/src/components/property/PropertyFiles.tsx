import OriginalQueue from './OriginalQueue';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../../api/client';
import { getArchiveReview, getPropertyFiles, openPropertyFile, confirmScannedDocument, deleteDocument, fileDocument, type PropertyFile, type DocumentFiling } from '../../api/client';
import { DOCUMENT_CATEGORY_LABELS, type DocumentCategory } from '../../types';
import { fmtDate } from '../../lib/date';
import { openFetched } from '../../lib/native';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';
import DriveButton from '../DriveButton';

/**
 * Every file Sollux holds for a property (GET /api/properties/:id/files):
 * the documents uploaded for it and, wherever else they were filed, its tax
 * bills, its accounts' bills and notices, leases and 3-day notices, receipts,
 * repair paperwork and photos, policies, legal papers and tax forms. The tab
 * used to list only the uploads, so a property with years of bills on file
 * read "No documents yet". Files of one account or one kind are grouped, the
 * newest few shown, and each says the tab its record lives on.
 */

/** The drawers, in the order they are listed; the uploaded categories after them. */
const ORDER = ['TAX', 'UTILITY', 'INSURANCE', 'HOA', 'LOAN', 'LEASE', 'LEGAL', 'EXPENSE_RECEIPT', 'MAINTENANCE',
  'APPLICATION', 'IDENTITY', 'SCREENING', 'CONTRACT', 'COURT_FILING', 'CORRESPONDENCE', 'OTHER'];
const LABEL: Record<string, string> = {
  ...DOCUMENT_CATEGORY_LABELS, UTILITY: 'Utility bills', LOAN: 'Loans', LEASE: 'Leases',
  EXPENSE_RECEIPT: 'Receipts & invoices', MAINTENANCE: 'Repairs & maintenance', OTHER: 'Other',
};
/** What an upload can be filed as from here. */
const UPLOAD_AS: DocumentCategory[] = ['INSURANCE', 'MAINTENANCE', 'TAX', 'EXPENSE_RECEIPT', 'UTILITY', 'LEGAL', 'HOA', 'LEASE', 'OTHER'];
const KIND: Record<PropertyFile['kind'], string> = {
  document: 'Uploaded', 'tax-bill': 'Tax bill', 'tax-document': 'Tax form', statement: 'Bill', 'service-notice': 'Notice', lease: 'Lease',
  'rent-notice': '3-day notice', expense: 'Receipt', repair: 'Repair', 'repair-photo': 'Photo', policy: 'Policy', compliance: 'Citation',
  legal: 'Legal', 'manager-statement': 'Manager',
};
/** A group shows this many before "Show all". */
const FEW = 3;

export default function PropertyFiles({ propertyId, onGoTab }: { propertyId: string; onGoTab?: (tab: string) => void }) {
  const [files, setFiles] = useState<PropertyFile[] | null>(null);
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [uploadAs, setUploadAs] = useState<DocumentCategory>('INSURANCE');
  const [archiveOnly, setArchiveOnly] = useState(false);
  const [result, setResult] = useState('');
  const [uploading, setUploading] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // What reading an upload did: put on an account's policy, no account for it, or a bill left here.
  const [filed, setFiled] = useState<{ text: string; accountId?: string } | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const navigate = useNavigate();

  const load = () => getPropertyFiles(propertyId).then(r => { setFiles(r.files); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { setFiles(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [propertyId]);
  useDataRefresh(load);

  async function view(f: PropertyFile) {
    setNote(null);
    setNote(null);
    if (f.kind === 'rent-notice') { navigate(`/notices/${f.ref.split(':')[1]}`); return; }
    try {
      await openFetched(async () => {
        const r = await openPropertyFile(propertyId, f.ref);
        if (!r.url) throw new Error('no link');
        return r.url;
      });
    } catch (e) { setNote(describeApiError(e, `Could not open ${f.title}.`)); }
  }
  async function remove(f: PropertyFile) {
    if (!f.uploaded || !confirm(`Delete ${f.title}?`)) return;
    await deleteDocument(f.ref.split(':')[1]);
    setFiles(prev => (prev ?? []).filter(x => x.ref !== f.ref));
  }
  // No filing calls in archive mode, even when the category is Insurance.
  async function importFiles(batch: File[]) {
    if (!batch.length) return;
    if (!archiveOnly) return upload(batch[0]);
    setUploading(true); setNote(null); setFiled(null); setResult('');
    let saved = 0, duplicates = 0;
    const failedNames: string[] = [];
    try {
      for (const [i,file] of batch.entries()) {
        setResult('Archiving ' + (i+1) + ' of ' + batch.length);
        try {
          if (file.size > 35*1024*1024 || await file.slice(0, 5).text() !== '%PDF-') {
            failedNames.push(file.name + ' (requires PDF up to 35 MB)'); continue;
          }
          const fileData = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(reader.error);
            reader.onload = () => resolve(String(reader.result).split(',')[1]);
            reader.readAsDataURL(file);
          });
          const doc = await confirmScannedDocument({fileData, filename:file.name, propertyId,
            driveSourceId:(file as File & {driveSourceId?:string}).driveSourceId,
            category:uploadAs, title:file.name, pageCount:1, archiveOnly:true});
          if (doc.sourceType !== 'ARCHIVE') {
            setNote('Server archive mode unavailable. Check the last upload before retrying.'); break;
          }
          if (doc.duplicate) duplicates++; else saved++;
        } catch (e) {
          failedNames.push(file.name + ' (' + describeApiError(e,'check file') + ')');
        }
      }
    } finally {
      setResult(saved + ' saved · ' + duplicates + ' identical archives skipped · ' + (batch.length-saved-duplicates) + ' unconfirmed');
      if (failedNames.length) setNote(failedNames.join(' • '));
      await load();
      setUploading(false);
    }
  }

  async function downloadOriginal(f:PropertyFile) {
    setNote(null);
    try {
      const {data}=await api.get<Blob>('/scanned-documents/'+encodeURIComponent(f.ref.split(':')[1])+'/original',{params:{propertyId},responseType:'blob'});
      if(!/^(?:%PDF-|(?:[ \t\r\n]{1,32}|%%BILLID : [A-Za-z0-9]{1,80}\r?\n)%PDF-\d\.\d(?:\r|\n))/.test(await data.slice(0,128).text())) throw Error('Invalid PDF');
      const link=document.createElement('a');
      link.href=URL.createObjectURL(data);
      link.download=/\.pdf$/i.test(f.title)?f.title:f.title+'.pdf';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),60000);
    } catch {setNote('Could not verify or download the stored PDF. Please retry.')}
  }
  async function exportReview(f:PropertyFile) {
    try {
      const report = await getArchiveReview(f.ref.split(':')[1]);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
      link.download = f.title + '.' + report.id.slice(-8) + '.review.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href),30000);
    } catch (e) { setNote(describeApiError(e,'Review unavailable.')); }
  }
  async function upload(file: File) {
    setUploading(true); setNote(null);
    try {
      const base64: string = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve((reader.result as string).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const doc = await confirmScannedDocument({ fileData: base64, filename: file.name, propertyId, category: uploadAs, title: file.name, pageCount: 1 });
      await load();
      setUploading(false);
      // An insurance policy's document goes on its account too; anything else stays only here.
      void read(doc.id, false);
    } catch (err: any) {
      setNote(err?.response?.status === 413 ? 'That file is too large to upload. Try a smaller PDF or compress it.' : describeApiError(err, 'Upload failed. Please try again.'));
    } finally { setUploading(false); }
  }
  async function read(id: string, asked: boolean) {
    setReading(id); setFiled(null); setNote(null);
    try {
      const r: DocumentFiling = await fileDocument(id, asked);
      if (r.outcome === 'policy') setFiled({ text: `Read it: ${r.note}`, accountId: r.accountId });
      else if (r.outcome === 'no-account') setFiled({ text: `Read it: ${r.note}` });
      else if (r.outcome === 'bill' && asked) setFiled({ text: 'Read it: it is a bill, so it stays here only. To put a bill on its account, import it from Add.' });
      else if (asked) setFiled({ text: 'Read it: not an insurance policy, so there is nothing to put on an account. It stays here.' });
      await load();
    } catch (e) { if (asked) setNote(describeApiError(e, 'Could not read it.')); }
    finally { setReading(null); }
  }

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const f of files ?? []) c[f.category] = (c[f.category] ?? 0) + 1;
    return c;
  }, [files]);
  const [kind,setKind] = useState('');
  const [state,setState] = useState('');
  const [group,setGroup] = useState('');
  const [year,setYear] = useState('');
  const [order,setOrder] = useState('');
  const reset = () => {
    setSearch(''); setFilter(''); setKind(''); setState(''); setGroup(''); setYear(''); setOrder('');
    setLimits({}); setOpen({});
  };
  useEffect(() => { reset(); }, [propertyId]);
  const index = useMemo(() => (files ?? []).map(f => {
    const detail = (f.detail || '').split('https://drive.google.com/')[0];
    const years = Array.from(new Set((f.title + ' ' + (f.date || '')).match(/(?<!\d)(?:19|20)\d{2}(?!\d)/g) || []));
    const tags = [f.uploaded ? 'Uploads' : 'Linked records'];
    if (f.ref.startsWith('document:arc')) tags.push('Archive PDFs');
    if (/Original verified/i.test(detail)) tags.push('Original verified');
    if (/review flag|needs retry|inspect manually/i.test(detail)) tags.push('Review mentioned');
    if (/\b[1-9]\d* OCR pages/i.test(detail)) tags.push('OCR used');
    const haystack = [f.title, detail, f.group, f.tab, f.date, LABEL[f.category], KIND[f.kind], ...tags].join(' ').toLowerCase();
    return { f, years, tags, haystack };
  }), [files]);
  const options = useMemo(() => {
    const unique = (values:string[]) => Array.from(new Set(values.filter(Boolean))).sort();
    return {
      years:unique(index.flatMap(i => i.years)).reverse(),
      groups:unique(index.map(i => i.f.group || '')),
      kinds:unique(index.map(i => i.f.kind)) as PropertyFile['kind'][],
      tags:unique(index.flatMap(i => i.tags)),
    };
  },[index]);
  const drawers = [...ORDER, ...Object.keys(counts).filter(c => !ORDER.includes(c))].filter(c => counts[c]);
  const q = search.trim().toLowerCase();
  const shown = useMemo(() => {
    const terms = q.split(/\s+/);
    const rows = index.filter(({f,years,tags,haystack}) =>
      (!filter || f.category === filter) && (!year || years.includes(year)) &&
      (!kind || f.kind === kind) && (!group || f.group === group) &&
      (!state || tags.includes(state)) && terms.every(term => haystack.includes(term))
    ).map(i => i.f);
    if (order === 'name') rows.sort((a,b) => a.title.localeCompare(b.title,undefined,{numeric:true}));
    else if (order) rows.sort((a,b) => !a.date || !b.date ? Number(!!b.date)-Number(!!a.date)
      : a.date.localeCompare(b.date) * (order === 'old' ? 1 : -1));
    return rows;
  },[index,q,filter,year,kind,group,state,order]);
  const active = !!(q || filter || year || kind || group || state || order);
  useEffect(() => { setLimits({}); },[q,filter,year,kind,group,state,order]);

  // One drawer: its loose files, then each group (an account, the tax bills) with its newest few.
  const drawer = (cat: string, list: PropertyFile[]) => {
    const limit = limits[cat] ?? 50;
    const groups = new Map<string, PropertyFile[]>();
    const loose: PropertyFile[] = [];
    for (const f of list.slice(0,limit)) {
      if (f.group && !order) { if (!groups.has(f.group)) groups.set(f.group, []); groups.get(f.group)!.push(f); } else loose.push(f);
    }
    return (
      <div key={cat} className="mb-5">
        {!filter && <p className="section-label">{LABEL[cat] ?? cat} · {list.length}</p>}
        <div className="space-y-2">
          {list.length > limit && <button className="btn text-xs" onClick={() => setLimits(old => ({ ...old, [cat]: limit + 50 }))}>
            Load {Math.min(50, list.length-limit)} more · {list.length-limit} remaining
          </button>}
          {loose.map(f => f.group ? line(f) : row(f))}
          {[...groups.entries()].map(([g, fs]) => {
            const key = `${cat}|${g}`;
            const all = open[key] || !!q || fs.length <= FEW + 1;
            return (
              <div key={key} className="card p-3">
                <div className="flex items-center justify-between gap-2 mb-1">
                  <p className="text-sm font-semibold text-white">{g}</p>
                  <span className="text-xs text-gray-500">{fs.length} file{fs.length === 1 ? '' : 's'}{fs[0]?.tab && onGoTab ? <> · <button onClick={() => onGoTab(fs[0].tab!)} className="text-amber-400 hover:text-amber-300">{fs[0].tab} tab</button></> : null}</span>
                </div>
                <div>
                  {(all ? fs : fs.slice(0, FEW)).map(f => line(f))}
                </div>
                {fs.length > FEW + 1 && !q && (
                  <button onClick={() => setOpen(o => ({ ...o, [key]: !o[key] }))} className="text-xs text-gray-400 hover:text-white mt-1">
                    {open[key] ? 'Show fewer' : `Show all ${fs.length}`}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  };
  // A file inside a group: one line.
  const line = (f: PropertyFile) => (
    <div key={f.ref} className="flex items-center gap-3 py-1.5 text-sm" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
      <span className="flex-1 min-w-0">
        <span className="text-gray-200">{f.title}</span>
        {f.detail && <span className="block text-xs text-gray-500 truncate">{f.detail}</span>}
      </span>
      <span className="text-xs text-gray-500 w-24 text-right shrink-0">{f.date ? fmtDate(f.date) : ''}</span>
      <button onClick={() => void view(f)} className="text-xs text-amber-400 hover:text-amber-300 w-10 text-right shrink-0">View</button>
    </div>
  );
  // A file on its own: a card.
  const row = (f: PropertyFile) => (
    <div key={f.ref} className="card p-3 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="flex items-center gap-2 mb-0.5 flex-wrap">
          <p className="text-sm font-semibold text-white">{f.title}</p>
          <span className="pill pill-gray">{KIND[f.kind]}</span>
        </div>
        <p className="text-xs text-gray-500">
          {[f.date ? fmtDate(f.date) : null, f.detail?.replace(/ · https:\/\/drive\.google\.com\/open\?id=[\w-]+$/,"")].filter(Boolean).join(' · ')}
          {f.tab && onGoTab && <> · <button onClick={() => onGoTab(f.tab!)} className="text-amber-400/80 hover:text-amber-300">{f.tab} tab</button></>}
        </p>
      </div>
      <div className="flex gap-3 flex-shrink-0">
        <button onClick={() => void view(f)} className="text-xs text-amber-400 hover:text-amber-300">{f.ref.startsWith('document:arc')?'View PDF':'View'}</button>
        {f.kind === 'document' && f.ref.split(':')[1]?.startsWith('arc') && (
          <>
            <button onClick={() => void downloadOriginal(f)} className="text-xs text-amber-400">Download PDF</button>
            <details className="text-xs text-gray-400"><summary className="cursor-pointer">Details</summary>
              <button onClick={() => void exportReview(f)}>Extraction report (JSON)</button>
            </details>
          </>
        )}
        {!archiveOnly && !f.ref.startsWith('document:arc') && f.readable && f.kind === 'document' && (
          <button onClick={() => void read(f.ref.split(':')[1], true)} disabled={!!reading} className="text-xs text-gray-400 hover:text-white disabled:opacity-50"
            title="Read it: an insurance policy's document goes on its account (term, premium, limits); a bill stays here">
            {reading === f.ref.split(':')[1] ? 'Reading…' : 'Read it'}
          </button>
        )}
        {f.uploaded && <button onClick={() => void remove(f)} className="text-xs text-red-500 hover:text-red-400">Delete</button>}
      </div>
    </div>
  );

  return (
    <div>
      <OriginalQueue />
      <div className="card p-3 mb-4 flex items-center gap-2 flex-wrap">
        <span className="text-xs text-gray-400">Add a document:</span>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={archiveOnly} disabled={uploading || !!reading}
            onChange={e => { setArchiveOnly(e.target.checked); setResult(''); setNote(null); setFiled(null); }} />
          Archive and extract PDFs (no AI)
        </label>
        {archiveOnly && <span className="text-xs text-gray-400">Saves originals and reads embedded text. Identical archives are skipped. View or download the stored PDF. Scans may need OCR. No balances change. Drive folders include up to 150 PDFs per folder. Choose one category per batch.</span>}
        <select disabled={uploading} value={uploadAs} onChange={e => setUploadAs(e.target.value as DocumentCategory)} className="input-dark text-xs">
          {UPLOAD_AS.map(c => <option key={c} value={c}>{DOCUMENT_CATEGORY_LABELS[c]}</option>)}
        </select>
        <label className="btn btn-primary text-xs cursor-pointer">
          {uploading ? 'Uploading…' : '+ Import file'}
          <input type="file" multiple={archiveOnly} accept={archiveOnly ? "application/pdf" : "application/pdf,image/*"} className="hidden" disabled={uploading}
            onChange={e => { void importFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
        </label>
        <DriveButton key={propertyId + String(archiveOnly) + uploadAs} folders={archiveOnly} multiple={archiveOnly} disabled={uploading} onFiles={fs => void importFiles(fs)} className="btn text-xs disabled:opacity-50" />
        <span className="text-xs text-gray-600">or scan from the <Link to="/scan" className="text-amber-400 hover:text-amber-300">Scan</Link> page</span>
      </div>
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <select aria-label="Category" value={filter} onChange={e => setFilter(e.target.value)} className="input-dark text-xs">
          <option value="">All files ({files?.length ?? 0})</option>
          {drawers.map(c => <option key={c} value={c}>{LABEL[c] ?? c} ({counts[c]})</option>)}
        </select>
        <input aria-label="Search property files" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search names, accounts, dates…" className="input-dark text-xs flex-1 min-w-[10rem]" />
        <select aria-label="File type" value={kind} onChange={e=>setKind(e.target.value)} className="input-dark text-xs">
          <option value="">All file types</option>
          {options.kinds.map(k=><option key={k} value={k}>{KIND[k]}</option>)}
        </select>
        <select aria-label="Year in title or file date" value={year} onChange={e=>setYear(e.target.value)} className="input-dark text-xs">
          <option value="">Year in title or date</option>
          {options.years.map(y=><option key={y}>{y}</option>)}
        </select>
        <select aria-label="Account or group" value={group} onChange={e=>setGroup(e.target.value)} className="input-dark text-xs max-w-full">
          <option value="">All accounts &amp; groups</option>
          {options.groups.map(g=><option key={g}>{g}</option>)}
        </select>
        <select aria-label="Source or archive note" value={state} onChange={e=>setState(e.target.value)} className="input-dark text-xs">
          <option value="">Source or archive note</option>
          {options.tags.map(t=><option key={t}>{t}</option>)}
        </select>
        <select aria-label="Sort within category" value={order} onChange={e=>setOrder(e.target.value)} className="input-dark text-xs">
          <option value="">Grouped</option><option value="new">Newest first</option><option value="old">Oldest first</option><option value="name">Name A–Z</option>
        </select>
        <span className="text-xs" role="status">{shown.length} of {files?.length ?? 0} files</span>
        {active && <button className="btn text-xs" onClick={reset}>Clear filters</button>}
      </div>
      {result && <p role="status" className="text-xs mb-3">{result}</p>}
      {note && <p className="text-xs text-red-400 mb-3">{note}</p>}
      {reading && !filed && <p className="text-xs text-gray-400 mb-3">Reading the document…</p>}
      {filed && (
        <p className="text-xs text-gray-300 mb-3">
          {filed.text}
          {filed.accountId && <> <Link to={`/properties/${propertyId}/utilities/${filed.accountId}`} className="text-amber-400 hover:text-amber-300">Open the account</Link></>}
        </p>
      )}

      {failed ? (
        <div className="card p-4 flex items-center justify-between gap-3 text-sm">
          <span className="text-gray-300">Couldn't load the files.</span>
          <button onClick={() => void load()} className="btn text-xs">Try again</button>
        </div>
      ) : files == null ? <p className="text-sm text-gray-500">Loading…</p>
      : shown.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">
          {active ? 'No files match these filters.' : 'No files for this property yet. Bills, tax bills, leases and receipts show here once they are in Sollux; or import one above.'}
        </div>
      ) : (filter ? [filter] : drawers).map(c => {
        const list = shown.filter(f => f.category === c);
        return list.length ? drawer(c, list) : null;
      })}
    </div>
  );
}
