import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { getTimeline, getTimelineFile, deleteTimelineEntry, getTimelineFileUrl, deleteTimelineFile } from '../../api/client';
import { GROUPS, dayOf, timeOf, sourceLabel, sourceTone, type TimelineFilter, type TimelineGroup, type TimelineItem } from '../../lib/timeline';
import { fmtDate, todayISO } from '../../lib/date';
import { addDaysIso } from '../../lib/rentDueState';
import { openFetched, printPdf, shareFile } from '../../lib/native';
import { useDataRefresh } from '../../lib/dataChanged';
import TimelineEntryForm from './TimelineEntryForm';

type Span = '90' | '365' | 'all';
const SPANS: { key: Span; label: string }[] = [
  { key: '90', label: 'Last 3 months' },
  { key: '365', label: 'Last 12 months' },
  { key: 'all', label: 'Everything' },
];

/**
 * What happened, newest first and by day: what the owner logged beside what Sollux's records say happened — payments,
 * late fees, notices and reminders, repairs and what was written on them, legal steps, the lease. Filtered by topic
 * (Notes, Payments, Repairs…), words and dates; the scope (a property, a lease, a tenant) is the caller's. Exported as a
 * PDF (oldest first, as a record is read) or CSV.
 */
export default function TimelineView({ scope, groups: initialGroups, onGroupsChange, compact }: {
  scope: Pick<TimelineFilter, 'propertyId' | 'leaseId' | 'tenantId'>;
  groups?: TimelineGroup[];
  onGroupsChange?: (g: TimelineGroup[]) => void;
  /** Inside another page (a property's tab): no heading of its own. */
  compact?: boolean;
}) {
  const today = todayISO();
  const narrow = !!(scope.leaseId || scope.tenantId);
  const [span, setSpan] = useState<Span>(narrow ? 'all' : '365');
  const [groups, setGroups] = useState<TimelineGroup[]>(initialGroups ?? []);
  const [q, setQ] = useState('');
  const [typed, setTyped] = useState('');
  const [data, setData] = useState<{ items: TimelineItem[]; truncated: boolean } | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<TimelineItem | 'new' | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const filter: TimelineFilter = useMemo(() => ({
    ...scope, groups, q,
    from: span === 'all' ? '2000-01-01' : addDaysIso(today, -Number(span)),
    to: today,
  }), [scope.propertyId, scope.leaseId, scope.tenantId, groups, q, span, today]); // eslint-disable-line react-hooks/exhaustive-deps

  const load = (quiet = false) => {
    if (!quiet) setError('');
    getTimeline(filter).then(r => setData({ items: r.items, truncated: r.truncated }))
      .catch(e => { if (!quiet) setError(e?.response?.status === 404 ? 'Not found.' : 'Could not load the timeline.'); });
  };
  useEffect(() => { load(); }, [filter]); // eslint-disable-line react-hooks/exhaustive-deps
  useDataRefresh(() => load(true));
  useEffect(() => { if (initialGroups) setGroups(initialGroups); }, [initialGroups?.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggle(g: TimelineGroup) {
    const next = groups.includes(g) ? groups.filter(x => x !== g) : [...groups, g];
    setGroups(next);
    onGroupsChange?.(next);
  }
  function search(v: string) {
    setTyped(v);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setQ(v), 300);
  }
  async function download(format: 'pdf' | 'csv') {
    setBusy(format);
    try { await shareFile(await getTimelineFile(format, filter), `Timeline - ${today}.${format}`); }
    catch { alert('Could not make the file. Try again.'); }
    finally { setBusy(null); }
  }
  async function remove(i: TimelineItem) {
    if (!i.entryId || !confirm('Delete this entry and its files?')) return;
    await deleteTimelineEntry(i.entryId);
    load(true);
  }

  // By day, newest first.
  const days = useMemo(() => {
    const m = new Map<string, TimelineItem[]>();
    for (const i of data?.items ?? []) {
      const d = dayOf(i);
      m.set(d, [...(m.get(d) ?? []), i]);
    }
    return [...m.entries()];
  }, [data]);

  return (
    <div>
      <div className="flex items-center gap-2 flex-wrap">
        {!compact && <h2 className="text-sm font-semibold text-white mr-1">Timeline</h2>}
        <button onClick={() => setEditing('new')} className="btn btn-primary text-sm">+ Log what happened</button>
        <input value={typed} onChange={e => search(e.target.value)} placeholder="Search…" className="input-dark text-sm py-1.5 w-40 sm:w-56" aria-label="Search the timeline" />
        <select value={span} onChange={e => setSpan(e.target.value as Span)} className="input-dark text-sm py-1.5" aria-label="Dates">
          {SPANS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        <span className="flex-1" />
        <button onClick={() => void printPdf(() => getTimelineFile('pdf', filter), 'Timeline.pdf').catch(() => alert('Could not print it. Download the PDF and print that.'))} className="text-xs text-gray-400 hover:text-amber-400">Print</button>
        <button onClick={() => void download('pdf')} disabled={!!busy} className="text-xs text-gray-400 hover:text-amber-400">{busy === 'pdf' ? 'Making…' : 'PDF'}</button>
        <button onClick={() => void download('csv')} disabled={!!busy} className="text-xs text-gray-400 hover:text-amber-400">{busy === 'csv' ? 'Making…' : 'CSV'}</button>
      </div>
      <div className="flex items-center gap-1.5 flex-wrap mt-3">
        <button onClick={() => { setGroups([]); onGroupsChange?.([]); }}
          className={`text-xs px-2.5 py-1 rounded-full border ${groups.length === 0 ? 'border-amber-400 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>All</button>
        {GROUPS.map(g => (
          <button key={g.key} onClick={() => toggle(g.key)}
            className={`text-xs px-2.5 py-1 rounded-full border ${groups.includes(g.key) ? 'border-amber-400 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>{g.label}</button>
        ))}
      </div>

      {error ? <p className="text-sm text-red-400 mt-4">{error}</p>
        : !data ? <p className="text-sm text-gray-500 mt-4">Loading…</p>
        : data.items.length === 0 ? (
          <div className="card p-4 mt-4 text-sm text-gray-400">
            Nothing here{q ? ` matching “${q}”` : ''}{groups.length ? ' of that kind' : ''} {span === 'all' ? 'yet' : 'in these dates'}.
            {' '}Log a call, a text or something a tenant did with <button onClick={() => setEditing('new')} className="text-amber-400 hover:text-amber-300">+ Log what happened</button>.
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {days.map(([day, items]) => (
              <div key={day}>
                <p className="text-xs font-medium text-gray-400 mb-1.5">{fmtDate(day, 'EEEE, MMM d, yyyy')}</p>
                <div className="card divide-y divide-white/5">
                  {items.map(i => <Entry key={i.id} item={i} showWhere={!narrow} onEdit={() => setEditing(i)} onDelete={() => void remove(i)} onFilesChanged={() => load(true)} />)}
                </div>
              </div>
            ))}
            {data.truncated && <p className="text-xs text-gray-500">Showing the newest 2,000. Narrow the dates or search to see the rest.</p>}
          </div>
        )}

      {editing && (
        <TimelineEntryForm entry={editing === 'new' ? null : editing}
          defaults={{ propertyId: scope.propertyId ?? null, leaseId: scope.leaseId ?? null }}
          onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(true); }} />
      )}
    </div>
  );
}

