/**
 * A to-do list (routes/todos.ts): every property's on the To do page, one property's on its page, one
 * account's on its page. Those waiting on the owner come first — Sollux could not confirm them from its
 * records (an email says done, or the date passed): Yes, done / No, still to do. Then what is open, by
 * priority and date, each saying where it came from (the email, with a link to it; Sollux's records; the
 * owner), how Sollux will know it is done, and the page that holds what it is about. Then what is done and
 * what showed it.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { getTodos, actOnTodo, removeTodo, addTodoDocument, getTodoDocumentUrl, type Todo, type TodoCounts } from '../../api/client';
import { handOffFiles } from '../../lib/fileHandoff';
import { openFetched } from '../../lib/native';
import { useDataRefresh } from '../../lib/dataChanged';
import { fmtDate } from '../../lib/date';
import { toast } from '../../lib/toast';
import { describeApiError } from '../../lib/apiError';
import { scrollIntoRoot } from '../../lib/scrollIntoRoot';
import TodoForm, { CATEGORY_LABEL } from './TodoForm';

type Filter = 'open' | 'done' | 'all';

/** The page that holds what the to-do is about, and its name. */
export function todoLink(t: Todo): { to: string; label: string } | null {
  const pid = t.propertyId;
  if (t.repairId) return { to: `/repairs/${t.repairId}`, label: 'Open the repair' };
  if (t.utilityAccountId && pid) return { to: `/properties/${pid}/utilities/${t.utilityAccountId}`, label: `Open ${t.accountName ?? 'the account'}` };
  if (t.loanId) return { to: `/loans/${t.loanId}`, label: `Open ${t.loanName ?? 'the loan'}` };
  if (t.leaseId && pid) return { to: `/portfolio/${pid}?tab=Tenants`, label: `Open ${t.leaseName ? `unit ${t.leaseName}` : 'the lease'}` };
  if (t.policyId && pid) return { to: `/portfolio/${pid}?tab=Insurance`, label: 'Open the policy' };
  if (t.taxAssessmentId && pid) return { to: `/portfolio/${pid}?tab=Tax`, label: `Open the ${t.taxYear ?? ''} tax year`.replace('  ', ' ') };
  return null;
}

const SOURCE_WORDS = { SOLLUX: "From Sollux's records", OWNER: 'Added by you', EMAIL: 'From an email' } as const;

const toBase64 = (f: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
  r.onerror = () => reject(r.error);
  r.readAsDataURL(f);
});

/**
 * Marking a to-do done: a note of what settled it, and the paper that shows it if there is one (a receipt, a
 * confirmation, the new bill, the letter). Kept with the to-do, or read: handed to Add, which reads it and files what
 * it shows where it belongs (a bill on its account, its payment), and marks the to-do done once it is filed — so
 * nothing is typed in by hand.
 */
function DoneWith({ t, onClose, onChanged }: { t: Todo; onClose: () => void; onChanged: () => void }) {
  const [note, setNote] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const navigate = useNavigate();
  async function done(withFile: boolean) {
    setBusy(withFile ? 'keep' : 'done');
    try {
      if (withFile && file) await addTodoDocument(t.id, await toBase64(file), file.name);
      await actOnTodo(t.id, 'done', note.trim() || (withFile && file ? `Done — ${file.name} kept with it` : null));
      toast('Done');
      onChanged(); onClose();
    } catch (e) { toast(describeApiError(e, 'Could not mark it done.'), 'error'); }
    finally { setBusy(null); }
  }
  async function read() {
    if (!file) return;
    setBusy('read');
    try {
      // The paper stays with the to-do too, whatever the reader makes of it.
      await addTodoDocument(t.id, await toBase64(file), file.name);
      handOffFiles([file], { todoId: t.id, todoTitle: t.title, accountId: t.utilityAccountId });
      navigate('/import');
    } catch (e) { toast(describeApiError(e, 'Could not keep the file.'), 'error'); setBusy(null); }
  }
  return (
    <div className="mt-2 rounded-md px-3 py-2 space-y-2" style={{ background: 'rgba(255,255,255,0.04)' }}>
      <input value={note} onChange={e => setNote(e.target.value)} placeholder="What settled it (optional) — paid by check #1042, renewed online…" className="input-dark text-xs w-full" />
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label className="text-amber-400 hover:text-amber-300 cursor-pointer">
          {file ? `📄 ${file.name}` : 'Attach a document (receipt, confirmation, bill, letter)…'}
          <input type="file" accept="application/pdf,image/*" className="hidden" onChange={e => { setFile(e.target.files?.[0] ?? null); e.target.value = ''; }} />
        </label>
        {file && <button onClick={() => setFile(null)} className="text-gray-500 hover:text-gray-300">Remove</button>}
      </div>
      {file && <p className="text-[11px] text-gray-500">Read it: Sollux reads the document and files what it shows where it belongs — a bill on {t.accountName ?? 'its account'}, the payment it records — and marks this done once it is filed. Or just keep it with the to-do.</p>}
      <div className="flex flex-wrap gap-2">
        {file ? (
          <>
            <button onClick={() => void read()} disabled={!!busy} className="btn btn-primary text-xs">{busy === 'read' ? 'Opening…' : 'Read it and file what it shows'}</button>
            <button onClick={() => void done(true)} disabled={!!busy} className="btn text-xs">{busy === 'keep' ? 'Saving…' : 'Keep it with the to-do · done'}</button>
          </>
        ) : (
          <button onClick={() => void done(false)} disabled={!!busy} className="btn btn-primary text-xs">{busy === 'done' ? 'Saving…' : 'Mark done'}</button>
        )}
        <button onClick={onClose} disabled={!!busy} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
      </div>
    </div>
  );
}

