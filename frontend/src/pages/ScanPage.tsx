import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { format } from 'date-fns';
import { PageHeader } from '../components/ui';
import { Screen, Segmented, Section, Row, Sheet, usePhone } from '../ios';
import { loadOpenCv } from '../lib/opencvLoader';
import {
  analyzeScannedDocument, confirmScannedDocument,
  getDocuments, getDocumentUrl, deleteDocument, getProperties,
} from '../api/client';
import type { DocumentCategory, DocumentClassification, DocumentMatch, Document, Property } from '../types';
import { DOCUMENT_CATEGORY_LABELS } from '../types';
import { fmtDate } from '../lib/date';
import { openFetched } from '../lib/native';

type Corners = {
  topLeftCorner: { x: number; y: number };
  topRightCorner: { x: number; y: number };
  bottomLeftCorner: { x: number; y: number };
  bottomRightCorner: { x: number; y: number };
};

interface ScannedPage {
  id: string;
  dataUrl: string; // corrected JPEG, base64 data URL
}

type Step = 'capture' | 'analyzing' | 'review' | 'saved';

export default function ScanPage() {
  const phone = usePhone();
  const [searchParams, setSearchParams] = useSearchParams();
  const mainTab = (searchParams.get('tab') as 'capture' | 'library') || 'capture';

  const [pages, setPages] = useState<ScannedPage[]>([]);
  const [capturing, setCapturing] = useState<{ img: HTMLImageElement; corners: Corners } | null>(null);
  const [step, setStep] = useState<Step>('capture');
  const [error, setError] = useState<string | null>(null);
  const [loadingCv, setLoadingCv] = useState(false);

  const [pdfBase64, setPdfBase64] = useState<string | null>(null);
  const [classified, setClassified] = useState<DocumentClassification | null>(null);
  const [match, setMatch] = useState<DocumentMatch | null>(null);
  const [properties, setProperties] = useState<{ id: string; address: string; nickname?: string }[]>([]);
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<DocumentCategory>('OTHER');
  const [propertyId, setPropertyId] = useState('');
  const [saving, setSaving] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setError(null);
    setLoadingCv(true);
    try {
      const img = await loadImage(file);
      const [{ default: jscanify }] = await Promise.all([import('jscanify/client'), loadOpenCv()]);
      const cv = (window as any).cv;
      const scanner = new jscanify();
      const cvImg = cv.imread(img);
      let corners: Corners | null = null;
      try {
        const contour = scanner.findPaperContour(cvImg);
        if (contour) {
          const c = scanner.getCornerPoints(contour, cvImg);
          if (c.topLeftCorner && c.topRightCorner && c.bottomLeftCorner && c.bottomRightCorner) {
            corners = c as Corners;
          }
          contour.delete?.();
        }
      } finally {
        cvImg.delete();
      }
      if (!corners) {
        const inset = 0.06;
        corners = {
          topLeftCorner: { x: img.naturalWidth * inset, y: img.naturalHeight * inset },
          topRightCorner: { x: img.naturalWidth * (1 - inset), y: img.naturalHeight * inset },
          bottomLeftCorner: { x: img.naturalWidth * inset, y: img.naturalHeight * (1 - inset) },
          bottomRightCorner: { x: img.naturalWidth * (1 - inset), y: img.naturalHeight * (1 - inset) },
        };
      }
      setCapturing({ img, corners });
    } catch {
      setError('Could not process that photo. Try again with better lighting.');
    } finally {
      setLoadingCv(false);
    }
  }

  async function confirmPage() {
    if (!capturing) return;
    const { default: jscanify } = await import('jscanify/client');
    const scanner = new jscanify();
    const { topLeftCorner, topRightCorner, bottomLeftCorner, bottomRightCorner } = capturing.corners;
    const width = Math.round(Math.hypot(topRightCorner.x - topLeftCorner.x, topRightCorner.y - topLeftCorner.y));
    const height = Math.round(Math.hypot(bottomLeftCorner.x - topLeftCorner.x, bottomLeftCorner.y - topLeftCorner.y));
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(width, height, 1));
    const outW = Math.max(200, Math.round(width * scale));
    const outH = Math.max(200, Math.round(height * scale));

    const canvas = scanner.extractPaper(capturing.img, outW, outH, capturing.corners);
    if (!canvas) { setError('Could not extract the page. Try adjusting the corners.'); return; }
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    setPages(prev => [...prev, { id: `${Date.now()}_${prev.length}`, dataUrl }]);
    setCapturing(null);
  }

  function removePage(id: string) {
    setPages(prev => prev.filter(p => p.id !== id));
  }

  async function finishScan() {
    if (pages.length === 0) return;
    setError(null);
    setStep('analyzing');
    try {
      const { jsPDF } = await import('jspdf');
      const doc = new jsPDF({ unit: 'pt', format: 'letter' });
      pages.forEach((p, i) => {
        if (i > 0) doc.addPage();
        const pageW = doc.internal.pageSize.getWidth();
        const pageH = doc.internal.pageSize.getHeight();
        const margin = 24;
        const maxW = pageW - margin * 2;
        const maxH = pageH - margin * 2;
        const props = (doc as any).getImageProperties(p.dataUrl);
        const ratio = Math.min(maxW / props.width, maxH / props.height);
        const w = props.width * ratio;
        const h = props.height * ratio;
        doc.addImage(p.dataUrl, 'JPEG', (pageW - w) / 2, (pageH - h) / 2, w, h);
      });
      const dataUri: string = doc.output('datauristring');
      const base64 = dataUri.split(',')[1];
      setPdfBase64(base64);

      const result = await analyzeScannedDocument(base64);
      setClassified(result.classified);
      setMatch(result.match);
      setProperties(result.properties);
      setTitle(result.classified.title);
      setCategory(result.classified.category);
      if (result.match.confidence === 'high' || result.match.confidence === 'medium') {
        setPropertyId(result.match.propertyId || '');
      } else {
        setPropertyId('');
      }
      setStep('review');
    } catch {
      setError('Failed to analyze the scan. You can still save it manually below.');
      setStep('review');
    }
  }

  async function handleSave() {
    if (!pdfBase64 || !title) return;
    setSaving(true);
    setError(null);
    try {
      await confirmScannedDocument({
        fileData: pdfBase64,
        filename: `${title}.pdf`,
        propertyId: propertyId || null,
        category,
        title,
        pageCount: pages.length,
      });
      setStep('saved');
    } catch (e: any) {
      const body = e?.response?.data;
      const detail = body ? [body.error, body.code, body.details ? JSON.stringify(body.details) : null].filter(Boolean).join(' — ') : (e?.response?.status || e?.message);
      setError(detail ? `Failed to save the document: ${detail}` : 'Failed to save the document. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  function resetAll() {
    setPages([]);
    setCapturing(null);
    setStep('capture');
    setPdfBase64(null);
    setClassified(null);
    setMatch(null);
    setProperties([]);
    setTitle('');
    setCategory('OTHER');
    setPropertyId('');
    setError(null);
  }

  const setTab = (t: 'capture' | 'library') => setSearchParams({ tab: t }, { replace: true });

  // Phone: the iOS screen, a segmented Scan / Library switch, a big capture
  // button, and the library as a list. The scanning steps are the same.
  if (phone) {
    return (
      <Screen title="Scan" subtitle={mainTab === 'library' ? 'Everything you have scanned' : 'Photograph mail; Sollux files it'}>
        <Segmented label="Scan or library" value={mainTab} onChange={setTab}
          options={[{ value: 'capture', label: 'Scan' }, { value: 'library', label: 'Library' }]} />
        {mainTab === 'library' ? <DocumentLibraryPhone /> : (
          <>
            {error && <div className="ios-card ios-red" style={{ marginBottom: 16, fontSize: 15 }}>{error}</div>}
            {step === 'saved' ? (
              <div className="ios-empty">
                <div style={{ fontSize: 44 }}>✓</div>
                <h3>Document saved</h3>
                Filed as {DOCUMENT_CATEGORY_LABELS[category]}{propertyId ? '' : ' in Documents'}.
                <div style={{ marginTop: 20 }}><button className="ios-btn filled" onClick={resetAll}>Scan another</button></div>
              </div>
            ) : step === 'review' ? (
              <ReviewForm pages={pages} title={title} setTitle={setTitle} category={category} setCategory={setCategory}
                propertyId={propertyId} setPropertyId={setPropertyId} properties={properties} match={match}
                saving={saving} onSave={handleSave} onBack={() => setStep('capture')} />
            ) : step === 'analyzing' ? (
              <div className="ios-empty"><div className="ios-spinner" style={{ margin: '0 auto 12px' }} />Reading the document…</div>
            ) : capturing ? (
              <CornerAdjust img={capturing.img} corners={capturing.corners}
                onChange={corners => setCapturing({ img: capturing.img, corners })} onConfirm={confirmPage} onCancel={() => setCapturing(null)} />
            ) : (
              <>
                <input ref={fileInputRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={handleFileSelected} />
                <div className="ios-card" style={{ textAlign: 'center', padding: '28px 20px', marginBottom: 20 }}>
                  <div style={{ width: 64, height: 64, borderRadius: 18, background: 'var(--ios-tint-soft)', color: 'var(--ios-tint)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 12px' }}>
                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2" /><path d="M7 12h10" /></svg>
                  </div>
                  <div style={{ fontSize: 20, fontWeight: 600, marginBottom: 4 }}>{pages.length === 0 ? 'Scan a document' : `${pages.length} page${pages.length > 1 ? 's' : ''} captured`}</div>
                  <div className="ios-muted" style={{ fontSize: 15, marginBottom: 18 }}>Edges are found and straightened, then it is filed to the right property.</div>
                  <button className="ios-btn filled" disabled={loadingCv} onClick={() => fileInputRef.current?.click()}>
                    {loadingCv ? 'Loading scanner…' : pages.length === 0 ? 'Scan' : 'Add a page'}
                  </button>
                </div>
                {pages.length > 0 && (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10, marginBottom: 20 }}>
                      {pages.map((pg, i) => (
                        <div key={pg.id} style={{ position: 'relative', borderRadius: 12, overflow: 'hidden', aspectRatio: '3 / 4', background: 'var(--ios-cell)' }}>
                          <img src={pg.dataUrl} alt={`Page ${i + 1}`} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          <button onClick={() => removePage(pg.id)} aria-label="Remove page"
                            style={{ position: 'absolute', top: 6, right: 6, width: 24, height: 24, borderRadius: 12, border: 0, background: 'rgba(0,0,0,0.6)', color: '#fff' }}>×</button>
                          <span style={{ position: 'absolute', bottom: 6, left: 8, color: '#fff', fontSize: 12, fontWeight: 600, textShadow: '0 1px 2px rgba(0,0,0,0.6)' }}>{i + 1}</span>
                        </div>
                      ))}
                    </div>
                    <button className="ios-btn gray" onClick={finishScan}>Done · file {pages.length} page{pages.length > 1 ? 's' : ''}</button>
                  </>
                )}
              </>
            )}
          </>
        )}
      </Screen>
    );
  }

  return (
    <div>
      <PageHeader title="Scan" subtitle="Digitize physical mail — auto edge-detect, correct, and file it to the right property" />

      <div className="flex border-b px-6" style={{ borderColor: 'rgba(255,255,255,0.08)' }}>
        {(['capture', 'library'] as const).map(t => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`text-sm py-3 px-4 border-b-2 transition-colors ${
              mainTab === t
                ? 'border-amber-400 text-amber-400 font-medium'
                : 'border-transparent text-gray-500 hover:text-gray-300'
            }`}
          >
            {t === 'capture' ? 'Scan' : 'Library'}
          </button>
        ))}
      </div>

      {mainTab === 'library' ? (
        <DocumentLibrary />
      ) : (
      <div className="p-6 max-w-3xl mx-auto">
        {error && (
          <div className="text-sm text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2 mb-4">{error}</div>
        )}

        {step === 'saved' ? (
          <div className="text-center py-16">
            <p className="text-lg font-semibold text-white mb-1">Document saved</p>
            <p className="text-sm text-gray-500 mb-6">
              Filed as {DOCUMENT_CATEGORY_LABELS[category]}{propertyId ? '' : ' in the generic Documents bucket'}.
            </p>
            <button onClick={resetAll} className="btn-primary px-4 py-2 text-sm">Scan another document</button>
          </div>
        ) : step === 'review' ? (
          <ReviewForm
            pages={pages}
            title={title} setTitle={setTitle}
            category={category} setCategory={setCategory}
            propertyId={propertyId} setPropertyId={setPropertyId}
            properties={properties}
            match={match}
            saving={saving}
            onSave={handleSave}
            onBack={() => setStep('capture')}
          />
        ) : step === 'analyzing' ? (
          <div className="text-center py-16 text-sm text-gray-500">Analyzing document…</div>
        ) : capturing ? (
          <CornerAdjust
            img={capturing.img}
            corners={capturing.corners}
            onChange={corners => setCapturing({ img: capturing.img, corners })}
            onConfirm={confirmPage}
            onCancel={() => setCapturing(null)}
          />
        ) : (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={handleFileSelected}
            />
            <div className="flex items-center justify-between mb-4">
              <p className="text-sm text-gray-400">
                {pages.length === 0 ? 'Capture the first page' : `${pages.length} page${pages.length > 1 ? 's' : ''} captured`}
              </p>
              <button
                disabled={loadingCv}
                onClick={() => fileInputRef.current?.click()}
                className="btn-primary px-4 py-2 text-sm disabled:opacity-50"
              >
                {loadingCv ? 'Loading scanner…' : pages.length === 0 ? '+ Capture page' : '+ Add another page'}
              </button>
            </div>

            {pages.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 sm:grid-cols-4 gap-3 mb-6">
                {pages.map((p, i) => (
                  <div key={p.id} className="relative rounded-lg overflow-hidden border border-white/10">
                    <img src={p.dataUrl} alt={`Page ${i + 1}`} className="w-full h-32 object-cover" />
                    <button
                      onClick={() => removePage(p.id)}
                      className="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/70 text-white text-xs leading-none flex items-center justify-center hover:bg-red-600"
                    >×</button>
                    <span className="absolute bottom-1 left-1 text-[10px] text-white bg-black/60 rounded px-1">{i + 1}</span>
                  </div>
                ))}
              </div>
            )}

            {pages.length > 0 && (
              <button onClick={finishScan} className="btn-primary px-4 py-2 text-sm">
                Finish scan &amp; auto-sort ({pages.length} page{pages.length > 1 ? 's' : ''})
              </button>
            )}
          </>
        )}
      </div>
      )}
    </div>
  );
}

