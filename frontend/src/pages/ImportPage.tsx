import { Link, useSearchParams } from 'react-router-dom';
import { usePhone } from '../ios';
import AddSwitch from '../components/AddSwitch';
import { useCallback, useMemo, useState, useRef, useEffect } from 'react';
import { openOAuth } from '../lib/native';
import { loadGooglePicker, downloadDriveFiles, dropTexts, driveIdsIn, filesFromDriveIds, DriveNotConnected } from '../lib/drivePicker';
import { DrivePreview } from '../components/DriveButton';
import { format } from 'date-fns';
import { fmtDate } from '../lib/date';
import { fmtMoney } from '../lib/money';
import { PageHeader } from '../components/ui';
import BulkTaxUpload from '../components/taxes/BulkTaxUpload';
import PaymentDetailsImport from '../components/loans/PaymentDetailsImport';
import ManagerStatementsPage from './ManagerStatementsPage';
import api, { actOnTodo, getHousehold, getDriveStatus, getDriveConnectUrl, getDriveAccessToken, startDriveImport, getDriveImportJob, getProperties, getGmailStatus, getGmailConnectUrl, getInboxActivity, syncInbox, markInboxReviewed, getDuplicateStatements, mergeDuplicateStatements, getGmailCoverage, type GmailCoverage, type DuplicateStatementPair, type GmailMailbox, type InboxActivity } from '../api/client';
import { takeHandoff, type HandoffFor } from '../lib/fileHandoff';
import type { Property, UtilityCategory } from '../types';
import { CATEGORY_LABELS } from '../types';

// ── Types ─────────────────────────────────────────────────────────────────────

interface ExtractedBill {
  providerName:       string | null;
  serviceAddress:     string | null;
  accountNumber:      string | null;
  statementDate:      string | null;
  dueDate:            string | null;
  billingPeriodStart: string | null;
  billingPeriodEnd:   string | null;
  amountDue:          number | null;
  previousBalance:    number | null;
  paymentsReceived:   number | null;
  currentCharges:     number | null;
  lateFee:            number | null;
  usageValue:         number | null;
  usageUnit:          string | null;
  ratePlan:           string | null;
  isPaid:             boolean;
  utilityType:        string;
  chargeBreakdown:    Record<string, number> | null;
  alerts:             string[];
}

interface MatchResult {
  confidence:       'high' | 'medium' | 'low' | 'none';
  method:           string;
  utilityAccountId: string | null;
  propertyId:       string | null;
  propertyName:     string | null;
  providerName:     string | null;
  candidates?:      { utilityAccountId: string; label: string }[];
  // The account already has a statement for this period that the owner
  // entered by hand, with a different amount.
  conflict?:        { utilityAccountId: string; statementId: string; statementDate: string; ownerAmount: number; statementAmount: number } | null;
}

interface NewPropertyPayload {
  address:  string;
  city:     string;
  state:    string;
  zip:      string;
  nickname: string;
  type:     string;
}

interface NewAccountPayload {
  providerName:  string;
  providerSlug:  string;
  category:      string;
  accountNumber: string;
}

interface ParsedBill {
  filename:     string;
  extracted:    ExtractedBill;
  match:        MatchResult;
  error?:       string;
  // Which extractor actually ran. AI extraction falls back to reading the text
  // layer for PDFs the API cannot open, and that path produces no charge
  // breakdown, infers the billing period from the issue month, and reads
  // totals far less reliably — so the downgrade has to be visible.
  extractedBy?: 'ai' | 'text';
  extractionNote?: string;
  fileData:     string;       // base64, retained for S3 upload on confirm
  newProperty?: NewPropertyPayload;
  newAccount?:  NewAccountPayload;
  // When adding to an existing property (no new property creation needed)
  addToPropertyId?: string | null;
  // The owner picked the account themselves: the server files it there even
  // when the bill's account number differs (a renewed policy, a new number).
  ownerChose?: boolean;
  // A card from an email or portal review list: the list and the staged file
  // it came from, so importing it takes it off that list.
  reviewJobId?: string;
  reviewKey?: string;
  // When the bill disagrees with a statement the owner entered by hand:
  // keep the owner's figures (the default) or take the statement's.
  keepMine?: boolean;
  // A one-time invoice: the property it is an expense of ('' = personal) and its category.
  expensePropertyId?: string;
  expenseCategory?: string;
  // The owner's own or a household member's (memberId): a new account is a personal bill, a new
  // card and a personal invoice's expense are that person's.
  personal?: { memberId: string | null };
}

interface SlimAccount {
  id: string; providerName: string; category: string;
  // Two accounts for one provider on one property are otherwise identical in
  // the picker; these are what tells them apart.
  serviceLabel?: string | null;
  accountNumber?: string | null;
  isPersonal?: boolean;
  memberId?: string | null;
}
interface PropertyWithAccounts extends Omit<Property, 'utilityAccounts'> {
  utilityAccounts: SlimAccount[];
}

// ── Helpers ───────────────────────────────────────────────────────────────────

const CONFIDENCE_COLORS: Record<string, string> = {
  high:   '#34d399',
  medium: '#fbbf24',
  low:    '#f87171',
  none:   '#6b7280',
};

const CONFIDENCE_LABELS: Record<string, string> = {
  high:   'Auto-matched',
  medium: 'Likely match  -  verify',
  low:    'Possible match  -  verify',
  none:   'No match found',
};

// A pending selection is not a database id, so it is prefixed to keep the two
// apart in the same <select>.
const PENDING_PREFIX = 'pending:';

const UTILITY_TYPE_TO_CATEGORY: Record<string, string> = {
  electric: 'ELECTRIC',
  gas:      'GAS',
  water:    'WATER',
  sewer:    'SEWER',
  trash:    'TRASH',
  solar:    'SOLAR',
  internet: 'INTERNET',
  phone:    'PHONE',
  other:    'OTHER',
};

function fmt$(n: number | null | undefined) {
  return n != null ? `$${Number(n).toFixed(2)}` : ' - ';
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = e => resolve((e.target!.result as string).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function toSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Normalize an address line for loose matching (street number + name only) */
function normAddr(s: string) {
  return s.toLowerCase().split(',')[0].replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

/** Return the first property whose address fuzzy-matches `addr`, or null */
function findExistingProperty(addr: string, properties: PropertyWithAccounts[]): PropertyWithAccounts | null {
  if (!addr.trim()) return null;
  const input = normAddr(addr);
  return properties.find(p => {
    const stored = normAddr(p.address);
    return input && stored && (input.includes(stored) || stored.includes(input));
  }) || null;
}

/** Best-effort parse of "123 Main St, San Diego, CA 92101" or similar formats */
function parseServiceAddress(addr: string | null): Partial<NewPropertyPayload> {
  if (!addr) return {};
  const parts = addr.split(',').map(s => s.trim());
  if (parts.length >= 3) {
    const street = parts[0];
    const city   = parts[1];
    const tokens = parts[2].split(/\s+/).filter(Boolean);
    const state  = tokens[0] || '';
    const zip    = tokens[1] || '';
    return { address: street, city, state, zip };
  }
  if (parts.length === 2) {
    const street = parts[0];
    const tokens = parts[1].split(/\s+/).filter(Boolean);
    // last token is zip if numeric
    if (/^\d{5}/.test(tokens[tokens.length - 1] || '')) {
      const zip   = tokens[tokens.length - 1];
      const state = tokens[tokens.length - 2] || '';
      const city  = tokens.slice(0, -2).join(' ');
      return { address: street, city, state, zip };
    }
    return { address: street, city: parts[1] };
  }
  return { address: addr };
}

// ── Dropzone ──────────────────────────────────────────────────────────────────

function Dropzone({ onFiles }: { onFiles: (files: File[]) => void }) {
  const phone = usePhone();
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  // PDFs, and photographed or scanned bills. An image is read by Claude
  // whatever extraction method is chosen — it has no text layer to parse.
  const isImportable = (f: File) =>
    f.type === 'application/pdf' || /\.pdf$/i.test(f.name)
    || /^image\/(png|jpe?g|webp)$/i.test(f.type) || /\.(png|jpe?g|webp)$/i.test(f.name)
    // A loan sheet: sorted to the loan importer.
    || /\.csv$/i.test(f.name) || f.type === 'text/csv';

  // A file dragged out of another tab (Google Drive's) arrives as a link, not a file: fetched through the connected Drive.
  const [fetching, setFetching] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    setNote(null);
    const dropped = Array.from(e.dataTransfer.files);
    const pdfs = dropped.filter(f => isImportable(f));
    if (pdfs.length) { onFiles(pdfs); return; }
    if (dropped.length) { setNote(`Sollux reads PDFs, photos (PNG, JPG, WebP) and CSV loan sheets — ${dropped.length === 1 ? `"${dropped[0].name}" is not one` : 'none of those are'}.`); return; }

    const texts = dropTexts(e.dataTransfer);   // read now: the browser empties it after the event
    const ids = driveIdsIn(texts);
    if (!ids.length) {
      setNote(texts.length
        ? 'That came over as a link, not a file. Sollux can open links to Google Drive files; for anything else, download it first and drop the downloaded file.'
        : 'Nothing came with that drop. Download the file first, then drop it here.');
      return;
    }
    setFetching(ids.length === 1 ? 'Getting the file from Google Drive…' : `Getting ${ids.length} files from Google Drive…`);
    filesFromDriveIds(ids)
      .then(files => {
        const ok = files.filter(f => isImportable(f));
        const left = files.length - ok.length;
        if (left) setNote(`${left} file${left === 1 ? '' : 's'} from Drive left out — Sollux reads PDFs, photos and CSV loan sheets.`);
        else if (!files.length) setNote('No PDFs in that Drive folder.');
        if (ok.length) onFiles(ok);
      })
      .catch(err => setNote(err instanceof DriveNotConnected
        ? 'To drop files straight from Google Drive, connect Drive first (Import from Google Drive, just above). Or download the file and drop the downloaded copy.'
        : err?.message || 'Could not get the file from Google Drive.'))
      .finally(() => setFetching(null));
  }, [onFiles]);

  return (
    <div
      onDragOver={e => { e.preventDefault(); setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
      onClick={() => { if (!fetching) inputRef.current?.click(); }}
      className="rounded-xl border-2 border-dashed cursor-pointer transition-colors flex flex-col items-center justify-center gap-3 py-16"
      style={{
        borderColor: dragging ? '#F5A623' : 'rgba(255,255,255,0.12)',
        background:  dragging ? 'rgba(245,166,35,0.05)' : 'rgba(255,255,255,0.03)',
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".pdf,application/pdf,.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp,.csv,text/csv"
        multiple
        className="hidden"
        onChange={e => {
          const pdfs = Array.from(e.target.files || []).filter(f => isImportable(f));
          if (pdfs.length) onFiles(pdfs);
          e.target.value = '';
        }}
      />
      <div className="w-14 h-14 rounded-2xl flex items-center justify-center" style={{ background: 'rgba(245,166,35,0.12)' }}>
        <svg width="28" height="28" fill="none" viewBox="0 0 24 24">
          <path d="M12 16V8m0 0-3 3m3-3 3 3" stroke="#F5A623" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
          <path d="M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" stroke="#F5A623" strokeWidth="1.8" strokeLinecap="round"/>
        </svg>
      </div>
      <div className="text-center px-6">
        <p className="text-sm font-medium text-gray-200">{phone ? 'Tap to choose files' : 'Drop any file here'}</p>
        {phone && <p className="text-xs text-gray-400 mt-1">From Files, your photos or the camera</p>}
        <p className="text-xs text-gray-500 mt-1">Bills, card statements, policies, property tax bills, manager statements, loan sheets — Sollux sorts each to the right place · PDF, photo or CSV · up to 50 at once</p>
        {!phone && <p className="text-xs text-gray-600 mt-1">Files can come straight from a Google Drive tab too: drag one onto the Sollux tab, wait for it to open, and drop it here.</p>}
        {fetching && (
          <p className="text-xs text-amber-400 mt-2 flex items-center justify-center gap-2">
            <span className="inline-block w-3 h-3 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />{fetching}
          </p>
        )}
        {note && !fetching && <p className="text-xs text-amber-300 mt-2" onClick={e => e.stopPropagation()}>{note}</p>}
      </div>
    </div>
  );
}

// ── Google Drive import ──────────────────────────────────────────────────────

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = e => resolve((e.target!.result as string).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

interface DriveJobStatus {
  id: string;
  status: string;
  totalFiles: number;
  processedFiles: number;
  autoImported: number;
  needsReview: { filename: string; s3Key: string; extracted: ExtractedBill; match: MatchResult; pdfUrl: string }[];
}

function DriveImportPanel({ onResolved, onStreamStart, onBillStreamed, onProgress, extractionMethod }: {
  onResolved:       (bills: ParsedBill[], properties: PropertyWithAccounts[], autoImported: number) => void;
  onStreamStart?:   (properties: PropertyWithAccounts[], autoImported: number) => void;
  onBillStreamed?:  (bill: ParsedBill) => void;
  onProgress?:      (done: number, total: number) => void;
  extractionMethod: 'ai' | 'regex';
}) {
  const [status, setStatus] = useState<{ connected: boolean; accounts: { id: string; email: string }[] } | null>(null);
  const [tokenId, setTokenId] = useState('');
  const [opening, setOpening] = useState(false);
  const [job, setJob] = useState<DriveJobStatus | null>(null);
  const [folderName, setFolderName] = useState('');
  const [resolving, setResolving] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ files: File[]; ids: string[] } | null>(null);
  const [previewing, setPreviewing] = useState(false);

  useEffect(() => {
    getDriveStatus().then(s => {
      setStatus(s);
      if (s.accounts[0]) setTokenId(s.accounts[0].id);
    }).catch(() => {});

    // Rehydrate last job from localStorage so Review button survives page reloads
    const savedJobId = localStorage.getItem('sollux_last_drive_job');
    if (savedJobId) {
      getDriveImportJob(savedJobId).then(data => {
        const j = data as DriveJobStatus;
        if (j && j.needsReview?.length > 0) setJob(j);
      }).catch(() => {});
    }
  }, []);

  const [streaming, setStreaming] = useState(false);
  const [streamTotal, setStreamTotal] = useState(0);
  const [streamDone, setStreamDone]   = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const cancelStream = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
  };

  const openPicker = async () => {
    const apiKey = import.meta.env.VITE_GOOGLE_PICKER_API_KEY;
    if (!apiKey) {
      alert('Google Picker API key is not configured (VITE_GOOGLE_PICKER_API_KEY).');
      return;
    }
    setOpening(true);
    try {
      await loadGooglePicker();
      const { accessToken } = await getDriveAccessToken(tokenId);
      const google = (window as any).google;

      const foldersView = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
        .setSelectFolderEnabled(true)
        .setIncludeFolders(true);
      const pdfView = new google.picker.DocsView(google.picker.ViewId.DOCS)
        .setMimeTypes('application/pdf')
        .setIncludeFolders(true)
        .setSelectFolderEnabled(true)
        .setMode(google.picker.DocsViewMode.GRID);

      const picker = new google.picker.PickerBuilder()
        .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
        .addView(foldersView)
        .addView(pdfView)
        .setOAuthToken(accessToken)
        .setDeveloperKey(apiKey)
        .setCallback(async (data: any) => {
          if (data.action === google.picker.Action.PICKED) {
            const docs: any[] = data.docs || [];
            if (!docs.length) return;
            const folders = docs.filter(d => d.mimeType === 'application/vnd.google-apps.folder');
            const files   = docs.filter(d => d.mimeType !== 'application/vnd.google-apps.folder');
            const displayName =
              folders.length > 0 ? folders[0].name :
              files.length === 1 ? files[0].name :
              `${files.length} files`;
            setFolderName(displayName);
            // Files on their own are shown first, the whole PDF or image, and imported
            // only on Import; a folder can hold dozens, so it goes straight in.
            if (!folders.length && files.length) {
              setPreviewing(true);
              try {
                const got = await downloadDriveFiles(files.map((f: any) => ({ id: f.id, name: f.name, mimeType: f.mimeType })), accessToken);
                setPreview({ files: got, ids: files.map((f: any) => f.id) });
              } catch (e) {
                setDriveError(e instanceof Error ? e.message : 'Could not open those files.');
              } finally { setPreviewing(false); }
              return;
            }
            await startStream(tokenId, folders[0]?.id, files.map((f: any) => f.id));
          }
        })
        .build();

      picker.setVisible(true);
    } finally {
      setOpening(false);
    }
  };

  const startStream = async (tId: string, folderId?: string, fileIds?: string[]) => {
    setStreaming(true);
    setStreamTotal(0);
    setStreamDone(0);
    setDriveError(null);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      // @ts-ignore
      const token = await window.Clerk?.session?.getToken();
      const base  = import.meta.env.VITE_API_URL || '/api';

      const response = await fetch(`${base}/drive/stream`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ tokenId: tId, folderId, fileIds, method: extractionMethod }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) throw await badResponseError(response);

      const reader  = response.body.getReader();
      const decoder = new TextDecoder();
      let buf     = '';
      let done    = false;
      let started = false;
      let counted = 0;
      let total   = 0;  // local var so it's always current inside the loop

      while (!done) {
        const { value, done: streamDone } = await reader.read();
        done = streamDone;
        buf += decoder.decode(value ?? new Uint8Array(), { stream: !streamDone });

        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';

        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith('data: ')) continue;
          const event = JSON.parse(line.slice(6));

          if (event.type === 'total') {
            total = event.count;
            setStreamTotal(total);
            onProgress?.(0, total);
          } else if (event.type === 'bill') {
            counted++;
            setStreamDone(counted);
            onProgress?.(counted, total);
            if (!started) {
              onStreamStart?.({} as any, 0);
              started = true;
            }
            // Forwarded whole rather than field by field. Rebuilding the bill
            // by hand silently dropped extractedBy and extractionNote, so a
            // Drive import that fell back to text extraction looked identical
            // to one Claude had read — which is precisely the case the warning
            // exists for, and precisely where it was invisible.
            onBillStreamed?.({
              filename:       event.filename,
              extracted:      event.extracted,
              match:          event.match,
              fileData:       event.fileData,
              error:          event.error,
              extractedBy:    event.extractedBy,
              extractionNote: event.extractionNote,
            });
          } else if (event.type === 'auto_imported') {
            counted++;
            setStreamDone(counted);
            onProgress?.(counted, total);
          } else if (event.type === 'done') {
            onProgress?.(total, total);  // mark complete
            if (!started) {
              onResolved([], event.properties || [], event.autoImported ?? 0);
            } else {
              onStreamStart?.(event.properties || [], event.autoImported ?? 0);
            }
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setDriveError(`Import failed: ${(err as Error).message}`);
      }
    } finally {
      abortRef.current = null;
      setStreaming(false);
    }
  };

  if (!status) return null;

  if (!status.connected) {
    return (
      <div className="rounded-xl p-5 mb-5 flex items-center justify-between" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
        <div>
          <p className="text-sm font-medium text-gray-200">Import from Google Drive</p>
          <p className="text-xs text-gray-500 mt-0.5">Connect a Drive account to bulk-import a whole folder of statements at once.</p>
        </div>
        <button className="btn text-xs" onClick={() => getDriveConnectUrl().then(r => openOAuth(r.url, () => window.location.reload()))}>
          + Connect Drive
        </button>
      </div>
    );
  }

  if (streaming) {
    const pct = streamTotal > 0 ? Math.round((streamDone / streamTotal) * 100) : 0;
    return (
      <div className="rounded-xl p-5 mb-5" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
        <div className="flex items-center justify-between gap-3 mb-3">
          <div className="flex items-center gap-3">
            <div className="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin flex-shrink-0" />
            <p className="text-sm font-medium text-gray-200">
              {streamTotal > 0
                ? `Processing ${folderName}  -  ${streamDone} / ${streamTotal} files`
                : 'Connecting to Drive...'}
            </p>
          </div>
          <button
            onClick={cancelStream}
            className="text-xs px-3 py-1 rounded-lg transition-colors text-gray-400 hover:text-red-400"
            style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.1)' }}
          >
            Cancel
          </button>
        </div>
        {streamTotal > 0 && (
          <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
            <div className="h-full bg-amber-500 transition-all" style={{ width: `${pct}%` }} />
          </div>
        )}
        {driveError && <p className="text-xs text-red-400 mt-2">{driveError}</p>}
      </div>
    );
  }

  return (
    <>
    {preview && (
      <DrivePreview files={preview.files}
        onImport={() => { const ids = preview.ids; setPreview(null); void startStream(tokenId, undefined, ids); }}
        onAnother={() => { setPreview(null); void openPicker(); }}
        onCancel={() => setPreview(null)} />
    )}
    <div className="rounded-xl p-5 mb-5 flex items-center justify-between" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      <div>
        <p className="text-sm font-medium text-gray-200">Import from Google Drive</p>
        <p className="text-xs text-gray-500 mt-0.5">Pick files to see each one before it is imported, or a folder from My Drive or Shared with me to pull in every PDF inside (including subfolders).{previewing ? ' Opening the files…' : ''}</p>
      </div>
      <button onClick={openPicker} disabled={opening} className="btn btn-primary text-xs disabled:opacity-40">
        {opening ? 'Opening...' : 'Choose folder'}
      </button>
    </div>
    </>
  );
}

// ── Inbox agent ────────────────────────────────────────────────────────────────
// Bills that arrive by email are read every night from each connected
// mailbox; confident matches are filed, the rest wait here for review in the
// same flow a Drive import uses.

const OUTCOME_STYLE: Record<string, { label: string; cls: string }> = {
  filed:  { label: 'Filed',        cls: 'text-emerald-400' },
  review: { label: 'Needs review', cls: 'text-amber-400' },
  notice: { label: 'Notice added', cls: 'text-blue-400' },
  policy: { label: 'Policy updated', cls: 'text-blue-400' },
  error:  { label: 'Error',        cls: 'text-red-400' },
  failed: { label: 'Failed twice', cls: 'text-red-400' },
  skipped: { label: 'Skipped',     cls: 'text-gray-500' },
  online: { label: 'Bill online only', cls: 'text-amber-300' },
  manager: { label: 'Manager statement', cls: 'text-blue-400' },
  wallet: { label: 'Transfer to bank', cls: 'text-blue-400' },
  applied: { label: 'Payment logged', cls: 'text-emerald-400' },
};

const OUTCOME_WHY: Record<string, string> = {
  online: 'Bill only on the provider\'s site', error: 'Failed', failed: 'Failed twice', review: 'Waiting in review', skipped: 'Skipped',
};
const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  not_extracted: { label: 'Emails arrive, bills not extracted', cls: 'text-red-300' },
  partial:       { label: 'Some bills not extracted', cls: 'text-amber-300' },
  no_email:      { label: 'No bill emails seen', cls: 'text-gray-400' },
  ok:            { label: 'Coming in from email', cls: 'text-emerald-400' },
};