function TodoRow({ t, showProperty, focused, onChanged, onEdit }: { t: Todo; showProperty: boolean; focused: boolean; onChanged: () => void; onEdit: (t: Todo) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => { if (focused) scrollIntoRoot(ref.current, 'center'); }, [focused]);
  const act = async (action: 'done' | 'approve' | 'deny' | 'dismiss' | 'reopen') => {
    setBusy(action);
    try {
      await actOnTodo(t.id, action);
      toast(action === 'deny' ? 'Kept on the list' : action === 'dismiss' ? 'Dismissed' : action === 'reopen' ? 'Back on the list' : 'Done');
      onChanged();
    } catch (e) { toast(describeApiError(e, 'Could not update the to-do.'), 'error'); }
    finally { setBusy(null); }
  };
  const remove = async () => {
    if (!window.confirm(t.source === 'OWNER' ? 'Delete this to-do?' : 'Dismiss this to-do? Sollux will not add it again.')) return;
    try { await removeTodo(t.id); onChanged(); } catch (e) { toast(describeApiError(e, 'Could not remove it.'), 'error'); }
  };
  const link = todoLink(t);
  const open = t.status === 'OPEN' || t.status === 'REVIEW';
  return (
    <li ref={ref} className={`rounded-lg px-3 py-3 ${focused ? 'ring-1 ring-amber-500/60' : ''}`} style={{ background: 'rgba(255,255,255,0.03)' }}>
      <div className="flex items-start gap-3">
        {open ? (
          <button onClick={() => setClosing(c => !c)} disabled={!!busy} title="Mark done (with a note or a document if you have one)"
            className={`mt-0.5 h-5 w-5 flex-shrink-0 rounded-full border hover:border-amber-400 hover:bg-amber-500/10 ${closing ? 'border-amber-400' : 'border-gray-500'}`} aria-label="Mark done" />
        ) : (
          <span className={`mt-0.5 h-5 w-5 flex-shrink-0 rounded-full flex items-center justify-center text-[11px] ${t.status === 'DONE' ? 'bg-emerald-500/20 text-emerald-300' : 'bg-white/5 text-gray-500'}`}>{t.status === 'DONE' ? '✓' : '–'}</span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className={`text-sm ${t.status === 'DONE' || t.status === 'DISMISSED' ? 'text-gray-500 line-through' : 'text-gray-100'}`}>{t.title}</span>
            {t.priority === 'HIGH' && open && <span className="pill pill-red text-[10px]">High</span>}
            {t.overdue && <span className="text-[11px] text-red-400">Overdue</span>}
          </div>
          <p className="text-[11px] text-gray-500 mt-0.5">
            {[
              showProperty ? (t.propertyName ?? 'No property') : null,
              CATEGORY_LABEL[t.category],
              t.dueDate ? `${t.overdue ? 'was due' : 'due'} ${fmtDate(t.dueDate.slice(0, 10))}` : null,
              SOURCE_WORDS[t.source],
            ].filter(Boolean).join(' · ')}
          </p>
          {t.detail && <p className="text-xs text-gray-400 mt-1 whitespace-pre-line">{t.detail}</p>}
          {t.source === 'EMAIL' && (t.sourceSubject || t.sourceFrom) && (
            <p className="text-[11px] text-gray-500 mt-1">
              ✉ {t.sourceSubject ? `"${t.sourceSubject}"` : ''}{t.sourceFrom ? ` — ${t.sourceFrom.replace(/<.*>/, '').trim() || t.sourceFrom}` : ''}{t.sourceAt ? `, ${fmtDate(t.sourceAt.slice(0, 10))}` : ''}
              {t.sourceUrl && <> · <a href={t.sourceUrl} target="_blank" rel="noreferrer" className="text-amber-400 hover:underline">Open the email</a></>}
            </p>
          )}
          {open && t.checkWords && <p className="text-[11px] text-gray-500 mt-1">↻ {t.checkWords}</p>}
          {open && !t.checkWords && <p className="text-[11px] text-gray-600 mt-1">Sollux can't check this one — mark it done when it is.</p>}
          {t.status === 'REVIEW' && (
            <div className="mt-2 rounded-md px-3 py-2" style={{ background: 'rgba(245,166,35,0.08)' }}>
              <p className="text-xs text-amber-200">{t.reviewReason ?? 'Is it done?'}</p>
              {t.reviewEvidence && t.reviewEvidence !== 'due date passed' && <p className="text-[11px] text-gray-400 mt-0.5">{t.reviewEvidence}</p>}
              <div className="flex gap-2 mt-2">
                <button onClick={() => void act('approve')} disabled={!!busy} className="btn btn-primary text-xs">{busy === 'approve' ? '…' : 'Yes, it’s done'}</button>
                <button onClick={() => void act('deny')} disabled={!!busy} className="btn text-xs">{busy === 'deny' ? '…' : 'No, still to do'}</button>
              </div>
            </div>
          )}
          {closing && open && <DoneWith t={t} onClose={() => setClosing(false)} onChanged={onChanged} />}
          {(t.documents?.length ?? 0) > 0 && (
            <div className="flex flex-wrap gap-x-3 mt-1">
              {t.documents!.map(d => (
                <button key={d.id} onClick={() => void openFetched(() => getTodoDocumentUrl(t.id, d.id))} className="text-[11px] text-sky-300 hover:underline">📄 {d.title}</button>
              ))}
            </div>
          )}
          {t.status === 'DONE' && (
            <p className="text-[11px] text-emerald-300/80 mt-1">
              Done {t.doneAt ? fmtDate(t.doneAt.slice(0, 10)) : ''}{t.doneBy === 'SOLLUX' ? ' — Sollux saw it in your records' : ''}{t.doneNote ? `: ${t.doneNote}` : ''}
            </p>
          )}
          <div className="flex flex-wrap gap-x-3 gap-y-1 mt-1.5 text-[11px]">
            {link && <Link to={link.to} className="text-amber-400 hover:underline">{link.label} →</Link>}
            {showProperty && t.propertyId && <Link to={`/portfolio/${t.propertyId}?tab=To do`} className="text-gray-400 hover:text-gray-200">Property's to-dos</Link>}
            {open && <button onClick={() => onEdit(t)} className="text-gray-400 hover:text-gray-200">Edit</button>}
            {(t.status === 'DONE' || t.status === 'DISMISSED') && <button onClick={() => void act('reopen')} className="text-gray-400 hover:text-gray-200">Reopen</button>}
            {t.status !== 'DISMISSED' && <button onClick={() => void remove()} className="text-gray-500 hover:text-red-300">{t.source === 'OWNER' ? 'Delete' : 'Dismiss'}</button>}
          </div>
        </div>
      </div>
    </li>
  );
}

export default function TodoList({ propertyId, accountId, showProperty = false, compact = false, title, collapseKey }: {
  propertyId?: string; accountId?: string;
  /** Every property's list: each row names its property. */
  showProperty?: boolean;
  /** On an account page: no filter; open ones, and the last few done with how they were settled behind "Done". */
  compact?: boolean;
  title?: string;
  /** Minimize / expand, remembered on this device under this key. */
  collapseKey?: string;
}) {
  const [collapsed, setCollapsed] = useState<boolean>(() => { try { return !!collapseKey && localStorage.getItem(collapseKey) === '1'; } catch { return false; } });
  const toggleCollapsed = () => setCollapsed(c => { const next = !c; try { if (collapseKey) localStorage.setItem(collapseKey, next ? '1' : '0'); } catch { /* private window */ } return next; });
  const [showDone, setShowDone] = useState(false);
  const [params] = useSearchParams();
  const focus = params.get('focus');
  const [filter, setFilter] = useState<Filter>(params.get('status') === 'done' ? 'done' : 'open');
  const [todos, setTodos] = useState<Todo[] | null>(null);
  const [counts, setCounts] = useState<TodoCounts | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [editing, setEditing] = useState<Todo | 'new' | null>(null);
  const [propFilter, setPropFilter] = useState<string>('');

  const wasOpen = useRef(new Set<string>());
  const load = () => getTodos({ propertyId, accountId, status: compact ? 'all' : filter === 'open' ? 'open' : filter === 'done' ? 'done' : 'all' })
    .then(r => {
      // One open here that Sollux has since seen done (its payment just logged): say so as it leaves the list.
      for (const t of r.todos) if (t.status === 'DONE' && t.doneBy === 'SOLLUX' && wasOpen.current.has(t.id)) toast(`Checked off “${t.title}”${t.doneNote ? `. ${t.doneNote}` : ''}.`);
      wasOpen.current = new Set(r.todos.filter(t => t.status === 'OPEN' || t.status === 'REVIEW').map(t => t.id));
      setTodos(r.todos); setCounts(r.counts); setErr(null);
    })
    .catch(e => setErr(describeApiError(e, "Couldn't load the to-dos.")));
  useEffect(() => { void load(); }, [propertyId, accountId, filter]); // eslint-disable-line react-hooks/exhaustive-deps
  useDataRefresh(load);

  // One whose check the records already meet is closed as it is added: say so, rather than have it vanish.
  const saved = (t: Todo) => {
    wasOpen.current.delete(t.id);
    if (t.status === 'DONE') toast(`Sollux already sees it done${t.doneNote ? `: ${t.doneNote}` : ''} — it is under Done.`);
    void load();
  };
  const shown = useMemo(() => (todos ?? []).filter(t => !propFilter || (propFilter === 'none' ? !t.propertyId : t.propertyId === propFilter)), [todos, propFilter]);
  // Done ones newest first: on an account page the last few, each with how it was settled (its note and paper).
  const done = shown.filter(t => t.status === 'DONE').sort((a, b) => String(b.doneAt ?? '').localeCompare(String(a.doneAt ?? '')));
  const groups = [
    { key: 'REVIEW', title: 'Waiting on your word', items: shown.filter(t => t.status === 'REVIEW') },
    { key: 'OPEN', title: 'To do', items: shown.filter(t => t.status === 'OPEN') },
    { key: 'DONE', title: 'Done', items: compact ? (showDone ? done.slice(0, 10) : []) : done.slice(0, 30) },
    { key: 'DISMISSED', title: 'Dismissed', items: compact ? [] : shown.filter(t => t.status === 'DISMISSED').slice(0, 30) },
  ].filter(g => g.items.length);
  const openCount = shown.filter(t => t.status === 'OPEN' || t.status === 'REVIEW').length;
  // On a property's or an account's page the counts are that list's own, not every property's.
  const shownCounts = useMemo<TodoCounts | null>(() => {
    if (!propertyId && !accountId) return counts;
    if (!todos || filter === 'done') return null;
    return { open: todos.filter(t => t.status === 'OPEN').length, review: todos.filter(t => t.status === 'REVIEW').length, overdue: todos.filter(t => t.status === 'OPEN' && t.overdue).length };
  }, [counts, todos, propertyId, accountId, filter]);
  const properties = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of todos ?? []) if (t.propertyId) m.set(t.propertyId, t.propertyName ?? 'Property');
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [todos]);

  if (compact && todos && !openCount) return (
    <div className="card p-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-white">{title ?? 'To do'}</p>
        <button onClick={() => setEditing('new')} className="text-xs text-amber-400 hover:underline">+ Add a to-do</button>
      </div>
      <p className="text-xs text-gray-500 mt-1">Nothing to do here.{done.length ? <> <button onClick={() => setShowDone(v => !v)} className="text-gray-400 hover:text-gray-200 underline">{showDone ? 'Hide' : 'Show'} done ({done.length})</button></> : null}</p>
      {showDone && <ul className="space-y-2 mt-2">{done.slice(0, 10).map(t => <TodoRow key={t.id} t={t} showProperty={showProperty} focused={focus === t.id} onChanged={() => void load()} onEdit={setEditing} />)}</ul>}
      {editing && <TodoForm todo={editing === 'new' ? null : editing} propertyId={propertyId} accountId={accountId} onClose={() => setEditing(null)} onSaved={saved} />}
    </div>
  );

  return (
    <div className={compact ? 'card p-4' : ''}>
      <div className="flex flex-wrap items-center gap-2 mb-3">
        <p className="text-sm font-semibold text-white mr-auto">
          {collapseKey && (
            <button onClick={toggleCollapsed} className="mr-1.5 text-gray-400 hover:text-white" aria-expanded={!collapsed} title={collapsed ? 'Expand' : 'Minimize'}>{collapsed ? '▸' : '▾'}</button>
          )}
          {title ?? 'To do'}
          {compact && collapsed && todos ? <span className="ml-2 text-xs font-normal text-gray-400">{openCount} open{shownCounts?.review ? ` · ${shownCounts.review} waiting on you` : ''}</span> : null}
          {shownCounts && !compact && (shownCounts.review || shownCounts.overdue) ? (
            <span className="ml-2 text-xs font-normal text-amber-300">{[shownCounts.review ? `${shownCounts.review} waiting on you` : null, shownCounts.overdue ? `${shownCounts.overdue} overdue` : null].filter(Boolean).join(' · ')}</span>
          ) : null}
        </p>
        {!compact && (
          <div className="flex rounded-lg overflow-hidden text-xs" style={{ border: '1px solid rgba(255,255,255,0.1)' }}>
            {(['open', 'done', 'all'] as Filter[]).map(f => (
              <button key={f} onClick={() => setFilter(f)} className={`px-3 py-1.5 ${filter === f ? 'bg-amber-500/15 text-amber-300' : 'text-gray-400 hover:text-gray-200'}`}>
                {f === 'open' ? 'Open' : f === 'done' ? 'Done' : 'All'}
              </button>
            ))}
          </div>
        )}
        {showProperty && properties.length > 1 && (
          <select className="input-dark text-xs" value={propFilter} onChange={e => setPropFilter(e.target.value)}>
            <option value="">Every property</option>
            {properties.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            <option value="none">No property</option>
          </select>
        )}
        <button onClick={() => setEditing('new')} className="btn btn-primary text-xs">+ Add a to-do</button>
      </div>
      {!(compact && collapsed) && <>
      {err && <p className="text-xs text-red-400 mb-2">{err} <button onClick={() => void load()} className="underline">Try again</button></p>}
      {!todos && !err && <p className="text-xs text-gray-500">Loading…</p>}
      {todos && !groups.length && (
        <p className="text-xs text-gray-500">
          {filter === 'done' ? 'Nothing done yet.' : 'Nothing to do. Sollux adds to-dos from your emails and its records — a shut-off notice, a tax installment coming due, a renewal, a lease ending, a repair, a bill past due — and you can add your own.'}
        </p>
      )}
      <div className="space-y-4">
        {groups.map(g => (
          <div key={g.key}>
            {(groups.length > 1 || g.key !== 'OPEN') && <p className={`text-[11px] uppercase tracking-wide mb-1.5 ${g.key === 'REVIEW' ? 'text-amber-300' : 'text-gray-500'}`}>{g.title} · {g.items.length}</p>}
            <ul className="space-y-2">
              {g.items.map(t => <TodoRow key={t.id} t={t} showProperty={showProperty} focused={focus === t.id} onChanged={() => void load()} onEdit={setEditing} />)}
            </ul>
          </div>
        ))}
      </div>
      {compact && done.length > 0 && (
        <button onClick={() => setShowDone(v => !v)} className="text-[11px] text-gray-400 hover:text-gray-200 mt-3">{showDone ? 'Hide done' : `Show done (${done.length}) — with how each was settled`}</button>
      )}
      </>}
      {editing && <TodoForm todo={editing === 'new' ? null : editing} propertyId={propertyId} accountId={accountId} onClose={() => setEditing(null)} onSaved={saved} />}
    </div>
  );
}