// ─── Document library (all scanned documents, including unfiled) ────────────

function DocumentLibrary() {
  const [documents, setDocuments] = useState<Document[] | null>(null);
  const [properties, setProperties] = useState<Property[]>([]);
  const [propertyFilter, setPropertyFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');

  useEffect(() => {
    getProperties().then(setProperties);
  }, []);

  useEffect(() => {
    getDocuments({
      propertyId: propertyFilter || undefined,
      category: (categoryFilter || undefined) as DocumentCategory | undefined,
    }).then(setDocuments);
  }, [propertyFilter, categoryFilter]);

  async function view(doc: Document) {
    await openFetched(() => getDocumentUrl(doc.id));
  }
  async function remove(doc: Document) {
    if (!confirm('Delete this scanned document?')) return;
    await deleteDocument(doc.id);
    setDocuments(prev => (prev ?? []).filter(d => d.id !== doc.id));
  }

  return (
    <div className="p-4 sm:p-6 max-w-3xl mx-auto">
      <div className="flex gap-3 mb-4">
        <select value={propertyFilter} onChange={e => setPropertyFilter(e.target.value)} className="field-input flex-1">
          <option value="">All properties</option>
          <option value="none">Unfiled (no property match)</option>
          {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
        </select>
        <select value={categoryFilter} onChange={e => setCategoryFilter(e.target.value)} className="field-input flex-1">
          <option value="">All categories</option>
          {Object.entries(DOCUMENT_CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
        </select>
      </div>

      {!documents ? (
        <p className="text-sm text-gray-500 py-8 text-center">Loading…</p>
      ) : documents.length === 0 ? (
        <p className="text-sm text-gray-500 py-8 text-center">No scanned documents match these filters.</p>
      ) : (
        <div className="space-y-2">
          {documents.map(d => (
            <div key={d.id} className="card p-3 flex items-center justify-between gap-3">
              {/* min-w-0 + truncate: a long file name used to push the row, and the page, wider than a phone. */}
              <div className="min-w-0">
                <div className="flex items-center gap-2 mb-0.5 flex-wrap">
                  <p className="text-sm font-semibold text-white truncate max-w-full">{d.title}</p>
                  <span className="text-xs px-2 py-0.5 rounded-full bg-white/10 text-gray-300">{DOCUMENT_CATEGORY_LABELS[d.category]}</span>
                  {!d.propertyId && <span className="text-xs px-2 py-0.5 rounded-full bg-amber-900/40 text-amber-400">Unfiled</span>}
                </div>
                <p className="text-xs text-gray-500">
                  {d.property ? (d.property.nickname || d.property.address) + ' · ' : ''}
                  {fmtDate(d.createdAt, 'MMM d, yyyy')} · {d.pageCount} page{d.pageCount !== 1 ? 's' : ''}
                </p>
              </div>
              <div className="flex gap-3 flex-shrink-0">
                <button onClick={() => view(d)} className="text-xs text-amber-400 hover:text-amber-300">View</button>
                <button onClick={() => remove(d)} className="text-xs text-red-500 hover:text-red-400">Delete</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Corner adjustment overlay ───────────────────────────────────────────────

function CornerAdjust({ img, corners, onChange, onConfirm, onCancel }: {
  img: HTMLImageElement;
  corners: Corners;
  onChange: (c: Corners) => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState<keyof Corners | null>(null);

  // Fits the screen on a phone (a fixed 480px pushed the page sideways).
  const displayW = Math.min(480, (typeof window !== "undefined" ? window.innerWidth : 480) - 48);
  const displayH = (img.naturalHeight / img.naturalWidth) * displayW;

  function toDisplay(pt: { x: number; y: number }) {
    return { x: (pt.x / img.naturalWidth) * displayW, y: (pt.y / img.naturalHeight) * displayH };
  }

  function handlePointerMove(e: React.PointerEvent) {
    if (!dragging || !containerRef.current) return;
    const rect = containerRef.current.getBoundingClientRect();
    const x = Math.min(Math.max(e.clientX - rect.left, 0), displayW);
    const y = Math.min(Math.max(e.clientY - rect.top, 0), displayH);
    const natural = { x: (x / displayW) * img.naturalWidth, y: (y / displayH) * img.naturalHeight };
    onChange({ ...corners, [dragging]: natural });
  }

  const points: { key: keyof Corners; label: string }[] = [
    { key: 'topLeftCorner', label: 'TL' },
    { key: 'topRightCorner', label: 'TR' },
    { key: 'bottomLeftCorner', label: 'BL' },
    { key: 'bottomRightCorner', label: 'BR' },
  ];

  const dTL = toDisplay(corners.topLeftCorner);
  const dTR = toDisplay(corners.topRightCorner);
  const dBL = toDisplay(corners.bottomLeftCorner);
  const dBR = toDisplay(corners.bottomRightCorner);

  return (
    <div>
      <p className="text-sm text-gray-400 mb-3">Drag the corners to match the page edges, then confirm.</p>
      <div
        ref={containerRef}
        className="relative mx-auto touch-none select-none"
        style={{ width: displayW, height: displayH }}
        onPointerMove={handlePointerMove}
        onPointerUp={() => setDragging(null)}
        onPointerLeave={() => setDragging(null)}
      >
        <img src={img.src} alt="Captured page" width={displayW} height={displayH} className="absolute inset-0 rounded-lg" draggable={false} />
        <svg className="absolute inset-0 pointer-events-none" width={displayW} height={displayH}>
          <polygon
            points={`${dTL.x},${dTL.y} ${dTR.x},${dTR.y} ${dBR.x},${dBR.y} ${dBL.x},${dBL.y}`}
            fill="rgba(245,166,35,0.15)" stroke="#F5A623" strokeWidth={2}
          />
        </svg>
        {points.map(({ key, label }) => {
          const d = toDisplay(corners[key]);
          return (
            <div
              key={key}
              onPointerDown={() => setDragging(key)}
              className="absolute w-6 h-6 -ml-3 -mt-3 rounded-full bg-amber-400 border-2 border-white shadow cursor-grab active:cursor-grabbing flex items-center justify-center text-[9px] font-bold text-black"
              style={{ left: d.x, top: d.y }}
            >{label}</div>
          );
        })}
      </div>
      <div className="flex justify-center gap-2 mt-4">
        <button onClick={onCancel} className="btn-ghost px-4 py-2 text-sm">Retake</button>
        <button onClick={onConfirm} className="btn-primary px-4 py-2 text-sm">Use this page</button>
      </div>
    </div>
  );
}

// ─── Review / confirm form ────────────────────────────────────────────────────

function ReviewForm({ pages, title, setTitle, category, setCategory, propertyId, setPropertyId, properties, match, saving, onSave, onBack }: {
  pages: ScannedPage[];
  title: string; setTitle: (v: string) => void;
  category: DocumentCategory; setCategory: (v: DocumentCategory) => void;
  propertyId: string; setPropertyId: (v: string) => void;
  properties: { id: string; address: string; nickname?: string }[];
  match: DocumentMatch | null;
  saving: boolean;
  onSave: () => void;
  onBack: () => void;
}) {
  return (
    <div>
      <div className="flex gap-3 mb-5 overflow-x-auto">
        {pages.map((p, i) => (
          <img key={p.id} src={p.dataUrl} alt={`Page ${i + 1}`} className="w-20 h-24 object-cover rounded-lg border border-white/10 flex-shrink-0" />
        ))}
      </div>

      {match && match.confidence !== 'none' && (
        <p className="text-xs text-gray-500 mb-3">
          Suggested match: <span className="text-amber-400">{match.propertyName}</span> ({match.confidence} confidence)
        </p>
      )}

      <label className="field-label">Title</label>
      <input value={title} onChange={e => setTitle(e.target.value)} className="field-input mb-3 w-full" />

      <label className="field-label">Category</label>
      <select value={category} onChange={e => setCategory(e.target.value as DocumentCategory)} className="field-input mb-3 w-full">
        {Object.entries(DOCUMENT_CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>

      <label className="field-label">Property</label>
      <select value={propertyId} onChange={e => setPropertyId(e.target.value)} className="field-input mb-4 w-full">
        <option value="">— None (generic Documents) —</option>
        {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
      </select>

      <div className="flex gap-2">
        <button onClick={onBack} className="btn-ghost px-4 py-2 text-sm">Back</button>
        <button disabled={!title || saving} onClick={onSave} className="btn-primary px-4 py-2 text-sm disabled:opacity-50">
          {saving ? 'Saving…' : 'Save document'}
        </button>
      </div>
    </div>
  );
}

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = url;
  });
}

// ─── Phone library: the scanned documents as a list ──────────────────────────

function DocumentLibraryPhone() {
  const [documents, setDocuments] = useState<Document[] | null>(null);
  const [properties, setProperties] = useState<Property[]>([]);
  const [propertyFilter, setPropertyFilter] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);

  useEffect(() => { getProperties().then(setProperties).catch(() => {}); }, []);
  useEffect(() => {
    getDocuments({ propertyId: propertyFilter || undefined, category: (categoryFilter || undefined) as DocumentCategory | undefined })
      .then(setDocuments).catch(() => setDocuments([]));
  }, [propertyFilter, categoryFilter]);

  async function view(doc: Document) { await openFetched(() => getDocumentUrl(doc.id)); }
  async function remove(doc: Document) {
    if (!confirm(`Delete "${doc.title}"?`)) return;
    await deleteDocument(doc.id);
    setDocuments(prev => (prev ?? []).filter(d => d.id !== doc.id));
  }
  const filtered = !!(propertyFilter || categoryFilter);
  const propLabel = (id: string) => { const p = properties.find(x => x.id === id); return p ? (p.nickname || p.address) : ''; };

  return (
    <>
      <Section>
        <Row title="Filter" onClick={() => setFiltersOpen(true)}
          value={filtered ? [propertyFilter === 'none' ? 'Unfiled' : propLabel(propertyFilter), categoryFilter ? DOCUMENT_CATEGORY_LABELS[categoryFilter as DocumentCategory] : ''].filter(Boolean).join(' · ') : 'All'} />
      </Section>
      {documents == null ? <div className="ios-skeleton" style={{ height: 160 }} /> : documents.length === 0 ? (
        <div className="ios-empty"><h3>No documents</h3>{filtered ? 'Nothing matches these filters.' : 'Scanned mail shows up here.'}</div>
      ) : (
        <Section footer="Swipe left on a document to delete it.">
          {documents.map(d => (
            <Row key={d.id} onClick={() => void view(d)}
              title={d.title}
              subtitle={[DOCUMENT_CATEGORY_LABELS[d.category], d.property ? (d.property.nickname || d.property.address) : 'Unfiled', fmtDate(d.createdAt, 'MMM d')].join(' · ')}
              swipe={[{ label: 'Delete', color: 'var(--ios-red)', onClick: () => void remove(d) }]}
            />
          ))}
        </Section>
      )}
      <Sheet open={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filter" left={{ label: 'Reset', onClick: () => { setPropertyFilter(''); setCategoryFilter(''); } }}
        right={{ label: 'Done', onClick: () => setFiltersOpen(false) }}>
        <Section header="Property">
          {[{ id: '', label: 'All properties' }, { id: 'none', label: 'Unfiled' }, ...properties.map(p => ({ id: p.id, label: p.nickname || p.address }))].map(o => (
            <Row key={o.id || 'all'} title={o.label} chevron={false} onClick={() => setPropertyFilter(o.id)}
              value={propertyFilter === o.id ? <span className="ios-tint">✓</span> : undefined} />
          ))}
        </Section>
        <Section header="Category">
          {[['', 'All categories'] as [string, string], ...Object.entries(DOCUMENT_CATEGORY_LABELS)].map(([k, v]) => (
            <Row key={k || 'all'} title={v} chevron={false} onClick={() => setCategoryFilter(k)}
              value={categoryFilter === k ? <span className="ios-tint">✓</span> : undefined} />
          ))}
        </Section>
      </Sheet>
    </>
  );
}
