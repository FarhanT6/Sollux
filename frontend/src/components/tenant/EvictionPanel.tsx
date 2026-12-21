import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  getEviction, startEviction, setEvictionStep, closeEviction, reopenEviction, addLegalDocument, getLegalDocumentUrl,
  type EvictionView, type EvictionStepView,
} from '../../api/client';
import { LEGAL_STATUS_LABELS } from '../../types';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';
import { openFetched } from '../../lib/native';

const ENDINGS = [
  { key: 'PAID_STAYED', label: 'They paid and stay' },
  { key: 'MOVED_OUT', label: 'They moved out before a lockout' },
  { key: 'SETTLED', label: 'Settled' },
  { key: 'DISMISSED', label: 'Dismissed or dropped' },
] as const;

const toBase64 = (f: File) => new Promise<string>((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
  fr.onerror = () => reject(fr.error);
  fr.readAsDataURL(f);
});

/**
 * An eviction followed from the tenant (backend services/evictions.ts): start one on the lease — a case on Legal with
 * the 3-day notice served as its first step — then each step done on a date (the court and case number when it is
 * filed, a trial set ahead, the judgment's amount), its papers kept by step, and its end: the lockout marks the tenant
 * evicted and ends the lease, or it ends another way (paid and stayed, moved out, settled, dismissed). Its papers are on
 * the property's Documents tab and its steps on the timeline too.
 */