/**
 * Which bills come in from Gmail and which do not: per provider, the bill
 * emails filed and the ones not extracted (with why), and each account's
 * newest bill and where it came from.
 */
function GmailCoveragePanel() {
  const [data, setData] = useState<GmailCoverage | null>(null);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showOk, setShowOk] = useState(false);
  useEffect(() => { getGmailCoverage().then(setData).catch(() => setData(null)); }, []);
  if (!data || !data.providers.length) return null;
  const count = (st: string) => data.providers.filter(p => p.status === st).length;
  const missing = count('not_extracted') + count('partial');
  const quietNoEmail = data.providers.filter(p => p.status === 'no_email' && p.accounts.some(a => a.overdue)).length;
  const rows = data.providers.filter(p => showOk || p.status !== 'ok');
  return (
    <div className="rounded-xl p-4 mb-5 space-y-2" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      <button className="text-left w-full" onClick={() => setOpen(v => !v)}>
        <p className="text-sm font-medium text-gray-200">{open ? '▾' : '▸'} What Gmail is and isn't bringing in</p>
        <p className="text-xs text-gray-500 mt-0.5">
          Last 45 days: <span className="text-emerald-400">{count('ok')} provider{count('ok') === 1 ? '' : 's'} coming in from email</span>
          {missing ? <> · <span className="text-red-300">{missing} with bill emails not extracted</span></> : null}
          {' · '}{count('no_email')} with no bill emails seen{quietNoEmail ? ` (${quietNoEmail} also have no recent bill)` : ''}
          {data.unmatched.length ? ` · ${data.unmatched.length} sender${data.unmatched.length === 1 ? '' : 's'} with no account` : ''}
        </p>
      </button>
      {open && (
        <div className="space-y-1.5">
          <label className="text-xs text-gray-500 flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showOk} onChange={e => setShowOk(e.target.checked)} /> Include providers that are coming in fine
          </label>
          {rows.map(p => {
            const st = STATUS_STYLE[p.status];
            const isOpen = expanded === p.provider;
            return (
              <div key={p.provider} className="rounded-lg px-3 py-2" style={{ background: 'rgba(0,0,0,0.18)' }}>
                <button className="w-full flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-left" onClick={() => setExpanded(isOpen ? null : p.provider)}>
                  <span className="text-gray-200 font-medium">{p.provider}</span>
                  <span className={st.cls}>{st.label}</span>
                  <span className="text-gray-500 ml-auto">{p.filed} filed{p.notExtractedCount ? ` · ${p.notExtractedCount} not extracted` : ''} · {p.accounts.length} account{p.accounts.length === 1 ? '' : 's'}</span>
                </button>
                {isOpen && (
                  <div className="mt-2 space-y-1">
                    {p.notExtracted.map(m => (
                      <div key={m.id} className="text-xs flex gap-3">
                        <span className="text-gray-600 w-14 shrink-0">{m.receivedAt ? format(new Date(m.receivedAt), 'MMM d') : ''}</span>
                        <span className="text-amber-300/90 w-40 shrink-0">{OUTCOME_WHY[m.outcome] ?? m.outcome}</span>
                        <span className="min-w-0">
                          <span className="text-gray-300 block truncate">{m.subject || '(no subject)'}</span>
                          {m.detail && <span className="text-gray-500 block truncate" title={m.detail}>{m.detail}</span>}
                        </span>
                      </div>
                    ))}
                    {p.status === 'no_email' && <p className="text-xs text-gray-500">No email from this provider reached a connected inbox. Its bills come by mail, by the provider's website, or to an inbox you haven't connected.</p>}
                    <div className="pt-1 space-y-0.5">
                      {p.accounts.map(a => (
                        <a key={a.utilityAccountId} href={`/properties/${a.propertyId}/utilities/${a.utilityAccountId}`} className="text-xs flex gap-3 hover:bg-white/5 rounded px-1">
                          <span className="text-gray-400 truncate">{a.property}</span>
                          <span className={`ml-auto shrink-0 ${a.overdue ? 'text-amber-300' : 'text-gray-500'}`}>
                            {a.lastBill ? `last bill ${fmtDate(a.lastBill, 'MMM d')}${a.lastBillSource ? ` (${a.lastBillSource})` : ''}` : 'no bills on file'}{a.overdue ? ' · overdue for a new bill' : ''}
                          </span>
                        </a>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {data.unmatched.length > 0 && <UnmatchedSenders list={data.unmatched} />}
        </div>
      )}
    </div>
  );
}

/**
 * Bill-like mail from senders that match no account, sorted by what it means:
 * statements kept on the provider's site (an account Sollux could fetch), mail
 * waiting in review, mail that could not be read. One quiet row per sender.
 */
const UNMATCHED_GROUPS: { title: string; hint: string; outcomes: string[] }[] = [
  { title: 'Statements on the provider\'s site', hint: 'Add the account in Sollux and it can fetch these.', outcomes: ['online'] },
  { title: 'Waiting in review', hint: 'Read, but not matched to an account yet.', outcomes: ['review'] },
  { title: 'Could not be read', hint: '', outcomes: ['error', 'failed'] },
];
function UnmatchedSenders({ list }: { list: GmailCoverage['unmatched'] }) {
  const [all, setAll] = useState<Record<string, boolean>>({});
  const SHOWN = 6;
  return (
    <div className="pt-3 space-y-4">
      <div>
        <p className="text-xs font-medium text-gray-300">Senders with no account in Sollux</p>
        <p className="text-xs text-gray-500">Bill-like emails from the last 45 days that match none of your accounts.</p>
      </div>
      {UNMATCHED_GROUPS.map(g => {
        const rows = list.filter(u => g.outcomes.includes(u.latest.outcome));
        if (!rows.length) return null;
        const shown = all[g.title] ? rows : rows.slice(0, SHOWN);
        return (
          <div key={g.title}>
            <p className="text-xs text-gray-400">{g.title} <span className="text-gray-600">· {rows.length}</span></p>
            {g.hint && <p className="text-xs text-gray-600 mb-1">{g.hint}</p>}
            <div className="divide-y divide-white/5">
              {shown.map(u => (
                <div key={u.from} className="flex items-baseline gap-3 py-1.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <p className="truncate"><span className="text-gray-200">{u.name}</span>{u.domain && u.name !== u.domain && <span className="text-gray-600"> · {u.domain}</span>}</p>
                    <p className="text-gray-500 truncate">{u.latest.subject || '(no subject)'}</p>
                  </div>
                  <span className="text-gray-600 shrink-0 tabular-nums">{u.count > 1 ? `${u.count} emails` : '1 email'}</span>
                </div>
              ))}
            </div>
            {rows.length > SHOWN && (
              <button onClick={() => setAll(a => ({ ...a, [g.title]: !a[g.title] }))} className="row-action mt-1">
                {all[g.title] ? 'Show fewer' : `Show all ${rows.length}`}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Statements filed twice for one bill — a provider's "your bill is ready"
 * email beside its PDF statement — with a merge into the fuller one.
 */
function DuplicatesPanel() {
  const [pairs, setPairs] = useState<DuplicateStatementPair[] | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => getDuplicateStatements().then(setPairs).catch(() => setPairs([])), []);
  useEffect(() => { load(); }, [load]);
  if (!pairs?.length) return null;
  const merge = async (body: { all?: boolean; pairs?: { keepId: string; dropId: string }[] }) => {
    setBusy(true);
    try { await mergeDuplicateStatements(body); await load(); } finally { setBusy(false); }
  };
  const label = (side: { statementDate: string; hasPeriod: boolean }) => `billed ${fmtDate(side.statementDate, 'MMM d')}${side.hasPeriod ? '' : ' (no billing period)'}`;
  return (
    <div className="rounded-xl p-4 mb-5 space-y-2" style={{ background: 'rgba(245,166,35,0.06)', border: '1px solid rgba(245,166,35,0.25)' }}>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <button className="text-xs text-amber-300 text-left" onClick={() => setOpen(v => !v)}>
          {open ? '▾' : '▸'} {pairs.length} bill{pairs.length === 1 ? '' : 's'} filed twice: a "bill ready" email saved next to the statement it announced
        </button>
        <button className="btn btn-primary text-xs disabled:opacity-50" disabled={busy} onClick={() => merge({ all: true })}>{busy ? 'Merging…' : `Merge all ${pairs.length}`}</button>
      </div>
      {open && (
        <div className="max-h-64 overflow-y-auto space-y-1">
          {pairs.map(p => (
            <div key={p.dropId} className="text-xs flex items-center gap-3">
              <Link to={`/properties/${p.propertyId}/utilities/${p.utilityAccountId}`} className="text-gray-300 hover:text-white truncate">{p.provider} · {p.property}</Link>
              <span className="text-gray-500 truncate">{p.amount != null ? fmtMoney(p.amount) : ''}{p.dueDate ? ` due ${fmtDate(p.dueDate, 'MMM d')}` : ''}: keeps {label(p.keep)}, removes {label(p.drop)}</span>
              <button className="ml-auto text-amber-300 hover:text-amber-200 shrink-0 disabled:opacity-50" disabled={busy} onClick={() => merge({ pairs: [{ keepId: p.keepId, dropId: p.dropId }] })}>Merge</button>
            </div>
          ))}
          <p className="text-xs text-gray-500 pt-1">Merging keeps the fuller statement (billing period, charges, PDF), moves any payments onto it, and deletes the other.</p>
        </div>
      )}
    </div>
  );
}

function InboxPanel({ onStreamStart, onBillStreamed }: {
  onStreamStart: (properties: PropertyWithAccounts[], autoImported: number) => void;
  onBillStreamed: (bill: ParsedBill) => void;
}) {
  const [boxes, setBoxes] = useState<GmailMailbox[] | null>(null);
  const [activity, setActivity] = useState<InboxActivity | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const [showQuiet, setShowQuiet] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [st, act] = await Promise.all([getGmailStatus(), getInboxActivity({ skipped: showSkipped }).catch(() => null)]);
    setBoxes(st.accounts); setActivity(act);
    return st.accounts;
  }, [showSkipped]);
  useEffect(() => { load().catch(() => setBoxes([])); }, [load]);

  async function backfill() {
    if (!confirm('Read the last 30 days of both inboxes for bills that were missed?\n\nEmails already handled are not read again. Each new bill or PDF is one paid read, at most 25 per run; if there are more, the rest are read on the next Sync or the nightly run.')) return;
    await syncNow(30);
  }

  async function syncNow(backfillDays?: number) {
    setSyncing(true); setErr(null);
    const before = new Map((boxes ?? []).map(b => [b.id, b.lastScanAt]));
    try {
      await syncInbox(undefined, backfillDays);
      // The run happens on the worker; watch for every mailbox to report back.
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 5000));
        const now = await load();
        if (now.every(b => b.lastScanAt !== before.get(b.id) || b.lastScanError)) break;
      }
    } catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not start the inbox sync.'); }
    finally { setSyncing(false); }
  }

  async function review(jobId: string) {
    setErr(null);
    try {
      // @ts-ignore
      const token = await window.Clerk?.session?.getToken();
      const base = import.meta.env.VITE_API_URL || '/api';
      const res = await fetch(`${base}/drive/jobs/${jobId}/review-data`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
      if (!res.ok || !res.body) throw await badResponseError(res);
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '', started = false;
      for (;;) {
        const { value, done } = await reader.read();
        buf += decoder.decode(value ?? new Uint8Array(), { stream: !done });
        const parts = buf.split('\n\n'); buf = parts.pop() ?? '';
        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith('data: ')) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.type === 'bill') {
            if (!started) { onStreamStart([], activity?.lastJob?.autoImported ?? 0); started = true; }
            onBillStreamed({ filename: ev.filename, extracted: ev.extracted, match: ev.match, fileData: ev.fileData, reviewKey: ev.s3Key, reviewJobId: jobId });
          } else if (ev.type === 'done') onStreamStart(ev.properties ?? [], ev.autoImported ?? 0);
        }
        if (done) break;
      }
    } catch (e) { setErr(`Could not open the review: ${(e as Error).message}`); }
  }

  if (!boxes) return null;
  const waiting = activity?.lastJob && activity.lastJob.needsReview > 0 ? activity.lastJob : null;
  const reviewBar = waiting && (
    <div className="flex items-center gap-3 rounded-lg px-3 py-2" style={{ background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.25)' }}>
      <p className="text-xs text-amber-300 flex-1">{waiting.needsReview} bill{waiting.needsReview === 1 ? '' : 's'} from {waiting.source === 'portal' ? (waiting.label?.replace(/^Portal · /, '') ?? 'a provider portal') : 'email'} need a quick check{waiting.autoImported ? ` (${waiting.autoImported} already filed)` : ''}.</p>
      <button className="btn btn-primary text-xs" onClick={() => review(waiting.id)}>Review</button>
      <button className="text-xs text-gray-500 hover:text-gray-300" onClick={() => markInboxReviewed(waiting.id).then(load)}>Mark done</button>
    </div>
  );
  if (!boxes.length) {
    return (
      <div className="rounded-xl p-5 mb-5 flex items-center justify-between flex-wrap gap-y-2" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
        <div>
          <p className="text-sm font-medium text-gray-200">Bills by email</p>
          <p className="text-xs text-gray-500 mt-0.5">Connect the Gmail inboxes your bills go to — as many as you use. Sollux reads them every night and files the bills.</p>
        </div>
        <button className="btn text-xs" onClick={() => getGmailConnectUrl().then(r => openOAuth(r.url, () => { load().catch(() => {}); }))}>+ Connect Gmail</button>
        {reviewBar && <div className="w-full mt-3">{reviewBar}</div>}
      </div>
    );
  }

  const c = activity?.last30Days ?? {};
  return (
    <div className="rounded-xl p-5 mb-5 space-y-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <p className="text-sm font-medium text-gray-200">Bills by email</p>
          <p className="text-xs text-gray-500 mt-0.5">
            Read every night from {boxes.length} inbox{boxes.length === 1 ? '' : 'es'}. Last 30 days: {c.filed ?? 0} filed · {c.review ?? 0} to review · {(c.notice ?? 0) + (c.policy ?? 0)} notices/policies{(c.error ?? 0) + (c.failed ?? 0) ? ` · ${(c.error ?? 0) + (c.failed ?? 0)} errors` : ''}{c.online ? ` · ${c.online} bills only on the provider's site` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          <button className="btn text-xs" onClick={() => getGmailConnectUrl().then(r => openOAuth(r.url, () => { load().catch(() => {}); }))}>+ Add inbox</button>
          <button className="btn text-xs disabled:opacity-50" disabled={syncing} onClick={backfill} title="Read the last 30 days for anything missed">Backfill 30 days</button>
          <button className="btn btn-primary text-xs disabled:opacity-50" disabled={syncing} onClick={() => syncNow()}>{syncing ? 'Reading inboxes…' : 'Sync now'}</button>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {boxes.map(b => {
          // A run that stopped at its document limit is progress, not an error
          // (older runs wrote that into lastScanError).
          const error = b.lastScanError && !/^Stopped at \d+ documents/.test(b.lastScanError) ? b.lastScanError : null;
          const left = b.backlog ? ` · ${b.backlog} email${b.backlog === 1 ? '' : 's'} left, continuing` : '';
          const state = b.backfillFrom ? `reading back to ${format(new Date(b.backfillFrom), 'MMM d')}${left}`
            : b.backlog ? `catching up${left}`
            : b.lastScanAt ? `read ${format(new Date(b.lastScanAt), 'MMM d, h:mm a')}` : 'not read yet';
          return (
            <span key={b.id} className="text-xs px-2 py-1 rounded" style={{ background: 'rgba(255,255,255,0.05)' }} title={error ?? ''}>
              <span className="text-gray-300">{b.email}</span>
              <span className="text-gray-500"> · {state}</span>
              {error && <span className="text-amber-400"> · last read failed</span>}
            </span>
          );
        })}
      </div>
      {reviewBar}
      {/* How to tell something was missed: accounts that bill every month
          (or two) with no bill on file for longer than that. */}
      {(activity?.quietAccounts?.length ?? 0) > 0 && (
        <div>
          <button className="text-xs text-amber-400/90 hover:text-amber-300" onClick={() => setShowQuiet(v => !v)}>
            {showQuiet ? '▾' : '▸'} {activity!.quietAccounts!.length} account{activity!.quietAccounts!.length === 1 ? '' : 's'} with no recent bill — possibly missed
          </button>
          {showQuiet && (
            <div className="mt-2 max-h-56 overflow-y-auto space-y-1">
              {activity!.quietAccounts!.map(a => (
                <a key={a.utilityAccountId} href={`/properties/${a.propertyId}/utilities/${a.utilityAccountId}`} className="text-xs flex gap-3 hover:bg-white/5 rounded px-1">
                  <span className="text-gray-300 truncate">{a.provider}</span>
                  <span className="text-gray-500 truncate">{a.property}</span>
                  <span className="text-gray-500 ml-auto shrink-0">{a.lastBill ? `last bill ${fmtDate(a.lastBill, 'MMM d')} · ${a.days} days` : 'no bills on file'}</span>
                </a>
              ))}
              <p className="text-xs text-gray-600 pt-1">Bills that go to an inbox you haven't connected, to the provider's portal only, or by mail show up here too.</p>
            </div>
          )}
        </div>
      )}
      {err && <p className="text-xs text-red-400">{err}</p>}
      {(activity?.messages.length ?? 0) > 0 && (
        <div>
          <div className="flex items-center gap-4">
            <button className="text-xs text-gray-500 hover:text-gray-300" onClick={() => setShowLog(v => !v)}>{showLog ? '▾' : '▸'} What the inbox agent did</button>
            {showLog && (
              <label className="text-xs text-gray-500 flex items-center gap-1.5 cursor-pointer">
                <input type="checkbox" checked={showSkipped} onChange={e => setShowSkipped(e.target.checked)} />
                Include emails it skipped, and why
              </label>
            )}
          </div>
          {showLog && (
            <div className="mt-2 max-h-64 overflow-y-auto space-y-1">
              {activity!.messages.map(m => {
                const st = OUTCOME_STYLE[m.outcome] ?? { label: m.outcome, cls: 'text-gray-400' };
                return (
                  <div key={m.id} className="text-xs flex gap-3">
                    <span className="text-gray-600 w-16 shrink-0">{m.receivedAt ? format(new Date(m.receivedAt), 'MMM d') : ''}</span>
                    <span className={`w-24 shrink-0 ${st.cls}`}>{st.label}</span>
                    <span className="min-w-0">
                      <span className="text-gray-300 truncate block">{m.subject || '(no subject)'}</span>
                      {/* Why it failed, so an error can be acted on. */}
                      {(m.outcome === 'error' || m.outcome === 'failed') && (
                        <span className="text-red-400/80 block truncate" title={m.detail ?? ''}>
                          {m.detail ?? 'No reason saved: read before reasons were recorded. Backfill retries it once and shows why.'}
                        </span>
                      )}
                      {(m.outcome === 'skipped' || m.outcome === 'online' || m.outcome === 'applied' || (m.outcome === 'review' && !m.importJobId)) && m.detail && <span className="text-gray-500 block truncate" title={m.detail}>{m.detail}</span>}
                    </span>
                    <span className="text-gray-600 truncate ml-auto shrink-0 max-w-[40%]">{m.fromAddress}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── New-property mini-form ─────────────────────────────────────────────────────

const PROPERTY_TYPES = ['RENTAL', 'PRIMARY', 'COMMERCIAL', 'VACATION'];
// The app's own category list — this page kept a short one of its own,
// so an insurance or loan account could not be created from an import.
const CATEGORIES     = Object.keys(CATEGORY_LABELS) as UtilityCategory[];

function NewPropertyForm({
  propForm,
  acctForm,
  onChangeProp,
  onChangeAcct,
  onSave,
  onCancel,
}: {
  propForm:     NewPropertyPayload;
  acctForm:     NewAccountPayload;
  onChangeProp: (f: NewPropertyPayload) => void;
  onChangeAcct: (f: NewAccountPayload) => void;
  onSave:       () => void;
  onCancel:     () => void;
}) {
  const inputCls = 'w-full rounded-lg px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-amber-500/50';
  const inputStyle = { background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)' };
  const labelCls  = 'block text-xs text-gray-500 mb-0.5';

  return (
    <div className="space-y-3 pt-2">
      {/* Property section */}
      <div className="rounded-lg p-3 space-y-2.5" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
        <p className="text-xs font-medium text-gray-400">New property</p>
        <div>
          <label className={labelCls}>Street address *</label>
          <input
            className={inputCls}
            style={inputStyle}
            value={propForm.address}
            onChange={e => onChangeProp({ ...propForm, address: e.target.value })}
            placeholder="123 Main St"
          />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
          <div className="col-span-1">
            <label className={labelCls}>City *</label>
            <input
              className={inputCls}
              style={inputStyle}
              value={propForm.city}
              onChange={e => onChangeProp({ ...propForm, city: e.target.value })}
              placeholder="San Diego"
            />
          </div>
          <div>
            <label className={labelCls}>State *</label>
            <input
              className={inputCls}
              style={inputStyle}
              value={propForm.state}
              onChange={e => onChangeProp({ ...propForm, state: e.target.value.toUpperCase().slice(0, 2) })}
              placeholder="CA"
              maxLength={2}
            />
          </div>
          <div>
            <label className={labelCls}>ZIP *</label>
            <input
              className={inputCls}
              style={inputStyle}
              value={propForm.zip}
              onChange={e => onChangeProp({ ...propForm, zip: e.target.value })}
              placeholder="92101"
              maxLength={10}
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls}>Nickname (optional)</label>
            <input
              className={inputCls}
              style={inputStyle}
              value={propForm.nickname}
              onChange={e => onChangeProp({ ...propForm, nickname: e.target.value })}
              placeholder="e.g. Beach House"
            />
          </div>
          <div>
            <label className={labelCls}>Type</label>
            <select
              className={inputCls}
              style={inputStyle}
              value={propForm.type}
              onChange={e => onChangeProp({ ...propForm, type: e.target.value })}
            >
              {PROPERTY_TYPES.map(t => (
                <option key={t} value={t}>{t.charAt(0) + t.slice(1).toLowerCase()}</option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Account section */}
      <div className="rounded-lg p-3 space-y-2.5" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
        <p className="text-xs font-medium text-gray-400">New utility account</p>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls}>Provider name *</label>
            <input
              className={inputCls}
              style={inputStyle}
              value={acctForm.providerName}
              onChange={e => onChangeAcct({ ...acctForm, providerName: e.target.value, providerSlug: toSlug(e.target.value) })}
              placeholder="e.g. SDG&E"
            />
          </div>
          <div>
            <label className={labelCls}>Category</label>
            <select
              className={inputCls}
              style={inputStyle}
              value={acctForm.category}
              onChange={e => onChangeAcct({ ...acctForm, category: e.target.value })}
            >
              {CATEGORIES.map(c => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className={labelCls}>Account number (optional)</label>
          <input
            className={inputCls}
            style={inputStyle}
            value={acctForm.accountNumber}
            onChange={e => onChangeAcct({ ...acctForm, accountNumber: e.target.value })}
            placeholder="e.g. 12345678"
          />
        </div>
      </div>

      <div className="flex items-center justify-between pt-1">
        <button
          onClick={onCancel}
          className="text-xs text-gray-500 hover:text-gray-400 transition-colors"
        >
          ← Use existing account
        </button>
        <button
          onClick={onSave}
          disabled={!(propForm.address && propForm.city && propForm.state && propForm.zip && acctForm.providerName)}
          className="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ background: '#F5A623', color: '#000' }}
        >
          Save new property &amp; account
        </button>
      </div>
    </div>
  );
}

// ── Add-account-to-existing-property form ────────────────────────────────────

function AddAccountForm({
  propertyName,
  acctForm,
  onChangeAcct,
  onSave,
  onCancel,
}: {
  propertyName: string;
  acctForm:     NewAccountPayload;
  onChangeAcct: (f: NewAccountPayload) => void;
  onSave:       () => void;
  onCancel:     () => void;
}) {
  const inputCls  = 'w-full rounded-lg px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-amber-500/50';
  const inputStyle = { background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)' };
  const labelCls  = 'block text-xs text-gray-500 mb-0.5';

  return (
    <div className="space-y-3 pt-2">
      {/* Property banner */}
      <div className="rounded-lg px-3 py-2 flex items-center gap-2" style={{ background: 'rgba(99,102,241,0.1)', border: '1px solid rgba(99,102,241,0.25)' }}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className="flex-shrink-0">
          <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" stroke="#818cf8" strokeWidth="1.8"/>
          <path d="M9 22V12h6v10" stroke="#818cf8" strokeWidth="1.8"/>
        </svg>
        <span className="text-xs text-indigo-300 font-medium truncate">Adding to: {propertyName}</span>
      </div>

      {/* Account fields */}
      <div className="rounded-lg p-3 space-y-2.5" style={{ background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
        <p className="text-xs font-medium text-gray-400">New utility account</p>
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls}>Provider name *</label>
            <input
              className={inputCls}
              style={inputStyle}
              value={acctForm.providerName}
              onChange={e => onChangeAcct({ ...acctForm, providerName: e.target.value, providerSlug: toSlug(e.target.value) })}
              placeholder="e.g. SDG&E"
            />
          </div>
          <div>
            <label className={labelCls}>Category</label>
            <select
              className={inputCls}
              style={inputStyle}
              value={acctForm.category}
              onChange={e => onChangeAcct({ ...acctForm, category: e.target.value })}
            >
              {CATEGORIES.map(c => (
                <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className={labelCls}>Account number (optional)</label>
          <input
            className={inputCls}
            style={inputStyle}
            value={acctForm.accountNumber}
            onChange={e => onChangeAcct({ ...acctForm, accountNumber: e.target.value })}
            placeholder="e.g. 12345678"
          />
        </div>
      </div>

      <div className="flex items-center justify-between pt-1">
        <button onClick={onCancel} className="text-xs text-gray-500 hover:text-gray-400 transition-colors">
          ← Other options
        </button>
        <button
          onClick={onSave}
          disabled={!acctForm.providerName.trim()}
          className="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          style={{ background: '#F5A623', color: '#000' }}
        >
          Add account to property
        </button>
      </div>
    </div>
  );
}

/**
 * A bill that is the owner's own or a household member's: whose it is, the account (company, kind,
 * number) and the property it is kept with. A personal bill keeps a property for fetching and
 * payments but stays out of that property's costs, and shows under Personal on the Bills page.
 * A card statement or a one-time expense goes where those go, for the same person.
 */
function PersonalForm({ bill, properties, people, acctForm, onChangeAcct, initialMember, onUseAccount, onSave, onOtherKind, onCancel }: {
  bill: ParsedBill;
  properties: PropertyWithAccounts[];
  people: Person[];
  acctForm: NewAccountPayload;
  onChangeAcct: (f: NewAccountPayload) => void;
  initialMember: string | null;
  onUseAccount: (utilityAccountId: string) => void;
  onSave: (memberId: string | null, propertyId: string) => void;
  onOtherKind: (kind: 'credit_card_statement' | 'service_invoice', memberId: string | null) => void;
  onCancel: () => void;
}) {
  const [member, setMember] = useState<string>(initialMember ?? '');
  // Kept with: where the owner's other personal bills are, else their home, else the bill's address.
  const home = useMemo(() => {
    const withPersonal = [...properties].map(p => ({ p, n: p.utilityAccounts.filter(a => a.isPersonal).length })).sort((a, b) => b.n - a.n)[0];
    if (withPersonal && withPersonal.n > 0) return withPersonal.p.id;
    return properties.find(p => (p as any).type === 'PRIMARY')?.id ?? bill.match.propertyId ?? properties[0]?.id ?? '';
  }, [properties, bill.match.propertyId]);
  const [keptWith, setKeptWith] = useState(bill.addToPropertyId ?? home);
  useEffect(() => { if (!keptWith && home) setKeptWith(home); }, [home, keptWith]);
  // Personal accounts already on file from this company: file the bill there instead.
  const word = (acctForm.providerName || bill.extracted.providerName || '').toLowerCase().split(/\s+/).find(w => w.length > 2) ?? '';
  const existing = word ? properties.flatMap(p => p.utilityAccounts.filter(a => a.isPersonal && a.providerName.toLowerCase().includes(word)).map(a => ({ a, p }))) : [];
  const inputCls = 'w-full rounded-lg px-2.5 py-1.5 text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-purple-400/50';
  const inputStyle = { background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)' };
  const labelCls = 'block text-xs text-gray-500 mb-0.5';
  const memberId = member || null;
  return (
    <div className="space-y-3 pt-2">
      <div className="rounded-lg p-3 space-y-2.5" style={{ background: 'rgba(168,85,247,0.06)', border: '1px solid rgba(168,85,247,0.25)' }}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-medium text-purple-200">Personal</p>
          <label className="text-xs text-gray-400 flex items-center gap-1.5">Whose
            <select className="input-dark text-xs py-0.5" value={member} onChange={e => setMember(e.target.value)}>
              <option value="">Mine</option>
              {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        </div>
        <p className="text-xs text-gray-500">
          Not a monthly bill? It's a{' '}
          <button className="underline hover:text-gray-300" onClick={() => onOtherKind('credit_card_statement', memberId)}>credit card statement</button>{' '}or a{' '}
          <button className="underline hover:text-gray-300" onClick={() => onOtherKind('service_invoice', memberId)}>one-time expense</button>.
        </p>
        {existing.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-gray-500">Already on file:</span>
            {existing.map(({ a, p }) => (
              <button key={a.id} onClick={() => onUseAccount(a.id)} className="px-2 py-0.5 rounded-md text-gray-200 hover:text-white" style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)' }}>
                {describeAccount(a)}{p.nickname || p.address ? ` · ${p.nickname || p.address}` : ''}
              </button>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className={labelCls}>Company *</label>
            <input className={inputCls} style={inputStyle} value={acctForm.providerName} placeholder="e.g. a credit union"
              onChange={e => onChangeAcct({ ...acctForm, providerName: e.target.value, providerSlug: toSlug(e.target.value) })} />
          </div>
          <div>
            <label className={labelCls}>What it is</label>
            <select className={inputCls} style={inputStyle} value={acctForm.category} onChange={e => onChangeAcct({ ...acctForm, category: e.target.value })}>
              {CATEGORIES.map(c => <option key={c} value={c}>{CATEGORY_LABELS[c]}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls}>Account number</label>
            <input className={inputCls} style={inputStyle} value={acctForm.accountNumber} onChange={e => onChangeAcct({ ...acctForm, accountNumber: e.target.value })} />
          </div>
          <div>
            <label className={labelCls}>Kept with</label>
            <select className={inputCls} style={inputStyle} value={keptWith} onChange={e => setKeptWith(e.target.value)}>
              {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
            </select>
          </div>
        </div>
        <p className="text-xs text-gray-500">Sollux keeps every bill with a property for fetching and payments; a personal one stays out of that property's costs and shows under Personal on the Bills page.</p>
      </div>
      <div className="flex items-center justify-between pt-1">
        <button onClick={onCancel} className="text-xs text-gray-500 hover:text-gray-400">← Other options</button>
        <button onClick={() => onSave(memberId, keptWith)} disabled={!acctForm.providerName.trim() || !keptWith}
          className="rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed" style={{ background: '#c084fc', color: '#000' }}>
          Add as a personal bill
        </button>
      </div>
    </div>
  );
}

// ── Bill review card ──────────────────────────────────────────────────────────

type CardMode = 'select' | 'add-existing' | 'new' | 'personal';

type Person = { id: string; name: string };

/**
 * Adds bills to the review, giving each a name no other card has. Cards are
 * keyed and edited by file name, and email bills often share one ("Your
 * Account Statement Is Now Available.pdf" three times from one sender):
 * assigning one card assigned them all, and its × removed the wrong one.
 */
function addBills(prev: ParsedBill[], incoming: ParsedBill[]): ParsedBill[] {
  const taken = new Set(prev.map(b => b.filename));
  const out = [...prev];
  for (const b of incoming) {
    let name = b.filename;
    for (let n = 2; taken.has(name); n++) name = b.filename.replace(/(\.[a-z0-9]+)?$/i, m => ` (${n})${m}`);
    taken.add(name);
    out.push(name === b.filename ? b : { ...b, filename: name });
  }
  return out;
}

const INVOICE_CATEGORIES: [string, string][] = [
  ['REPAIRS_MAINTENANCE', 'Repairs & maintenance'], ['HANDYMAN', 'Handyman'], ['LANDSCAPING', 'Landscaping'], ['LEGAL', 'Legal'],
  ['PROPERTY_MANAGEMENT', 'Property management'], ['CAPITAL_IMPROVEMENT', 'Capital improvement'], ['SUPPLIES', 'Supplies'],
  ['PERMITS', 'Permits'], ['CITATIONS_FINES', 'Citations & fines'], ['ADVERTISING', 'Advertising'], ['OTHER', 'Other'],
];

function BillCard({
  bill,
  properties,
  onAssign,
  onAddToProperty,
  onAssignNew,
  onRemove,
  sameProviderBills,
  onApplyTo,
  pendingAccounts,
  onPickPending,
  onKeepMine,
  onSetKind,
  onExpenseChoice,
  people,
  onPersonal,
  startPersonal,
}: {
  bill:               ParsedBill;
  properties:         PropertyWithAccounts[];
  onAssign:           (utilityAccountId: string) => void;
  onAddToProperty:    (propertyId: string, acct: NewAccountPayload) => void;
  onAssignNew:        (prop: NewPropertyPayload, acct: NewAccountPayload) => void;
  onRemove:           () => void;
  sameProviderBills:  ParsedBill[];
  onApplyTo:          (filenames: string[] | 'all') => void;
  // Accounts other cards in this batch are about to create.
  pendingAccounts:    { key: string; propertyId: string; propertyLabel: string; account: NewAccountPayload }[];
  onPickPending:      (propertyId: string, account: NewAccountPayload) => void;
  onKeepMine:         (keep: boolean) => void;
  onSetKind:          (kind: string) => void;
  onExpenseChoice:    (propertyId: string, category: string) => void;
  /** The household: whose a personal document is. */
  people:             Person[];
  /** Personal (whose: memberId, null for the owner), with the new account to keep with a property when it is a bill; null: not personal. */
  onPersonal:         (personal: { memberId: string | null } | null, account?: { propertyId: string; acct: NewAccountPayload }) => void;
  /** Opened from Personal: a bill with no account on file starts on the personal form. */
  startPersonal?:     { memberId: string | null } | null;
}) {
  const { extracted: ex, match, error } = bill;
  const confColor = CONFIDENCE_COLORS[match.confidence];

  // Default to 'add-existing' when the backend found the property but no account
  const defaultMode: CardMode = startPersonal && !match.utilityAccountId ? 'personal' : match.method === 'property_exists_no_account' ? 'add-existing' : 'select';

  const [selectedAcctId, setSelectedAcctId]           = useState(match.utilityAccountId || '');
  const [mode, setMode]                               = useState<CardMode>(defaultMode);
  const [applied, setApplied]                         = useState(false);

  // "Apply to all" rewrites the assignment on the bill objects in the parent,
  // but this card is keyed by filename, so React keeps the same instance and
  // these useState initialisers never run again. Without this the data was
  // updated while the card carried on showing its old unassigned state — which
  // read as "apply to all did nothing".
  const assignmentKey =
    `${bill.match.utilityAccountId ?? ''}|${bill.addToPropertyId ?? ''}|` +
    `${bill.newAccount?.providerName ?? ''}|${bill.newProperty?.address ?? ''}|${bill.personal ? bill.personal.memberId ?? 'me' : ''}`;
  useEffect(() => {
    if (bill.match.utilityAccountId) {
      setSelectedAcctId(bill.match.utilityAccountId);
      setMode('select');
      setApplied(true);
    } else if (bill.personal && bill.addToPropertyId && bill.newAccount) {
      setMode('personal');
      setApplied(true);
    } else if (bill.addToPropertyId && bill.newAccount) {
      setMode('add-existing');
      setApplied(true);
    } else if (bill.newProperty && bill.newAccount) {
      setMode('new');
      setApplied(true);
    }
    if (bill.newAccount) setAcctForm(bill.newAccount);
    if (bill.newProperty) setPropForm(bill.newProperty);
  }, [assignmentKey]);
  const [resolvedPropertyName, setResolvedPropertyName] = useState<string | null>(null);
  const [showApplyPanel, setShowApplyPanel]           = useState(false);
  const [selectedForApply, setSelectedForApply]       = useState<Set<string>>(new Set());

  // Pre-fill forms from extracted data
  const addrParts = parseServiceAddress(ex.serviceAddress);
  const [propForm, setPropForm] = useState<NewPropertyPayload>({
    address:  addrParts.address  || '',
    city:     addrParts.city     || '',
    state:    addrParts.state    || '',
    zip:      addrParts.zip      || '',
    nickname: '',
    type:     'RENTAL',
  });
  const [acctForm, setAcctForm] = useState<NewAccountPayload>({
    providerName:  ex.providerName  || '',
    providerSlug:  toSlug(ex.providerName || ''),
    // A premium finance agreement and a policy document are both insurance: the
    // finance company's installments pay the policy (filed as a LOAN, they were
    // counted as debt service and the account had no policy). Neither reads as
    // a utility type, and "other" made the owner pick.
    category:      (ex as any).premiumFinance || (ex as any).insurance ? 'INSURANCE' : (UTILITY_TYPE_TO_CATEGORY[ex.utilityType] || 'OTHER'),
    accountNumber: ex.accountNumber || '',
  });

  const handleAcctSelect = (v: string) => {
    if (v.startsWith(PENDING_PREFIX)) {
      // Joining an account another card is creating: adopt its property and
      // payload so both resolve to the same account server-side.
      const pending = pendingAccounts.find(p => PENDING_PREFIX + p.key === v);
      if (pending) {
        setAcctForm(pending.account);
        setMode('add-existing');
        setApplied(true);
        onPickPending(pending.propertyId, pending.account);
      }
      return;
    }
    setSelectedAcctId(v);
    setMode('select');
    setApplied(false);
    onAssign(v);
  };

  const handleSwitchToNew = () => {
    setSelectedAcctId('');
    setApplied(false);
    setMode('new');
  };

  const handleSwitchToAddExisting = () => {
    setSelectedAcctId('');
    setApplied(false);
    setMode('add-existing');
  };

  const handleSaveNew = () => {
    // Reuse an existing property if the address already matches  -  prevents duplicates
    const matchedProp = findExistingProperty(propForm.address, properties);
    if (matchedProp) {
      setResolvedPropertyName(matchedProp.nickname || matchedProp.address);
      onAddToProperty(matchedProp.id, acctForm);
    } else {
      setResolvedPropertyName(null);
      onAssignNew(propForm, acctForm);
    }
    setApplied(true);
  };

  const handleSaveAddExisting = () => {
    if (!match.propertyId) return;
    onAddToProperty(match.propertyId, acctForm);
    setApplied(true);
  };

  const handleCancelSubform = () => {
    setMode('select');
    setApplied(false);
    onAssign(selectedAcctId);
  };

  // Status label for the badge
  const resolvedPropName = resolvedPropertyName || match.propertyName;
  // The account the card is filing to, when it is one already on file.
  const chosenProp = mode === 'select' && selectedAcctId ? properties.find(p => p.utilityAccounts.some(a => a.id === selectedAcctId)) ?? null : null;
  const chosenAcct = chosenProp?.utilityAccounts.find(a => a.id === selectedAcctId) ?? null;
  const keptWith = bill.personal && bill.addToPropertyId ? properties.find(p => p.id === bill.addToPropertyId) : null;
  const whoseName = (m: string | null | undefined) => (m ? people.find(p => p.id === m)?.name ?? 'Someone' : 'You');
  const statusLabel = applied && mode === 'personal' && bill.personal
    ? `New personal bill (${whoseName(bill.personal.memberId) === 'You' ? 'yours' : `${whoseName(bill.personal.memberId)}'s`})`
    : applied
    ? chosenAcct
      ? 'Files to an existing account'
      : (mode === 'add-existing' || resolvedPropertyName != null)
        ? `New ${acctForm.category.toLowerCase()} account → ${resolvedPropName}`
        : 'New property & account will be created'
    : CONFIDENCE_LABELS[match.confidence];

  return (
    <div className="card p-4 space-y-4" style={{ borderColor: error ? '#f87171' : undefined }}>
      {/* Header row */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-10 rounded bg-red-500/10 flex items-center justify-center flex-shrink-0">
            <svg width="18" height="22" viewBox="0 0 18 22" fill="none">
              <path d="M2 1h10l4 4v16H2V1z" fill="rgba(239,68,68,0.15)" stroke="#f87171" strokeWidth="1.2"/>
              <path d="M11 1v4h4" stroke="#f87171" strokeWidth="1.2"/>
              <path d="M5 10h8M5 14h5" stroke="#f87171" strokeWidth="1.2" strokeLinecap="round"/>
            </svg>
          </div>
          <div className="min-w-0">
            <p className="text-sm font-medium text-gray-100 truncate">{bill.filename}</p>
            <p className="text-xs text-gray-500 truncate">
              {ex.providerName || 'Unknown provider'}
              {ex.serviceAddress ? ` · ${ex.serviceAddress}` : ''}
            </p>
            {/* AI extraction quietly falls back to reading the text layer when
                the API cannot open a PDF. That path produces no charge
                breakdown and infers the billing period, so the bill lands
                looking fine and is materially worse. Say so here. */}
            {/* What the document is decides where it goes. A bill the reader
                took for a utility bill can be re-labelled here. */}
            {(() => {
              const kind = (bill.extracted as any)?.documentKind ?? 'bill';
              const link = (k: string, label: string) => (
                <button key={k} className="underline hover:text-gray-300 mr-3" onClick={() => onSetKind(k)}>{label}</button>
              );
              if (kind === 'credit_card_statement') {
                const cc = (bill.extracted as any).creditCard ?? {};
                const last4 = String(cc.last4 ?? ex.accountNumber ?? '').replace(/\D/g, '').slice(-4);
                return (
                  <p className="text-xs mt-1 text-emerald-400">
                    Credit card statement: files to {cc.cardName ?? cc.issuer ?? ex.providerName ?? 'the card'}{last4 ? ` ••${last4}` : ''} under Personal → Credit cards, adding the card if Sollux doesn't have it.{' '}
                    <span className="text-gray-500">{link('bill', 'It is a bill')}</span>
                    {people.length > 0 && (
                      <span className="block mt-1 text-gray-400">
                        A new card is{' '}
                        <select className="input-dark text-xs py-0.5" value={bill.personal?.memberId ?? ''} onChange={e => onPersonal({ memberId: e.target.value || null })}>
                          <option value="">yours</option>
                          {people.map(p => <option key={p.id} value={p.id}>{p.name}'s</option>)}
                        </select>
                      </span>
                    )}
                  </p>
                );
              }
              if (kind === 'receipt' || kind === 'estimate') {
                return (
                  <p className="text-xs mt-1 text-gray-400">
                    {kind === 'receipt' ? 'Receipt or subscription charge, already paid' : 'Estimate or quote, nothing owed yet'}: nothing to file; importing skips it.{' '}
                    <span className="text-gray-500">{link('bill', 'It is a bill')}</span>
                  </p>
                );
              }
              if (kind === 'service_invoice') {
                return (
                  <p className="text-xs mt-1 text-emerald-400">
                    One-time invoice: recorded as an expense, not a utility account.{' '}
                    <span className="text-gray-500">{link('bill', 'It is a recurring bill')}</span>
                  </p>
                );
              }
              if (kind !== 'bill') return null;
              return (
                <p className="text-xs mt-1 text-gray-500">
                  Not a utility bill? {link('service_invoice', 'One-time invoice (expense)')}{link('credit_card_statement', 'Credit card statement')}{link('receipt', 'Receipt / subscription')}{link('estimate', 'Estimate')}
                </p>
              );
            })()}
            {(bill.extracted as any)?.documentKind === 'past_due_notice' && (
              <p className="text-xs mt-1 text-amber-400">
                Past-due notice, not a bill — will attach its aging and shut-off date to the account instead of creating a statement
              </p>
            )}
            {(bill.extracted as any)?.documentKind === 'policy_document' && (bill.extracted as any).premiumFinance && (() => {
              const pf = (bill.extracted as any).premiumFinance;
              const sched: { date: string; amount: number }[] = (bill.extracted as any).insurance?.paymentSchedule ?? [];
              return (
                <p className="text-xs mt-1 text-sky-300">
                  Premium finance agreement — how the policy's premium is paid, not a bill{pf.loanNumber ? ` · agreement ${pf.loanNumber}` : ''}
                  {pf.totalPremiums != null ? ` · ${fmt$(pf.totalPremiums)} premiums` : ''}{pf.downPayment != null ? `, ${fmt$(pf.downPayment)} down` : ''}
                  {pf.amountFinanced != null ? ` · ${fmt$(pf.amountFinanced)} financed` : ''}{pf.apr != null ? ` at ${pf.apr}% APR` : ''}
                  {sched.length ? ` · ${sched.length} × ${fmt$(sched[0]!.amount)} from ${format(new Date(sched[0]!.date + 'T12:00:00'), 'MMM d, yyyy')}` : ''}
                  {((bill.extracted as any).ledgerPayments?.length ?? 0) > 0 ? ` · ${(bill.extracted as any).ledgerPayments.length} payment${(bill.extracted as any).ledgerPayments.length === 1 ? '' : 's'} on record` : ''}
                  {(pf.fees?.length ?? 0) > 0 ? ` · ${pf.fees.length} fee line${pf.fees.length === 1 ? '' : 's'}` : ''}
                  . Kept on the account as its premium financing (counted as insurance, not a loan) and files each payment as a bill to come, paid where the ledger says so; the finance company's monthly statement replaces it when imported.
                </p>
              );
            })()}
            {(bill.extracted as any)?.documentKind === 'policy_document' && !(bill.extracted as any).premiumFinance && (() => {
              const ins = (bill.extracted as any).insurance ?? {};
              const sched: { date: string; amount: number }[] = ins.paymentSchedule ?? [];
              const span = ins.coverageStart && ins.coverageEnd
                ? `${format(new Date(ins.coverageStart + 'T12:00:00'), 'MMM d, yyyy')} – ${format(new Date(ins.coverageEnd + 'T12:00:00'), 'MMM d, yyyy')}` : null;
              const lines: { label: string; amount: number }[] = ins.premiumLines ?? [];
              const total = ins.agencyFee != null && ins.termPremium != null ? ins.termPremium + ins.agencyFee : ins.totalCost ?? ins.termPremium;
              return (
                <p className="text-xs mt-1 text-sky-300">
                  Policy document, not a bill{ins.insuranceType ? ` · ${String(ins.insuranceType).toLowerCase()} insurance` : ''}{ins.policyNumber ? ` · policy ${ins.policyNumber}` : ''}
                  {span ? ` · term ${span}` : ''}{total != null ? ` · ${fmt$(total)} for the term` : ''}
                  {lines.length > 1 ? ` (${lines.map(l => `${l.label} ${fmt$(l.amount)}`).join(', ')})` : ''}
                  {(ins.coverageLimits?.length ?? 0) > 0 ? ` · ${ins.coverageLimits.length} limit${ins.coverageLimits.length === 1 ? '' : 's'}` : ''}
                  {sched.length ? ` · ${sched.length} scheduled payment${sched.length === 1 ? '' : 's'} (${fmt$(sched[0]!.amount)} on ${format(new Date(sched[0]!.date + 'T12:00:00'), 'MMM d')}${sched.length > 1 ? ` … ${format(new Date(sched[sched.length - 1]!.date + 'T12:00:00'), 'MMM d, yyyy')}` : ''})` : ''}
                  {ins.autoPay ? ' · auto-pay' : ''}. Updates the policy — its term, premium part by part, limits — keeps the document with it on the property's Documents tab, and {sched.length ? 'files each installment as a bill to come' : "files the term's premium as one bill for the term"}; the carrier's real bill replaces it when imported.
                </p>
              );
            })()}
            {bill.extractedBy === 'text' && (
              <p className="text-xs mt-1" style={{ color: '#F5A623' }}>
                Read as text, not by AI — no charge breakdown, and the billing
                period may be guessed from the issue month
                {bill.extractionNote ? ` (${bill.extractionNote})` : ''}
              </p>
            )}
          </div>
        </div>
        <button onClick={onRemove} className="text-gray-600 hover:text-gray-400 flex-shrink-0 transition-colors">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/>
          </svg>
        </button>
      </div>

      {error && (
        <div className="text-xs text-red-400 bg-red-500/10 rounded-lg px-3 py-2">
          Parse error: {error}
        </div>
      )}

      {/* Extracted data grid */}
      {!error && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
          {[
            ['Date',         ex.statementDate   ? format(new Date(ex.statementDate + 'T12:00:00'),   'MMM d, yyyy') : ' - '],
            ['Due',          ex.dueDate         ? format(new Date(ex.dueDate         + 'T12:00:00'), 'MMM d, yyyy') : ' - '],
            ['Amount due',   fmt$(ex.amountDue)],
            ['Current chgs', fmt$(ex.currentCharges)],
            ['Prev balance', fmt$(ex.previousBalance)],
            ['Late fee',     fmt$(ex.lateFee)],
            ['Payments',     fmt$(ex.paymentsReceived)],
            ['Usage',        ex.usageValue != null ? `${ex.usageValue} ${ex.usageUnit || ''}` : ' - '],
            ['Rate plan',    ex.ratePlan || ' - '],
            ['Acct #',       ex.accountNumber  || ' - '],
            ['Type',         ex.utilityType    || ' - '],
          ].map(([label, value]) => (
            <div key={label} className="flex gap-1.5">
              <span className="text-gray-500 w-20 flex-shrink-0">{label}</span>
              <span className="text-gray-200 font-medium truncate">{value}</span>
            </div>
          ))}
        </div>
      )}

      {/* Charge breakdown */}
      {ex.chargeBreakdown && Object.keys(ex.chargeBreakdown).length > 0 && (
        <details className="text-xs">
          <summary className="text-gray-500 cursor-pointer hover:text-gray-400 select-none">
            Charge breakdown ({Object.keys(ex.chargeBreakdown).length} line items)
          </summary>
          <div className="mt-2 space-y-1 pl-2">
            {Object.entries(ex.chargeBreakdown).map(([k, v]) => (
              <div key={k} className="flex justify-between">
                <span className="text-gray-400">{k}</span>
                <span className="text-gray-300">{fmt$(v)}</span>
              </div>
            ))}
          </div>
        </details>
      )}

      {/* Alerts */}
      {ex.alerts.length > 0 && (
        <div className="space-y-1">
          {ex.alerts.map((a, i) => (
            <div key={i} className="flex items-start gap-1.5 text-xs bg-amber-500/10 rounded px-2.5 py-1.5">
              <span className="text-amber-400 flex-shrink-0">!</span>
              <span className="text-amber-200">{a}</span>
            </div>
          ))}
        </div>
      )}

      {/* A one-time invoice: which property it is an expense of, and what kind. */}
      {(bill.extracted as any)?.documentKind === 'service_invoice' && (
        <div className="space-y-2 pt-2 border-t" style={{ borderColor: 'rgba(255,255,255,0.08)' }}>
          <div className="grid grid-cols-2 gap-2">
            <select className="input-dark text-xs" value={bill.expensePropertyId ?? match.propertyId ?? ''} onChange={e => onExpenseChoice(e.target.value, bill.expenseCategory ?? (bill.extracted as any).expenseCategory ?? 'REPAIRS_MAINTENANCE')}>
              <option value="">Personal (no property)</option>
              {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
            </select>
            <select className="input-dark text-xs" value={bill.expenseCategory ?? (bill.extracted as any).expenseCategory ?? 'REPAIRS_MAINTENANCE'} onChange={e => onExpenseChoice(bill.expensePropertyId ?? match.propertyId ?? '', e.target.value)}>
              {INVOICE_CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          {people.length > 0 && (bill.expensePropertyId ?? match.propertyId ?? '') === '' && (
            <label className="text-xs text-gray-400 flex items-center gap-2">Whose expense
              <select className="input-dark text-xs py-0.5" value={bill.personal?.memberId ?? ''} onChange={e => onPersonal({ memberId: e.target.value || null })}>
                <option value="">Yours</option>
                {people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          )}
        </div>
      )}

      {/* Match status + account selector */}
      <div className="space-y-2 pt-1 border-t" style={{ borderColor: 'rgba(255,255,255,0.08)', display: ['service_invoice', 'receipt', 'estimate', 'credit_card_statement'].includes((bill.extracted as any)?.documentKind) ? 'none' : undefined }}>
        {/* Confidence / status badge */}
        <div className="flex items-center gap-2">
          <div className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: applied ? '#34d399' : confColor }} />
          <span className="text-xs" style={{ color: applied ? '#34d399' : confColor }}>
            {statusLabel}
          </span>
        </div>

        {/* Compact confirmed summary */}
        {applied && (
          <div className="space-y-2">
            <div className="rounded-lg px-3 py-2.5 space-y-0.5" style={{ background: 'rgba(52,211,153,0.07)', border: '1px solid rgba(52,211,153,0.2)' }}>
              {mode === 'personal' && bill.personal ? (
                <>
                  <p className="text-xs text-emerald-300 font-medium">Personal · {whoseName(bill.personal.memberId) === 'You' ? 'yours' : whoseName(bill.personal.memberId)}</p>
                  <p className="text-xs text-gray-400">
                    {acctForm.providerName} · {acctForm.category.toLowerCase()}
                    {acctForm.accountNumber ? ` · #${acctForm.accountNumber.slice(-4)}` : ''}
                    {keptWith ? ` · kept with ${keptWith.nickname || keptWith.address}, out of its costs` : ''}
                  </p>
                </>
              ) : chosenAcct && chosenProp ? (
                <>
                  <p className="text-xs text-emerald-300 font-medium">{chosenProp.nickname || chosenProp.address}</p>
                  <p className="text-xs text-gray-400">{describeAccount(chosenAcct)}</p>
                </>
              ) : (
                <>
                  {(mode === 'add-existing' || resolvedPropertyName != null) ? (
                    <p className="text-xs text-emerald-300 font-medium">{resolvedPropName}</p>
                  ) : (
                    <p className="text-xs text-emerald-300 font-medium">
                      {propForm.address}, {propForm.city}, {propForm.state} {propForm.zip}
                    </p>
                  )}
                  <p className="text-xs text-gray-400">
                    {acctForm.providerName} · {acctForm.category.toLowerCase()}
                    {acctForm.accountNumber ? ` · #${acctForm.accountNumber.slice(-4)}` : ''}
                  </p>
                </>
              )}
              <button onClick={() => setApplied(false)} className="text-xs text-gray-500 hover:text-gray-400 transition-colors mt-0.5">
                Edit
              </button>
            </div>

            {/* Apply to other same-provider bills */}
            {sameProviderBills.length > 0 && (
              <div className="rounded-lg overflow-hidden" style={{ border: '1px solid rgba(245,166,35,0.2)' }}>
                {/* Header row */}
                <div className="flex items-center justify-between px-3 py-2" style={{ background: 'rgba(245,166,35,0.08)' }}>
                  <span className="text-xs font-medium" style={{ color: '#F5A623' }}>
                    Apply to {sameProviderBills.length} other {ex.providerName || ''} statement{sameProviderBills.length > 1 ? 's' : ''}
                  </span>
                  <button
                    onClick={() => {
                      setShowApplyPanel(v => !v);
                      setSelectedForApply(new Set(sameProviderBills.map(b => b.filename)));
                    }}
                    className="text-xs px-2 py-0.5 rounded transition-colors"
                    style={{ color: '#F5A623', background: 'rgba(245,166,35,0.12)' }}
                  >
                    {showApplyPanel ? 'Cancel' : 'Select'}
                  </button>
                </div>

                {!showApplyPanel ? (
                  // Compact: single "Apply to all" button
                  <button
                    onClick={() => onApplyTo('all')}
                    className="w-full text-left px-3 py-2 text-xs transition-colors hover:bg-white/5"
                    style={{ color: '#F5A623' }}
                  >
                    Apply to all {sameProviderBills.length} →
                  </button>
                ) : (
                  // Expanded: checklist + actions
                  <div style={{ background: 'rgba(0,0,0,0.2)' }}>
                    <div className="px-3 py-2 space-y-1.5 max-h-48 overflow-y-auto">
                      {sameProviderBills.map(b => (
                        <label key={b.filename} className="flex items-center gap-2 cursor-pointer group">
                          <input
                            type="checkbox"
                            checked={selectedForApply.has(b.filename)}
                            onChange={e => {
                              const next = new Set(selectedForApply);
                              if (e.target.checked) next.add(b.filename); else next.delete(b.filename);
                              setSelectedForApply(next);
                            }}
                            className="accent-amber-500 w-3.5 h-3.5 flex-shrink-0"
                          />
                          <span className="text-xs text-gray-300 truncate group-hover:text-white">{b.filename}</span>
                          {b.extracted.statementDate && (
                            <span className="text-xs text-gray-600 flex-shrink-0 ml-auto">
                              {format(new Date(b.extracted.statementDate + 'T12:00:00'), 'MMM yyyy')}
                            </span>
                          )}
                        </label>
                      ))}
                    </div>
                    <div className="flex gap-2 px-3 py-2 border-t" style={{ borderColor: 'rgba(255,255,255,0.06)' }}>
                      <button
                        onClick={() => setSelectedForApply(new Set(sameProviderBills.map(b => b.filename)))}
                        className="text-xs text-gray-500 hover:text-gray-300"
                      >
                        All
                      </button>
                      <button
                        onClick={() => setSelectedForApply(new Set())}
                        className="text-xs text-gray-500 hover:text-gray-300"
                      >
                        None
                      </button>
                      <button
                        disabled={selectedForApply.size === 0}
                        onClick={() => { onApplyTo([...selectedForApply]); setShowApplyPanel(false); }}
                        className="ml-auto text-xs px-3 py-1 rounded-lg font-medium text-black bg-amber-500 disabled:opacity-40"
                      >
                        Apply to {selectedForApply.size} selected
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Form / dropdown (hidden when confirmed) */}
        {!applied && (
          <>
            {mode === 'select' && (
              <>
                <select
                  value={selectedAcctId}
                  onChange={e => handleAcctSelect(e.target.value)}
                  className="w-full rounded-lg px-3 py-2 text-xs text-gray-200 focus:outline-none focus:ring-1 focus:ring-amber-500/50"
                  style={{ background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.12)' }}
                >
                  <option value=""> -  Select utility account  - </option>
                  {properties.map(prop => (
                    <optgroup key={prop.id} label={prop.nickname || prop.address}>
                      {prop.utilityAccounts.map(acct => (
                        <option key={acct.id} value={acct.id}>
                          {describeAccount(acct)}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                  {/* Accounts set up on another card in this batch do not exist
                      in the database yet, so they are absent from `properties`.
                      Offering them here is what lets the rest of a provider's
                      bills join an account just created for the first one. */}
                  {pendingAccounts.length > 0 && (
                    <optgroup label="Being created in this batch">
                      {pendingAccounts.map(p => (
                        <option key={p.key} value={PENDING_PREFIX + p.key}>
                          {p.account.providerName} ({p.account.category.toLowerCase()}) → {p.propertyLabel}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
                {/* The bill's number differs from the chosen account's: say so
                    before importing — filing it there updates the account. */}
                {(() => {
                  if (!selectedAcctId || !ex.accountNumber) return null;
                  const chosen = properties.flatMap(p => p.utilityAccounts).find(a => a.id === selectedAcctId);
                  const last4 = (v?: string | null) => (v ?? '').replace(/[^0-9A-Za-z]/g, '').slice(-4);
                  const billL4 = last4(ex.accountNumber), acctL4 = last4(chosen?.accountNumber);
                  if (!chosen || !acctL4 || acctL4.includes('*') || billL4 === acctL4) return null;
                  return (
                    <p className="text-xs text-amber-300 rounded-lg px-3 py-2" style={{ background: 'rgba(251,191,36,0.08)' }}>
                      This bill is for account ending {billL4}; {chosen.providerName}'s number on file ends {acctL4}. Importing files it here and updates the account to ending {billL4} (a renewed policy or new number). Pick another account if that's wrong.
                    </p>
                  );
                })()}
                {/* The owner entered this period by hand and the bill reads a
                    different amount: their figures stay unless they choose the
                    statement's. */}
                {match.conflict && selectedAcctId === match.conflict.utilityAccountId && (() => {
                  const keep = bill.keepMine ?? true;
                  const c = match.conflict;
                  const btn = (on: boolean) => ({ background: on ? 'rgba(245,166,35,0.18)' : 'rgba(255,255,255,0.06)', border: `1px solid ${on ? 'rgba(245,166,35,0.6)' : 'rgba(255,255,255,0.12)'}` });
                  return (
                    <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.3)' }}>
                      <p className="text-amber-300 mb-1.5">
                        You entered {fmtMoney(c.ownerAmount)} for the {fmtDate(c.statementDate, 'MMM d, yyyy')} statement; this bill reads {fmtMoney(c.statementAmount)}. Which is right?
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        <button onClick={() => onKeepMine(true)} className="px-2 py-1 rounded-md text-gray-200" style={btn(keep)}>
                          Keep mine ({fmtMoney(c.ownerAmount)}) — attach the PDF
                        </button>
                        <button onClick={() => onKeepMine(false)} className="px-2 py-1 rounded-md text-gray-200" style={btn(!keep)}>
                          Use the statement ({fmtMoney(c.statementAmount)})
                        </button>
                      </div>
                    </div>
                  );
                })()}
                {/* More than one account with this provider at the bill's
                    address: the importer will not guess, so offer the choice. */}
                {/* Or no number to match on (an agreement, a screenshot, a notice):
                    every account with this provider, to pick from. */}
                {match.candidates && match.candidates.length > 0 && !selectedAcctId && (
                  <div className="rounded-lg px-3 py-2 text-xs" style={{ background: 'rgba(251,191,36,0.08)', border: '1px solid rgba(251,191,36,0.3)' }}>
                    <p className="text-amber-300 mb-1.5">
                      {match.method === 'address_and_provider_ambiguous'
                        ? <>{match.candidates.length} {match.providerName ?? ''} accounts at {match.propertyName}{ex.accountNumber ? ` — this bill is for account ${ex.accountNumber}` : ''}. Which one?</>
                        : <>{ex.accountNumber ? `Account ${ex.accountNumber} isn't on file` : 'This document has no account number'} — which {match.providerName ?? ex.providerName ?? ''} account is it?</>}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {match.candidates.map(c => (
                        <button key={c.utilityAccountId} onClick={() => handleAcctSelect(c.utilityAccountId)}
                          className="px-2 py-1 rounded-md text-xs text-gray-200 hover:text-white"
                          style={{ background: 'rgba(255,255,255,0.08)', border: '1px solid rgba(255,255,255,0.15)' }}>
                          {c.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
                {/* If the backend found a matching property with no account, surface it prominently */}
                {match.method === 'property_exists_no_account' && match.propertyId && (
                  <button
                    onClick={handleSwitchToAddExisting}
                    className="w-full rounded-lg px-3 py-2 text-xs transition-colors flex items-center justify-center gap-1.5"
                    style={{ background: 'rgba(99,102,241,0.1)', border: '1px solid rgba(99,102,241,0.3)', color: '#a5b4fc' }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                      <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" stroke="currentColor" strokeWidth="2"/>
                    </svg>
                    Add new account to "{match.propertyName}"
                  </button>
                )}
                <button
                  onClick={handleSwitchToNew}
                  className="w-full rounded-lg px-3 py-2 text-xs transition-colors flex items-center justify-center gap-1.5"
                  style={{ background: 'rgba(245,166,35,0.06)', border: '1px dashed rgba(245,166,35,0.35)', color: '#F5A623' }}
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                    <path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                  </svg>
                  Create new property &amp; account
                </button>
                <button
                  onClick={() => { setSelectedAcctId(''); setApplied(false); setMode('personal'); }}
                  className="w-full rounded-lg px-3 py-2 text-xs transition-colors"
                  style={{ background: 'rgba(168,85,247,0.08)', border: '1px dashed rgba(168,85,247,0.4)', color: '#d8b4fe' }}
                >
                  It's personal — yours or family's
                </button>
              </>
            )}

            {mode === 'personal' && (
              <PersonalForm
                bill={bill}
                properties={properties}
                people={people}
                acctForm={acctForm}
                onChangeAcct={setAcctForm}
                initialMember={bill.personal?.memberId ?? startPersonal?.memberId ?? null}
                onUseAccount={id => { setMode('select'); handleAcctSelect(id); }}
                onSave={(memberId, propertyId) => { onPersonal({ memberId }, { propertyId, acct: acctForm }); setApplied(true); }}
                onOtherKind={(kind, memberId) => {
                  onSetKind(kind);
                  // A personal expense has no property.
                  if (kind === 'service_invoice') onExpenseChoice('', bill.expenseCategory ?? 'OTHER');
                  onPersonal({ memberId });
                }}
                onCancel={() => { onPersonal(null); handleCancelSubform(); }}
              />
            )}

            {mode === 'add-existing' && match.propertyId && (
              <AddAccountForm
                propertyName={match.propertyName || match.propertyId}
                acctForm={acctForm}
                onChangeAcct={f => setAcctForm(f)}
                onSave={handleSaveAddExisting}
                onCancel={handleCancelSubform}
              />
            )}

            {mode === 'new' && (
              <NewPropertyForm
                propForm={propForm}
                acctForm={acctForm}
                onChangeProp={f => setPropForm(f)}
                onChangeAcct={f => setAcctForm(f)}
                onSave={handleSaveNew}
                onCancel={handleCancelSubform}
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

type Stage = 'drop' | 'analyzing' | 'review' | 'importing' | 'done';

function isBillReady(bill: ParsedBill): boolean {
  // A credit card statement files to its card, which is created if need be.
  // A card statement files to its card; an invoice to the property chosen
  // (or personal); a receipt or estimate is skipped. None needs an account.
  if (['credit_card_statement', 'service_invoice', 'receipt', 'estimate'].includes((bill.extracted as any)?.documentKind)) return true;
  if (bill.match.utilityAccountId) return true;
  // Add account to existing property
  if (bill.addToPropertyId && bill.newAccount?.providerName) return true;
  // Create new property + account
  if (bill.newProperty && bill.newAccount) {
    const p = bill.newProperty;
    const a = bill.newAccount;
    return !!(p.address && p.city && p.state && p.zip && a.providerName);
  }
  return false;
}

async function refreshAccounts(): Promise<PropertyWithAccounts[]> {
  const res = await api.get('/import/accounts');
  return (res.data as { properties: PropertyWithAccounts[] }).properties;
}

/**
 * How an account reads in the picker.
 *
 * A property can hold two accounts with the same provider and category — two
 * IID meters, two City of El Centro accounts — and "IID (electric)" twice
 * gives no way to choose. The nickname says which meter it is; the masked
 * number is the fallback when there is no nickname yet.
 */
function describeAccount(acct: {
  providerName: string; category: string;
  serviceLabel?: string | null; accountNumber?: string | null; isPersonal?: boolean;
}): string {
  const base = `${acct.providerName} (${acct.category.toLowerCase()}${acct.isPersonal ? ', personal' : ''})`;
  if (acct.serviceLabel) return `${base} — ${acct.serviceLabel}`;
  if (acct.accountNumber) return `${base} — ${acct.accountNumber}`;
  return base;
}

/**
 * Say what the server actually answered. A 502/503 is the API mid-deploy
 * (try again in a minute); a 401 is a lapsed sign-in; a 413 is a batch too
 * large for one request. "Stream failed" told the reader none of that.
 */
async function badResponseError(response: Response): Promise<Error> {
  const text = await response.text().catch(() => '');
  let detail = '';
  try { detail = JSON.parse(text)?.error ?? ''; } catch { detail = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160); }
  const hint = response.status === 502 || response.status === 503 || response.status === 504
    ? 'The server is restarting or deploying — try again in a minute.'
    : response.status === 401 ? 'Your sign-in has lapsed — reload the page and try again.'
    : response.status === 413 ? 'That batch is too large for one request — import fewer files at a time.'
    : '';
  return new Error(`The server answered ${response.status}${detail ? `: ${detail}` : ''}. ${hint}`.trim());
}

export default function ImportPage() {
  const phone = usePhone();
  const [stage, setStage]                   = useState<Stage>('drop');
  const [bills, setBills]                   = useState<ParsedBill[]>([]);
  const [properties, setProperties]         = useState<PropertyWithAccounts[]>([]);
  // The household, for whose a personal document is; and Add opened from Personal (?personal=me|<member>).
  const [people, setPeople]                 = useState<Person[]>([]);
  useEffect(() => { void getHousehold().then(h => setPeople(h.members.map(m => ({ id: m.id, name: m.name })))).catch(() => {}); }, []);
  const [params] = useSearchParams();
  const personalParam = params.get('personal');
  const startPersonal = personalParam ? { memberId: personalParam === 'me' ? null : personalParam } : null;
  const [result, setResult]                 = useState<{ imported: number; skipped: number; errors: string[] } | null>(null);
  const [driveNote, setDriveNote]           = useState<string | null>(null);
  const [progress, setProgress]             = useState('');
  const [refreshing, setRefreshing]         = useState(false);
  const [driveProgress, setDriveProgress]   = useState<{ done: number; total: number } | null>(null);
  // Defaults to AI, and remembers the choice. It used to default to text
  // parsing and reset on every page load, so unless the toggle was flipped
  // immediately before each import — in that same visit — every bill went
  // through the text extractor while the person importing believed otherwise.
  // That is not a preference the app should quietly re-decide: the two paths
  // differ in whether a charge breakdown exists at all, whether the billing
  // period is real or inferred from the issue month, and whether the amount
  // recorded is this month's charge or the whole outstanding balance.
  const [extractionMethod, setExtractionMethod] = useState<'ai' | 'regex'>(() => {
    try {
      return localStorage.getItem('sollux.extractionMethod') === 'regex' ? 'regex' : 'ai';
    } catch {
      return 'ai';
    }
  });

  useEffect(() => {
    try { localStorage.setItem('sollux.extractionMethod', extractionMethod); } catch { /* private mode */ }
  }, [extractionMethod]);

  const handleRefreshAccounts = async () => {
    setRefreshing(true);
    try {
      const fresh = await refreshAccounts();
      setProperties(fresh);
    } catch { /* silent */ } finally {
      setRefreshing(false);
    }
  };

  // Files that are not bills, sorted to the importer that reads them.
  const [others, setOthers] = useState<{ file: File; kind: 'tax' | 'manager' | 'loan-sheet' }[]>([]);
  // A document handed over from a to-do (Done with a document → Read it): read as if dropped here; once it is filed,
  // the to-do is marked done. The bill goes on the to-do's account when the reader cannot tell which it is.
  const [forTodo, setForTodo] = useState<HandoffFor | null>(null);
  const [todoClosed, setTodoClosed] = useState(false);
  const handoffStarted = useRef(false);
  const [opened, setOpened] = useState<{ kind: 'tax' | 'manager' | 'loan-sheet'; files: File[] } | null>(null);
  const [taxProps, setTaxProps] = useState<Property[]>([]);
  const handleFiles = async (files: File[]) => {
    setStage('analyzing');
    setProgress(`Sorting ${files.length} file${files.length !== 1 ? 's' : ''}...`);
    let kinds: { name: string; kind: string }[] = [];
    try {
      const payload = await Promise.all(files.map(async f => ({ name: f.name, mimeType: f.type, data: await readFileAsBase64(f) })));
      kinds = (await api.post<{ kinds: { name: string; kind: string }[] }>('/import/classify', { files: payload })).data.kinds;
    } catch { /* not sorted: everything goes to the bill reader, as before */ }
    const kindOf = (f: File) => kinds.find(k => k.name === f.name)?.kind ?? (/\.csv$/i.test(f.name) ? 'loan-sheet' : 'bill');
    const rest = files.filter(f => kindOf(f) !== 'bill').map(f => ({ file: f, kind: kindOf(f) as 'tax' | 'manager' | 'loan-sheet' }));
    if (rest.length) setOthers(prev => [...prev, ...rest]);
    const bills = files.filter(f => kindOf(f) === 'bill');
    if (!bills.length) { setStage('drop'); return; }
    return analyzeBills(bills);
  };

  const analyzeBills = async (files: File[]) => {
    setStage('analyzing');
    setProgress(`Reading ${files.length} file${files.length !== 1 ? 's' : ''}...`);
    setBills([]);

    try {
      const filePayloads = await Promise.all(
        files.map(async f => ({ name: f.name, data: await readFileAsBase64(f) }))
      );

      // Build a lookup so we can attach fileData as each result streams in
      const dataByName = Object.fromEntries(filePayloads.map(f => [f.name, f.data]));

      setProgress(`Analyzing 0 / ${files.length} ${extractionMethod === 'regex' ? '(free text parsing)' : 'with AI'}...`);

      // Get Clerk token the same way the axios interceptor does
      // @ts-ignore
      const token = await window.Clerk?.session?.getToken();
      const base  = import.meta.env.VITE_API_URL || '/api';

      // The server pings every 15s while it reads; a stream silent for 90s has
      // been dropped somewhere, and waiting longer only leaves the spinner up.
      const controller = new AbortController();
      let idle: ReturnType<typeof setTimeout> | null = null;
      const touch = () => { if (idle) clearTimeout(idle); idle = setTimeout(() => controller.abort(), 90000); };
      touch();
      const response = await fetch(`${base}/import/analyze`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ files: filePayloads, method: extractionMethod }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) throw await badResponseError(response);

      const reader  = response.body.getReader();
      const decoder = new TextDecoder();
      let buf     = '';
      let done    = false;
      let counted = 0;
      let finished = false;

      // Switch to review immediately so cards appear as they stream in
      setStage('review');

      while (!done) {
        const { value, done: streamDone } = await reader.read();
        touch();
        done = streamDone;
        buf += decoder.decode(value ?? new Uint8Array(), { stream: !streamDone });

        // SSE lines are separated by \n\n; split and process complete events
        const parts = buf.split('\n\n');
        buf = parts.pop() ?? '';   // keep the incomplete tail

        for (const part of parts) {
          const line = part.trim();
          if (!line.startsWith('data: ')) continue;
          const event = JSON.parse(line.slice(6));

          if (event.type === 'bill') {
            counted++;
            setProgress(`Analyzed ${counted} / ${files.length} files...`);
            setBills(prev => addBills(prev, [{
              ...event,
              fileData: dataByName[event.filename] ?? '',
            }]));
          } else if (event.type === 'done') {
            finished = true;
            setProperties(event.properties);
            setProgress('');
          } else if (event.type === 'error') {
            console.error('[Import] stream error:', event.message);
            throw new Error(event.message || 'The server could not analyze one or more files.');
          }
        }
      }
      if (idle) clearTimeout(idle);
      if (!finished) {
        setProgress(`The connection closed after ${counted} of ${files.length} file${files.length === 1 ? '' : 's'} — ${counted ? 'review the ones read, and ' : ''}try the rest again.`);
      }
    } catch (err: any) {
      console.error(err);
      const reason = err?.name === 'AbortError'
        ? 'The server stopped answering while reading the file (no response for 90 seconds). Try again; if it keeps happening, switch to Free mode for this file.'
        : err instanceof TypeError
        ? 'Could not reach the server — check your connection, or it may be restarting; try again in a minute.'
        : (err?.message || 'Please try again.');
      setProgress(`Error analyzing files. ${reason}`);
      setTimeout(() => { setStage('drop'); setBills([]); }, 8000);
    }
  };

  const handleAssign = (filename: string, utilityAccountId: string) => {
    setBills(prev => prev.map(b =>
      b.filename === filename
        ? { ...b, match: { ...b.match, utilityAccountId: utilityAccountId || null }, newProperty: undefined, newAccount: undefined, ownerChose: !!utilityAccountId, personal: undefined }
        : b
    ));
  };

  const handleAddToProperty = (filename: string, propertyId: string, acct: NewAccountPayload) => {
    setBills(prev => prev.map(b =>
      b.filename === filename
        ? { ...b, match: { ...b.match, utilityAccountId: null }, addToPropertyId: propertyId, newAccount: acct, newProperty: undefined, personal: undefined }
        : b
    ));
  };

  const handleAssignNew = (filename: string, prop: NewPropertyPayload, acct: NewAccountPayload) => {
    setBills(prev => prev.map(b =>
      b.filename === filename
        ? { ...b, match: { ...b.match, utilityAccountId: null }, newProperty: prop, newAccount: acct, addToPropertyId: undefined, personal: undefined }
        : b
    ));
  };

  // Personal: whose it is, and for a bill the new personal account and the property it is kept with.
  const handlePersonal = (filename: string, personal: { memberId: string | null } | null, account?: { propertyId: string; acct: NewAccountPayload }) => {
    setBills(prev => prev.map(b => {
      if (b.filename !== filename) return b;
      if (!personal) return { ...b, personal: undefined };
      return account
        ? { ...b, personal, match: { ...b.match, utilityAccountId: null }, addToPropertyId: account.propertyId, newAccount: account.acct, newProperty: undefined }
        : { ...b, personal };
    }));
  };

  const handleSetKind = (filename: string, kind: string) => {
    setBills(prev => prev.map(b => (b.filename === filename
      ? { ...b, extracted: { ...b.extracted, documentKind: kind } as ExtractedBill,
          // An invoice starts on the property the bill's address matched.
          ...(kind === 'service_invoice' && b.expensePropertyId === undefined ? { expensePropertyId: b.match.propertyId ?? '' } : {}) }
      : b)));
  };
  const handleExpenseChoice = (filename: string, propertyId: string, category: string) => {
    setBills(prev => prev.map(b => (b.filename === filename ? { ...b, expensePropertyId: propertyId, expenseCategory: category } : b)));
  };

  const handleKeepMine = (filename: string, keep: boolean) => {
    setBills(prev => prev.map(b => (b.filename === filename ? { ...b, keepMine: keep } : b)));
  };

  const handleRemove = (filename: string) => {
    setBills(prev => prev.filter(b => b.filename !== filename));
  };

  // A bill is "user-confirmed" if the user explicitly assigned it.
  // High-confidence auto-matches are already handled, not targets for apply-to.
  function isUserConfirmed(b: ParsedBill): boolean {
    if (b.newAccount || b.newProperty || b.addToPropertyId) return true;
    if (b.match.confidence === 'high' && b.match.utilityAccountId) return true;
    return false;
  }

  function applyAssignment(source: ParsedBill, target: ParsedBill): ParsedBill {
    if (source.match.utilityAccountId) {
      return { ...target, match: { ...target.match, utilityAccountId: source.match.utilityAccountId }, newProperty: undefined, newAccount: undefined, addToPropertyId: undefined, ownerChose: true };
    }
    if (source.addToPropertyId && source.newAccount) {
      return { ...target, match: { ...target.match, utilityAccountId: null }, addToPropertyId: source.addToPropertyId, newAccount: source.newAccount, newProperty: undefined, personal: source.personal };
    }
    if (source.newProperty && source.newAccount) {
      return { ...target, match: { ...target.match, utilityAccountId: null }, newProperty: source.newProperty, newAccount: source.newAccount, addToPropertyId: undefined };
    }
    return target;
  }

  const handleApplyTo = (sourceBill: ParsedBill, targetFilenames: string[] | 'all') => {
    setBills(prev => prev.map(b => {
      if (b.filename === sourceBill.filename) return b;
      if (targetFilenames !== 'all' && !targetFilenames.includes(b.filename)) return b;
      return applyAssignment(sourceBill, b);
    }));
  };

  // Every distinct account the batch is about to create, so a card can join one
  // instead of defining its own. Keyed the same way the backend dedupes on
  // confirm, so picking one really does land on a single account.
  const getPendingAccounts = (exclude: string) =>
    Object.values(
      bills.reduce((acc, b) => {
        if (b.filename === exclude || !b.newAccount || !b.addToPropertyId) return acc;
        const key = `${b.addToPropertyId}:${b.newAccount.providerName.toLowerCase().trim()}`;
        if (!acc[key]) {
          const prop = properties.find(p => p.id === b.addToPropertyId);
          acc[key] = {
            key,
            propertyId: b.addToPropertyId,
            propertyLabel: prop ? (prop.nickname || prop.address) : 'property',
            account: b.newAccount,
          };
        }
        return acc;
      }, {} as Record<string, { key: string; propertyId: string; propertyLabel: string; account: NewAccountPayload }>)
    );

  const getSameProviderBills = (bill: ParsedBill): ParsedBill[] => {
    const provider = bill.extracted.providerName?.toLowerCase().trim();
    // Source must be confirmed by user first
    if (!provider || !isUserConfirmed(bill)) return [];
    return bills.filter(b =>
      b.filename !== bill.filename &&
      b.extracted.providerName?.toLowerCase().trim() === provider &&
      !isUserConfirmed(b)   // not yet explicitly assigned
    );
  };

  const handleDriveResolved = (driveBills: ParsedBill[], props: PropertyWithAccounts[], autoImported: number) => {
    if (driveBills.length === 0) {
      // Called when there are no bills to review (all auto-filed) OR at end of stream
      if (stage !== 'review') {
        setResult({ imported: autoImported, skipped: 0, errors: [] });
        setStage('done');
      }
      return;
    }
    // Fallback non-streaming path
    setBills(prev => addBills(prev, driveBills));
    setProperties(props);
    setDriveNote(
      autoImported > 0
        ? `${autoImported} statement${autoImported !== 1 ? 's' : ''} already auto-filed from Drive  -  these ${driveBills.length} need a quick check.`
        : `${driveBills.length} statement${driveBills.length !== 1 ? 's' : ''} from Drive need a quick check before they can be filed.`
    );
    setStage('review');
  };

  const handleDriveStreamStart = (props: PropertyWithAccounts[], autoImported: number) => {
    if (props && (props as any).length > 0) setProperties(props);
    setDriveNote(
      autoImported > 0
        ? `${autoImported} statement${autoImported !== 1 ? 's' : ''} already auto-filed  -  reviewing the rest.`
        : 'Reviewing statements...'
    );
    setStage('review');
  };

  const handleDriveBillStreamed = (bill: ParsedBill) => {
    setBills(prev => addBills(prev, [bill]));
  };

  const handleDriveProgress = (done: number, total: number) => {
    if (total > 0 && done < total) {
      setDriveProgress({ done, total });
    } else {
      setDriveProgress(null);
    }
  };

  const handleImport = async () => {
    const ready = bills.filter(isBillReady);
    if (ready.length === 0) return;

    setStage('importing');

    // Anything not ready is about to be left behind. Saying so is the whole
    // point: an import that reports "9 imported" after being handed 12 files
    // looks like a success, and the three that vanished are only discovered
    // later by counting rows by hand. Name them here instead.
    const excluded = bills.filter(b => !isBillReady(b));

    const toItem = (b: ParsedBill) => ({
      filename:         b.filename,
      fileData:         b.fileData,
      extracted:        b.extracted,
      extractedBy:      b.extractedBy,
      match:            b.match,
      utilityAccountId: b.match.utilityAccountId || null,
      propertyId:       b.addToPropertyId || null,
      newProperty:      b.newProperty,
      newAccount:       b.newAccount,
      // An uncertain match the owner reviewed and imported is their choice too;
      // only a confident automatic match is held to the bill's account number.
      ownerChose:       b.ownerChose ?? (b.match.confidence !== 'high'),
      // Never overwrite the owner's own figures without their say: a
      // disagreement keeps theirs unless they chose the statement's.
      keepMine:         !!b.match.conflict && b.match.utilityAccountId === b.match.conflict.utilityAccountId && (b.keepMine ?? true),
      expensePropertyId: (b.extracted as any)?.documentKind === 'service_invoice' ? ((b.expensePropertyId ?? b.match.propertyId ?? '') || null) : undefined,
      expenseCategory:   (b.extracted as any)?.documentKind === 'service_invoice' ? (b.expenseCategory ?? (b.extracted as any).expenseCategory ?? 'REPAIRS_MAINTENANCE') : undefined,
      // Whose: a personal invoice (no property), a card statement's new card, or a new personal account.
      personal: (b.extracted as any)?.documentKind === 'service_invoice'
        ? (((b.expensePropertyId ?? b.match.propertyId ?? '') === '') ? b.personal ?? startPersonal : null)
        : (b.extracted as any)?.documentKind === 'credit_card_statement' ? b.personal ?? startPersonal
        : b.addToPropertyId && b.newAccount && !b.match.utilityAccountId ? b.personal ?? null : null,
    });

    // Submit in batches rather than one request. Every item carries its PDF as
    // base64 and the server uploads each to S3 before responding, so forty
    // bills meant a ~10MB payload and forty round-trips inside one request —
    // which times out, taking the whole batch with it and losing the manual
    // assignments behind it.
    //
    // Batching means a failure costs one batch, the rest are already saved,
    // and whatever did not land stays on screen to retry.
    const CONFIRM_BATCH = 5;
    const totals = { imported: 0, skipped: 0, notices: 0, errors: [] as string[] };
    const failed: ParsedBill[] = [];

    for (const b of excluded) {
      totals.errors.push(
        `${b.filename}: not filed — ${b.error ? `could not be read (${b.error})` : 'no utility account assigned'}`
      );
    }

    for (let i = 0; i < ready.length; i += CONFIRM_BATCH) {
      const batch = ready.slice(i, i + CONFIRM_BATCH);
      setProgress(`Filing ${Math.min(i + batch.length, ready.length)} / ${ready.length}...`);
      try {
        const res = await api.post('/import/confirm', { items: batch.map(toItem) });
        totals.imported += res.data?.imported ?? 0;
        totals.notices  += res.data?.notices ?? 0;
        totals.skipped  += res.data?.skipped ?? 0;
        if (Array.isArray(res.data?.errors)) totals.errors.push(...res.data.errors);
      } catch (err: any) {
        console.error('confirm batch failed', err);
        failed.push(...batch);
        const detail = err?.response?.data?.error ?? err?.message ?? 'request failed';
        totals.errors.push(`${batch.length} file(s) failed: ${detail}`);
      }
    }

    // Reconcile what was sent against what the server accounted for. Every
    // known drop path already reports itself, so a shortfall here means a file
    // went missing through a path nobody has named yet — which is exactly the
    // thing that must not pass silently.
    const accountedFor = totals.imported + totals.skipped + totals.notices + totals.errors.length - excluded.length;
    if (accountedFor < ready.length) {
      totals.errors.push(
        `${ready.length - accountedFor} file(s) were sent but not accounted for by the server. ` +
        'Nothing was reported against them — please re-run the import for those bills.'
      );
    }

    // Cards from an email/portal review list that were filed leave that list,
    // so "N bills need a quick check" does not come back after importing.
    const notFiled = new Set([...failed.map(f => f.filename), ...ready.filter(b => totals.errors.some(e => e.startsWith(`${b.filename}:`))).map(b => b.filename)]);
    const doneByJob = new Map<string, string[]>();
    for (const b of ready) {
      if (!b.reviewJobId || !b.reviewKey || notFiled.has(b.filename)) continue;
      doneByJob.set(b.reviewJobId, [...(doneByJob.get(b.reviewJobId) ?? []), b.reviewKey]);
    }
    for (const [jobId, keys] of doneByJob) await markInboxReviewed(jobId, keys).catch(() => {});

    setProgress('');
    setResult(totals);

    // A bill the server refused ("this bill is for account ending 1234…") stays
    // on screen with its reason, so fixing it is one change and Confirm —
    // not a fresh upload and a second read.
    const refused = ready.filter(b => !failed.includes(b) && totals.errors.some(e => e.startsWith(`${b.filename}:`)));
    if (refused.length > 0) {
      failed.push(...refused);
      const reasons = totals.errors.filter(e => refused.some(b => e.startsWith(`${b.filename}:`)));
      const failedNames = new Set(failed.map(f => f.filename));
      setBills(prev => prev.filter(b => failedNames.has(b.filename)));
      setDriveNote(`${totals.imported} filed. ${failed.length} not filed yet — ${reasons.join(' ')} Fix it on the card below and press Confirm again.`);
      setStage('review');
      return;
    }

    if (failed.length > 0) {
      // Keep the ones that did not land, with their assignments intact, so the
      // work of assigning them is not thrown away.
      const failedNames = new Set(failed.map(f => f.filename));
      setBills(prev => prev.filter(b => failedNames.has(b.filename)));
      setDriveNote(
        `${totals.imported} filed. ${failed.length} could not be saved and are still listed below — press Confirm again to retry just those.`
      );
      setStage('review');
      return;
    }

    setStage('done');
  };

  // The document handed over from a to-do, read once (a remount in development keeps the ref).
  useEffect(() => {
    if (handoffStarted.current) return;
    const h = takeHandoff();
    if (!h) return;
    handoffStarted.current = true;
    setForTodo(h.for);
    void handleFiles(h.files);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // A bill the reader could not place goes on the to-do's account.
  useEffect(() => {
    const acct = forTodo?.accountId;
    if (!acct) return;
    setBills(prev => prev.some(b => !b.match.utilityAccountId && !b.newAccount && !b.ownerChose)
      ? prev.map(b => (!b.match.utilityAccountId && !b.newAccount && !b.ownerChose ? { ...b, match: { ...b.match, utilityAccountId: acct }, ownerChose: true } : b))
      : prev);
  }, [bills.length, forTodo]);
  // Filed: the to-do it was for is done.
  useEffect(() => {
    if (!forTodo?.todoId || todoClosed || !result || result.imported < 1) return;
    setTodoClosed(true);
    void actOnTodo(forTodo.todoId, 'done', `Done — the document was read and filed (${result.imported} filed)`).catch(() => setTodoClosed(false));
  }, [result, forTodo, todoClosed]);

  const reset = () => {
    setStage('drop');
    setBills([]);
    setProperties([]);
    setResult(null);
    setProgress('');
    setDriveNote(null);
    setDriveProgress(null);
  };

  const readyCount      = bills.filter(isBillReady).length;
  const notReadyCount   = bills.length - readyCount;
  const highConf        = bills.filter(b => b.match.confidence === 'high').length;

  return (
    <div>
      <PageHeader
        title="Add"
        subtitle={phone ? 'Bills, statements, policies and more: each goes where it belongs' : 'Drop any file: bills go to their accounts, and tax bills, manager statements and loan sheets to where they are read'}
      />
      {/* The phone's Add tab: files here, the mail scanner and the library one tap over. */}
      {phone && <div className="px-4 pt-3"><AddSwitch value="files" /></div>}

      <div className="px-6 py-5 max-w-5xl">
        {forTodo?.todoId && (
          <div className="card p-3 mb-4 text-sm flex flex-wrap items-center gap-x-3 gap-y-1" style={{ borderColor: 'rgba(245,166,35,0.35)' }}>
            {todoClosed ? (
              <span className="text-emerald-400">Filed — the to-do “{forTodo.todoTitle}” is marked done.</span>
            ) : (
              <span className="text-gray-300">Reading the document for the to-do “{forTodo.todoTitle}”. Check what it found and confirm: once it is filed, the to-do is marked done.</span>
            )}
            {!todoClosed && (others.length > 0 || stage === 'drop') && (
              <button onClick={() => { void actOnTodo(forTodo.todoId!, 'done', 'Done — the document is kept with it').then(() => setTodoClosed(true)); }} className="text-xs text-amber-400 hover:text-amber-300">Mark the to-do done</button>
            )}
            <Link to={`/todos?focus=${forTodo.todoId}`} className="text-xs text-gray-400 hover:text-amber-400">Back to the to-do →</Link>
          </div>
        )}
        {/* Files sorted away from the bill reader, each to its own importer. */}
        {others.length > 0 && (
          <div className="card p-4 mb-5">
            <p className="text-sm font-semibold text-white mb-1">Not bills — sorted for you</p>
            <p className="text-xs text-gray-500 mb-3">Each opens where that kind of document is read. Wrong guess? Send it to the bill reader instead.</p>
            <div className="space-y-1.5">
              {(['tax', 'manager', 'loan-sheet'] as const).map(kind => {
                const list = others.filter(o => o.kind === kind);
                if (!list.length) return null;
                const label = kind === 'tax' ? 'Property tax bill' : kind === 'manager' ? 'Manager statement' : 'Loan payment sheet';
                return list.map((o, i) => (
                  <div key={`${kind}-${i}-${o.file.name}`} className="flex items-center gap-3 text-sm">
                    <span className="text-xs px-2 py-0.5 rounded bg-white/10 text-gray-300 w-40 text-center whitespace-nowrap">{label}</span>
                    <span className="flex-1 truncate text-gray-200">{o.file.name}</span>
                    <button className="text-xs text-gray-500 hover:text-gray-300" onClick={() => { setOthers(prev => prev.filter(x => x !== o)); void analyzeBills([o.file]); }}>It's a bill</button>
                    <button className="btn btn-primary text-xs" onClick={async () => {
                      // A tax bill batch, a sheet batch, or one manager statement at a time.
                      const files = kind === 'manager' ? [o.file] : list.map(x => x.file);
                      if (kind === 'tax' && !taxProps.length) setTaxProps(await getProperties());
                      setOpened({ kind, files });
                      setOthers(prev => prev.filter(x => !files.includes(x.file)));
                    }}>Continue</button>
                  </div>
                ));
              })}
            </div>
          </div>
        )}
        {opened?.kind === 'tax' && (
          <BulkTaxUpload properties={taxProps} initialFiles={opened.files} onClose={() => setOpened(null)} onDone={() => setOpened(null)} />
        )}
        {opened?.kind === 'loan-sheet' && (
          <PaymentDetailsImport initialFiles={opened.files} onDone={() => setOpened(null)} />
        )}
        {opened?.kind === 'manager' && (
          <div className="card p-4 mb-5">
            <div className="flex justify-between mb-2"><p className="text-sm font-semibold text-white">Manager statement</p><button onClick={() => setOpened(null)} className="text-xs text-gray-500 hover:text-gray-300">Close</button></div>
            <ManagerStatementsPage initialFile={opened.files[0]} />
          </div>
        )}

        {/* Drop stage */}
        {stage === 'drop' && (
          <>
            {/* On the phone the file picker comes first: it is what the Add tab is for. */}
            {phone && <div className="mb-4"><Dropzone onFiles={handleFiles} /></div>}
            {/* Extraction method toggle */}
            <div className="flex items-center justify-between mb-4 rounded-xl px-4 py-3"
              style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <div>
                <p className="text-sm font-medium text-gray-200">
                  {extractionMethod === 'regex' ? 'Free extraction' : 'AI extraction'}
                </p>
                <p className="text-xs text-gray-500 mt-0.5">
                  {extractionMethod === 'regex'
                    ? 'Text parsing — no API cost, works for most standard utility bills (photos and scans still go to Claude)'
                    : 'Claude reads the PDF or photo directly — higher accuracy, uses Anthropic credits'}
                </p>
              </div>
              <button
                onClick={() => setExtractionMethod(m => m === 'regex' ? 'ai' : 'regex')}
                className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium transition-all"
                style={{
                  background: extractionMethod === 'ai' ? 'rgba(245,166,35,0.15)' : 'rgba(255,255,255,0.06)',
                  border: extractionMethod === 'ai' ? '1px solid rgba(245,166,35,0.4)' : '1px solid rgba(255,255,255,0.1)',
                  color: extractionMethod === 'ai' ? '#F5A623' : '#9ca3af',
                }}
              >
                <div className="w-7 h-4 rounded-full relative transition-colors flex-shrink-0"
                  style={{ background: extractionMethod === 'ai' ? '#F5A623' : 'rgba(255,255,255,0.15)' }}>
                  <div className="absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all"
                    style={{ left: extractionMethod === 'ai' ? '14px' : '2px' }} />
                </div>
                {extractionMethod === 'ai' ? 'AI (uses credits)' : 'Free mode'}
              </button>
            </div>
            <InboxPanel onStreamStart={handleDriveStreamStart} onBillStreamed={handleDriveBillStreamed} />
            <DuplicatesPanel />
            <GmailCoveragePanel />
            <DriveImportPanel
              onResolved={handleDriveResolved}
              onStreamStart={handleDriveStreamStart}
              onBillStreamed={handleDriveBillStreamed}
              onProgress={handleDriveProgress}
              extractionMethod={extractionMethod}
            />
            {!phone && <Dropzone onFiles={handleFiles} />}
          </>
        )}

        {/* Analyzing */}
        {stage === 'analyzing' && (
          <div className="flex flex-col items-center justify-center py-24 gap-4">
            <div className="w-10 h-10 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-gray-400">{progress}</p>
            <p className="text-xs text-gray-600">This takes 2–5 seconds per file</p>
          </div>
        )}

        {/* Review */}
        {stage === 'review' && (
          <div className="space-y-6">
            {driveNote && (
              <div className="text-xs text-blue-400 bg-blue-500/10 rounded-lg px-4 py-2.5">{driveNote}</div>
            )}
            {/* Drive streaming progress */}
            {driveProgress && (
              <div className="rounded-xl p-4" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                <div className="flex items-center gap-3 mb-2">
                  <div className="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin flex-shrink-0" />
                  <p className="text-sm font-medium text-gray-200">
                    Processing {driveProgress.done} / {driveProgress.total} files from Drive...
                  </p>
                </div>
                <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                  <div className="h-full bg-amber-500 transition-all" style={{ width: `${Math.round((driveProgress.done / driveProgress.total) * 100)}%` }} />
                </div>
              </div>
            )}
            {/* Direct upload live progress bar */}
            {progress && (
              <div className="flex items-center gap-3 rounded-lg px-4 py-2.5" style={{ background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.2)' }}>
                <div className="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin flex-shrink-0" />
                <span className="text-xs text-amber-400">{progress}</span>
              </div>
            )}

            {/* Summary bar */}
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-4 text-sm">
                <span className="text-gray-400">{bills.length} bill{bills.length !== 1 ? 's' : ''} parsed</span>
                <span className="text-green-400">{highConf} auto-matched</span>
                {notReadyCount > 0 && (
                  <span className="text-amber-400">{notReadyCount} need assignment</span>
                )}
              </div>
              <div className="flex gap-2">
                <button onClick={reset} className="btn text-xs">Start over</button>
                <button
                  onClick={handleRefreshAccounts}
                  disabled={refreshing}
                  className="btn text-xs disabled:opacity-40"
                  title="Reload accounts  -  use this if you just created a new account"
                >
                  {refreshing ? 'Refreshing...' : '↺ Refresh accounts'}
                </button>
                <button
                  onClick={handleImport}
                  disabled={readyCount === 0}
                  className="btn btn-primary text-xs disabled:opacity-40"
                >
                  Import {readyCount} statement{readyCount !== 1 ? 's' : ''}
                </button>
              </div>
            </div>

            {notReadyCount > 0 && (
              <div className="text-xs text-amber-400 bg-amber-500/10 rounded-lg px-4 py-2.5">
                {notReadyCount} bill{notReadyCount !== 1 ? 's' : ''} still need{notReadyCount === 1 ? 's' : ''} a utility account selected or a new property created before they can be imported.
              </div>
            )}

            {/* Bill cards */}
            <div className="grid grid-cols-2 gap-4">
              {bills.map(bill => (
                <BillCard
                  key={bill.filename}
                  bill={bill}
                  properties={properties}
                  onAssign={acctId => handleAssign(bill.filename, acctId)}
                  onAddToProperty={(propId, acct) => handleAddToProperty(bill.filename, propId, acct)}
                  onAssignNew={(prop, acct) => handleAssignNew(bill.filename, prop, acct)}
                  onRemove={() => handleRemove(bill.filename)}
                  sameProviderBills={getSameProviderBills(bill)}
                  onApplyTo={targets => handleApplyTo(bill, targets)}
                  pendingAccounts={getPendingAccounts(bill.filename)}
                  onPickPending={(propId, acct) => handleAddToProperty(bill.filename, propId, acct)}
                  onKeepMine={keep => handleKeepMine(bill.filename, keep)}
                  onSetKind={kind => handleSetKind(bill.filename, kind)}
                  onExpenseChoice={(propId, cat) => handleExpenseChoice(bill.filename, propId, cat)}
                  people={people}
                  onPersonal={(personal, account) => handlePersonal(bill.filename, personal, account)}
                  startPersonal={startPersonal}
                />
              ))}
            </div>

            {/* Bottom action bar (repeated for long lists) */}
            {bills.length > 4 && (
              <div className="flex justify-end gap-2 pt-2">
                <button onClick={reset} className="btn text-xs">Start over</button>
                <button
                  onClick={handleImport}
                  disabled={readyCount === 0}
                  className="btn btn-primary text-xs disabled:opacity-40"
                >
                  Import {readyCount} statement{readyCount !== 1 ? 's' : ''}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Importing */}
        {stage === 'importing' && (
          <div className="flex flex-col items-center justify-center py-24 gap-4">
            <div className="w-10 h-10 border-2 border-amber-500 border-t-transparent rounded-full animate-spin" />
            <p className="text-sm text-gray-400">Saving statements and uploading PDFs...</p>
          </div>
        )}

        {/* Done */}
        {stage === 'done' && result && (
          <div className="flex flex-col items-center justify-center py-24 gap-5">
            <div className="w-14 h-14 rounded-full flex items-center justify-center" style={{ background: 'rgba(52,211,153,0.15)' }}>
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
                <path d="M5 13l4 4L19 7" stroke="#34d399" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
              </svg>
            </div>
            <div className="text-center">
              <p className="text-lg font-semibold text-gray-100">
                {result.imported} statement{result.imported !== 1 ? 's' : ''} imported
              </p>
              {(result as any).notices > 0 && (
                <p className="text-sm text-amber-400 mt-1">
                  {(result as any).notices} past-due notice{(result as any).notices !== 1 ? 's' : ''} attached to
                  {(result as any).notices !== 1 ? ' their accounts' : ' its account'} (aging & shut-off dates) — not counted as bills
                </p>
              )}
              {result.skipped > 0 && (
                <p className="text-sm text-gray-500 mt-1">{result.skipped} already existed (updated if needed)</p>
              )}
              {result.errors.length > 0 && (
                <div className="mt-3 text-left space-y-1">
                  {result.errors.map((e, i) => (
                    <p key={i} className="text-xs text-red-400">{e}</p>
                  ))}
                </div>
              )}
            </div>
            <div className="flex gap-3">
              <button onClick={reset} className="btn text-sm">Import more</button>
              <Link to="/scan?tab=library" className="btn btn-primary text-sm">View vault</Link>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