function Entry({ item: i, showWhere, onEdit, onDelete, onFilesChanged }: {
  item: TimelineItem; showWhere: boolean; onEdit: () => void; onDelete: () => void; onFilesChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const long = (i.detail?.length ?? 0) > 220;
  const where = [i.tenants.join(', ') || null, i.property].filter(Boolean).join(' · ');
  return (
    <div className="px-3 py-2.5 flex gap-3 group">
      <span className="mt-1.5 w-2 h-2 rounded-full flex-shrink-0" style={{ background: sourceTone(i) }} />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2 flex-wrap">
          <span className="text-[11px] uppercase tracking-wide text-gray-500">{sourceLabel(i)}</span>
          {timeOf(i) && <span className="text-xs text-gray-500">{timeOf(i)}</span>}
          {i.who && <span className="text-xs text-gray-500">· {i.who}</span>}
        </div>
        <p className="text-sm text-gray-100 mt-0.5">{i.title}</p>
        {i.detail && (
          <p className={`text-xs text-gray-400 mt-0.5 whitespace-pre-wrap ${long && !open ? 'line-clamp-3' : ''}`}>{i.detail}</p>
        )}
        {long && <button onClick={() => setOpen(o => !o)} className="text-xs text-gray-500 hover:text-gray-300">{open ? 'Less' : 'More'}</button>}
        {(i.files?.length ?? 0) > 0 && (
          <div className="flex flex-wrap gap-1.5 mt-1">
            {i.files!.map(f => (
              <span key={f.id} className="text-xs px-1.5 py-0.5 rounded inline-flex items-center gap-1" style={{ background: 'rgba(255,255,255,0.07)' }}>
                <button onClick={() => void openFetched(() => getTimelineFileUrl(i.entryId!, f.id))} className="text-gray-300 hover:text-amber-400 truncate max-w-[200px]">{f.title}</button>
                <button onClick={async () => { if (confirm(`Remove ${f.title}?`)) { await deleteTimelineFile(i.entryId!, f.id); onFilesChanged(); } }}
                  className="text-gray-600 hover:text-red-400" title="Remove">✕</button>
              </span>
            ))}
          </div>
        )}
        <div className="flex items-center gap-3 mt-1 text-xs text-gray-500 flex-wrap">
          {showWhere && where && <span>{where}</span>}
          {i.link && i.source !== 'NOTE' && <Link to={i.link} className="hover:text-amber-400">Open</Link>}
          {i.entryId && <>
            <button onClick={onEdit} className="hover:text-amber-400">Edit</button>
            <button onClick={onDelete} className="hover:text-red-400">Delete</button>
          </>}
        </div>
      </div>
    </div>
  );
}