export default function EvictionPanel({ leaseId, compact = false, collapsible = false, onLegal = false }: {
  leaseId: string; compact?: boolean;
  /** Shown inside the case on Legal: no link back to it. */
  onLegal?: boolean;
  /** On a lease card: a case shows under an "Eviction" heading that folds; with none, only "Eviction…" (an active lease). */
  collapsible?: boolean;
}) {
  const [e, setE] = useState<EvictionView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [ending, setEnding] = useState(false);
  const [shown, setShown] = useState<boolean | null>(null);
  const load = () => getEviction(leaseId).then(setE).catch(x => setErr(describeApiError(x, 'Could not load the eviction.')));
  useEffect(() => { void load(); }, [leaseId]); // eslint-disable-line react-hooks/exhaustive-deps
  useDataRefresh(() => { void load(); });

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setErr(null);
    try { await fn(); await load(); }
    catch (x) { setErr(describeApiError(x, 'That did not go through.')); }
    finally { setBusy(false); }
  }

  if (!e) return collapsible ? null : err ? <p className="text-xs text-red-400">{err}</p> : <p className="text-xs text-gray-600">Loading…</p>;
  if (collapsible) {
    const open = shown ?? !!e.matter;
    if (!e.matter && e.lease.status !== 'ACTIVE') return null;
    if (!open) return (
      <button type="button" onClick={() => setShown(true)} className="mt-3 text-xs text-gray-500 hover:text-gray-300">
        {e.matter ? `Eviction · ${LEGAL_STATUS_LABELS[e.matter.status] ?? e.matter.status} ▸` : 'Eviction…'}
      </button>
    );
    return (
      <div className="mt-3 rounded-lg p-3" style={{ border: '1px solid rgba(239,68,68,0.25)' }}>
        <button type="button" onClick={() => setShown(false)} className="text-xs font-medium text-red-300 hover:text-red-200 mb-2">Eviction ▾</button>
        <EvictionPanel leaseId={leaseId} compact={compact} />
      </div>
    );
  }
  const who = e.lease.tenants.join(' & ') || 'the tenant';

  if (!e.matter || !e.progress) {
    const notice = e.notices[0];
    return (
      <div className="text-xs space-y-2">
        <p className="text-gray-400">No eviction on this lease.{e.lease.backRent > 0.005 ? <> Back rent: <span className="text-red-400">{fmtMoney(e.lease.backRent)}</span>.</> : null}</p>
        <p className="text-gray-500">
          Starting one opens a case for {who} on Legal: each step (notice, filing, service, trial, judgment, writ, lockout) is kept here with its date and papers, and the lockout marks them evicted and ends the lease.
          {notice ? ` The 3-day notice served ${fmtDate(notice.date)} (${fmtMoney(notice.totalDue)}) is its first step.` : ' Serve the 3-day notice first (3-day notice… on their rent row), or add it as the first step.'}
        </p>
        <button type="button" disabled={busy} onClick={() => { if (confirm(`Start an eviction for ${who}?`)) void act(() => startEviction(leaseId)); }} className="rounded px-3 py-1 text-xs font-medium text-white disabled:opacity-50" style={{ background: '#b91c1c' }}>
          {busy ? 'Starting…' : 'Start an eviction'}
        </button>
        {err && <p className="text-red-400">{err}</p>}
      </div>
    );
  }

  const m = e.matter, p = e.progress;
  const closed = ['CLOSED', 'DISMISSED', 'SETTLED'].includes(m.status) && !p.evicted;
  const docsFor = (step: string | null) => e.documents.filter(d => d.step === step);
  const lockout = p.steps.find(s => s.key === 'LOCKOUT');
  const owed = m.judgmentAmount != null ? Math.max(0, m.judgmentAmount - (m.amountCollected ?? 0)) : null;

  return (
    <div className="text-xs space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-gray-200 font-medium">{m.title}</p>
          <p className="text-gray-500">
            <span className="text-amber-300">{LEGAL_STATUS_LABELS[m.status] ?? m.status}</span>
            {m.caseNumber ? ` · case ${m.caseNumber}` : ''}{m.court ? ` · ${m.court}` : ''}{m.filedDate ? ` · filed ${fmtDate(m.filedDate)}` : ''}
            {m.nextHearingDate ? <> · <span className="text-white">hearing {fmtDate(m.nextHearingDate)}</span></> : null}
          </p>
          <p className="text-gray-500">
            Back rent {fmtMoney(e.lease.backRent)}{m.judgmentAmount != null ? ` · judgment ${fmtMoney(m.judgmentAmount)}${owed != null && m.amountCollected ? `, ${fmtMoney(m.amountCollected)} collected` : ''}` : ''}
            {e.costs && e.costs.total > 0 ? ` · costs so far ${fmtMoney(e.costs.total)}` : ''}
          </p>
        </div>
        {onLegal
          ? <Link to={`/tenants/ledger/${leaseId}`} className="text-gray-400 hover:text-amber-400 whitespace-nowrap">Rent ledger →</Link>
          : <Link to={`/portfolio/${e.lease.propertyId}?tab=Legal`} className="text-amber-400 hover:text-amber-300 whitespace-nowrap" title="Attorney, court details, fees and every event">Open on Legal →</Link>}
      </div>

      {p.evicted && (
        <p className="rounded px-2.5 py-1.5 text-red-300" style={{ background: 'rgba(239,68,68,0.10)' }}>
          {e.lease.endReason === 'EVICTED'
            ? <>Evicted{e.lease.endDate ? ` on ${fmtDate(e.lease.endDate)}` : ''} — the lease ended that day.</>
            : <>The lockout is recorded{lockout?.date ? ` (${fmtDate(lockout.date)})` : ''} but the lease is still {e.lease.status.toLowerCase()}: Edit the lockout and Save to mark them evicted.</>}
          {owed && owed > 0.005 ? ` ${fmtMoney(owed)} of the judgment is still owed.` : ''}
        </p>
      )}
      {closed && (
        <p className="rounded px-2.5 py-1.5 text-gray-300" style={{ background: 'rgba(255,255,255,0.05)' }}>
          Ended{m.closedDate ? ` ${fmtDate(m.closedDate)}` : ''}: {m.outcome ?? LEGAL_STATUS_LABELS[m.status]}.{' '}
          <button type="button" disabled={busy} onClick={() => void act(() => reopenEviction(m.id))} className="text-amber-400 hover:text-amber-300">Reopen</button>
        </p>
      )}

      <ol className="space-y-1.5">
        {p.steps.map(s => (
          <li key={s.key} className="rounded-lg px-2.5 py-1.5" style={{ background: s.key === p.next && !closed ? 'rgba(245,166,35,0.07)' : 'rgba(255,255,255,0.025)' }}>
            <div className="flex flex-wrap items-center gap-x-2">
              <span className={s.done ? 'text-emerald-400' : s.scheduled ? 'text-amber-300' : 'text-gray-600'}>{s.done ? '✓' : s.scheduled ? '◷' : '○'}</span>
              <span className={s.done ? 'text-gray-200' : 'text-gray-400'}>{s.label}</span>
              {s.date && <span className="text-gray-500">{s.done ? fmtDate(s.date) : `set for ${fmtDate(s.date)}`}</span>}
              {s.key === p.next && !closed && <span className="text-[10px] text-amber-400">next</span>}
              <span className="flex-1" />
              {!closed && editing !== s.key && (
                <button type="button" onClick={() => setEditing(s.key)} className="text-amber-400 hover:text-amber-300">{s.date ? 'Edit' : s.key === 'HEARING' ? 'Set or done…' : 'Done…'}</button>
              )}
            </div>
            {(s.notes || s.outcome) && editing !== s.key && <p className="text-gray-500 mt-0.5">{[s.outcome, s.notes].filter(Boolean).join(' · ')}</p>}
            {docsFor(s.key).map(d => (
              <button key={d.id} type="button" onClick={() => void openFetched(() => getLegalDocumentUrl(m.id, d.id).then(r => r.url))} className="block text-sky-300 hover:underline mt-0.5">📄 {d.title}</button>
            ))}
            {s.key === 'NOTICE' && e.notices.map(n => (
              <Link key={n.id} to={`/notices/${n.id}`} className="block text-sky-300 hover:underline mt-0.5">📄 3-day notice served {fmtDate(n.date)} · {fmtMoney(n.totalDue)}</Link>
            ))}
            {editing === s.key && (
              <StepForm step={s} matterId={m.id} court={m.court} caseNumber={m.caseNumber} judgment={m.judgmentAmount} collected={m.amountCollected}
                onDone={() => { setEditing(null); void load(); }} onCancel={() => setEditing(null)} />
            )}
          </li>
        ))}
      </ol>

      <Papers view={e} onAdded={() => void load()} />
      {docsFor(null).length > 0 && (
        <div>{docsFor(null).map(d => (
          <button key={d.id} type="button" onClick={() => void openFetched(() => getLegalDocumentUrl(m.id, d.id).then(r => r.url))} className="block text-sky-300 hover:underline">📄 {d.title}</button>
        ))}</div>
      )}

      {!closed && !p.evicted && (
        ending ? <EndForm matterId={m.id} onDone={() => { setEnding(false); void load(); }} onCancel={() => setEnding(false)} />
          : <button type="button" onClick={() => setEnding(true)} className="text-gray-400 hover:text-amber-400">Ended another way…</button>
      )}
      {err && <p className="text-red-400">{err}</p>}
      {!compact && <p className="text-[11px] text-gray-600">Dates and deadlines are yours or your attorney's to enter — Sollux does not work out court deadlines.</p>}
    </div>
  );
}

function StepForm({ step, matterId, court, caseNumber, judgment, collected, onDone, onCancel }: {
  step: EvictionStepView; matterId: string; court: string | null; caseNumber: string | null; judgment: number | null; collected: number | null;
  onDone: () => void; onCancel: () => void;
}) {
  const [date, setDate] = useState(step.date ?? todayISO());
  const [notes, setNotes] = useState(step.notes ?? '');
  const [courtV, setCourt] = useState(court ?? '');
  const [caseV, setCase] = useState(caseNumber ?? '');
  const [amount, setAmount] = useState(step.key === 'JUDGMENT' ? String(judgment ?? '') : step.key === 'COLLECTED' ? String(collected ?? '') : '');
  const [answered, setAnswered] = useState(step.outcome ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ahead = date > todayISO();
  async function save(clear = false) {
    if (!clear && !date) { setErr('Give the date.'); return; }
    if (clear && !confirm(`Clear “${step.label}”?${step.key === 'LOCKOUT' ? ' The lease goes back to how it was before the eviction ended it.' : ''}`)) return;
    setBusy(true); setErr(null);
    try {
      await setEvictionStep(matterId, step.key, clear ? { date: '', clear: true } : {
        date, notes: notes || null, outcome: step.key === 'ANSWER' ? answered || null : null,
        ...(step.key === 'FILED' ? { court: courtV || null, caseNumber: caseV || null } : {}),
        ...((step.key === 'JUDGMENT' || step.key === 'COLLECTED') && amount !== '' ? { amount: parseFloat(amount) } : {}),
      });
      onDone();
    } catch (x) { setErr(describeApiError(x, 'Could not save the step.')); setBusy(false); }
  }
  const input = 'input-dark text-xs py-1 px-1.5';
  return (
    <div className="mt-1.5 space-y-1.5">
      <p className="text-gray-500">{step.hint}</p>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1 text-gray-400">{step.key === 'HEARING' ? 'Date' : 'Done on'} <input type="date" value={date} onChange={x => setDate(x.target.value)} className={`${input} w-36`} /></label>
        {step.key === 'FILED' && <>
          <input value={courtV} onChange={x => setCourt(x.target.value)} placeholder="Court" className={`${input} w-48`} />
          <input value={caseV} onChange={x => setCase(x.target.value)} placeholder="Case number" className={`${input} w-32`} />
        </>}
        {step.key === 'ANSWER' && (
          <select value={answered} onChange={x => setAnswered(x.target.value)} className={input}>
            <option value="">What happened?</option>
            <option value="Answer filed — trial to be set">Answer filed</option>
            <option value="No answer — default requested">No answer (default)</option>
          </select>
        )}
        {(step.key === 'JUDGMENT' || step.key === 'COLLECTED') && (
          <label className="flex items-center gap-1 text-gray-400">{step.key === 'JUDGMENT' ? 'Money judgment $' : 'Collected $'}
            <input type="number" min={0} step="0.01" value={amount} onChange={x => setAmount(x.target.value)} className={`${input} w-28`} placeholder="none" /></label>
        )}
      </div>
      <input value={notes} onChange={x => setNotes(x.target.value)} placeholder="Notes (how it was served, what the judge said…)" className={`${input} w-full`} />
      {step.key === 'LOCKOUT' && !ahead && <p className="text-amber-300">Saving this marks the tenant evicted and ends the lease on that day.</p>}
      {ahead && <p className="text-gray-500">A date ahead is kept as set, not done.</p>}
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={busy} className="text-gray-500 hover:text-gray-300">Cancel</button>
        {step.date && <button type="button" onClick={() => void save(true)} disabled={busy} className="text-red-400 hover:text-red-300">Clear</button>}
        {err && <span className="text-red-400">{err}</span>}
      </div>
    </div>
  );
}

/** Papers for the eviction (the complaint, proof of service, the judgment, the writ…), each kept with its step. */
function Papers({ view, onAdded }: { view: EvictionView; onAdded: () => void }) {
  const steps = view.progress!.steps;
  const [step, setStep] = useState<string>(view.progress!.next ?? view.progress!.lastDone ?? 'NOTICE');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true); setErr(null);
    try {
      for (const f of Array.from(files)) {
        const label = steps.find(s => s.key === step)?.label ?? 'Eviction';
        await addLegalDocument(view.matter!.id, { fileData: await toBase64(f), filename: f.name, category: step === 'NOTICE' || step === 'NOTICE_EXPIRED' ? 'LEGAL' : 'COURT_FILING', title: `${label} — ${f.name}`.slice(0, 190), notes: `step:${step}` });
      }
      onAdded();
    } catch (x) { setErr(describeApiError(x, 'Could not add the file.')); }
    finally { setBusy(false); }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-gray-400">Add papers for</span>
      <select value={step} onChange={x => setStep(x.target.value)} className="input-dark text-xs py-1 px-1.5">
        {steps.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select>
      <label className="text-amber-400 hover:text-amber-300 cursor-pointer">
        {busy ? 'Adding…' : 'Choose files…'}
        <input type="file" multiple accept="application/pdf,image/*" className="hidden" disabled={busy} onChange={x => { void upload(x.target.files); x.target.value = ''; }} />
      </label>
      {err && <span className="text-red-400">{err}</span>}
    </div>
  );
}

function EndForm({ matterId, onDone, onCancel }: { matterId: string; onDone: () => void; onCancel: () => void }) {
  const [how, setHow] = useState<(typeof ENDINGS)[number]['key']>('PAID_STAYED');
  const [date, setDate] = useState(todayISO());
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function save() {
    setBusy(true); setErr(null);
    try { await closeEviction(matterId, how, date, notes || null); onDone(); }
    catch (x) { setErr(describeApiError(x, 'Could not end it.')); setBusy(false); }
  }
  const input = 'input-dark text-xs py-1 px-1.5';
  return (
    <div className="space-y-1.5 rounded-lg p-2.5" style={{ background: 'rgba(255,255,255,0.03)' }}>
      <div className="flex flex-wrap items-center gap-2">
        <select value={how} onChange={x => setHow(x.target.value as typeof how)} className={input}>{ENDINGS.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}</select>
        <input type="date" value={date} onChange={x => setDate(x.target.value)} className={`${input} w-36`} />
        <input value={notes} onChange={x => setNotes(x.target.value)} placeholder="Notes" className={`${input} flex-1 min-w-[140px]`} />
      </div>
      {how === 'MOVED_OUT' && <p className="text-gray-500">The lease ends that day; back rent stays owed.</p>}
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Saving…' : 'End the eviction'}</button>
        <button type="button" onClick={onCancel} disabled={busy} className="text-gray-500 hover:text-gray-300">Cancel</button>
        {err && <span className="text-red-400">{err}</span>}
      </div>
    </div>
  );
}
