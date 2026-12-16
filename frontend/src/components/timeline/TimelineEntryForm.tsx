import { useEffect, useState } from 'react';
import { Modal } from '../ui';
import { type PickableLease } from '../ui/LeasePicker';
import SearchSelect from '../ui/SearchSelect';
import { addTimelineEntry, updateTimelineEntry, addTimelineFile, getLeases, getProperties } from '../../api/client';
import { NOTE_KINDS, WHO, formWhen, whenOfForm, type TimelineItem } from '../../lib/timeline';
import { todayISO } from '../../lib/date';

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(String(e.target!.result).split(',')[1] ?? '');
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * Log what happened — a call, a text, something a tenant did or said, a promise to pay, a visit — or change an entry
 * logged before. About a tenant (their lease sets the property) or just a property; when it happened (a time of day
 * when it matters); who said or did it; photos and screenshots attached.
 */
export default function TimelineEntryForm({ entry, defaults, onClose, onSaved }: {
  /** An entry to change (a note from the list); else a new one. */
  entry?: TimelineItem | null;
  defaults?: { propertyId?: string | null; leaseId?: string | null; kind?: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const start = entry ? formWhen(entry) : { date: todayISO(), time: '' };
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [leaseId, setLeaseId] = useState(entry?.leaseId ?? defaults?.leaseId ?? '');
  const [propertyId, setPropertyId] = useState(entry?.propertyId ?? defaults?.propertyId ?? '');
  const [kind, setKind] = useState(entry?.kind ?? defaults?.kind ?? 'NOTE');
  const [who, setWho] = useState<string>(entry ? entry.whoKey ?? '' : 'TENANT');
  const [whoName, setWhoName] = useState(entry?.whoName ?? '');
  const [title, setTitle] = useState(entry?.title ?? '');
  const [detail, setDetail] = useState(entry?.detail ?? '');
  const [files, setFiles] = useState<File[]>([]);
  const [leases, setLeases] = useState<PickableLease[]>([]);
  const [properties, setProperties] = useState<{ id: string; nickname?: string | null; address: string }[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    getLeases().then(ls => setLeases(ls as PickableLease[])).catch(() => setLeases([]));
    getProperties().then(ps => setProperties(ps as { id: string; nickname?: string | null; address: string }[])).catch(() => setProperties([]));
  }, []);

  const lease = leases.find(l => l.id === leaseId);
  // The property's tenants once a property is picked; every tenant (with their property) otherwise.
  const tenantOptions = leases
    .filter(l => !propertyId || l.unit?.property?.id === propertyId)
    .map(l => ({
      value: l.id,
      label: `${l.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || 'No tenant'}${l.unit?.unitLabel ? ` · ${l.unit.unitLabel}` : ''}${l.status && l.status !== 'ACTIVE' ? (l.status === 'PENDING' ? ' (not moved in yet)' : ' (ended)') : ''}${propertyId ? '' : ` — ${l.unit?.property?.nickname || l.unit?.property?.address || ''}`}`,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  async function save() {
    if (!title.trim()) { setError('Say what happened.'); return; }
    if (!date) { setError('When did it happen?'); return; }
    setError('');
    setBusy('Saving…');
    try {
      const when = whenOfForm(date, time);
      const fields = {
        ...when, kind, who: who || null, whoName: who && who !== 'TENANT' && who !== 'OWNER' ? whoName.trim() || null : null,
        title: title.trim(), detail: detail.trim() || null,
        leaseId: leaseId || null, propertyId: leaseId ? lease?.unit?.property?.id ?? null : propertyId || null,
      };
      let id = entry?.entryId;
      if (id) await updateTimelineEntry(id, fields);
      else id = (await addTimelineEntry(fields)).id;
      const failed: string[] = [];
      for (const [n, f] of files.entries()) {
        setBusy(files.length > 1 ? `Attaching ${n + 1} of ${files.length}…` : 'Attaching…');
        try { await addTimelineFile(id!, await readFileAsBase64(f), f.name); }
        catch (e: any) { failed.push(`${f.name}${e?.response?.status === 413 ? ' (too large)' : ''}`); }
      }
      if (failed.length) alert(`Saved, but these files did not attach: ${failed.join(', ')}`);
      onSaved();
    } catch (e: any) {
      setError(e?.response?.data?.error ?? 'Could not save. Try again.');
    } finally { setBusy(''); }
  }

  return (
    <Modal title={entry ? 'Change this entry' : 'Log what happened'} onClose={onClose}
      footer={<>
        <button onClick={onClose} className="btn text-sm">Cancel</button>
        <button onClick={() => void save()} disabled={!!busy} className="btn btn-primary text-sm">{busy || 'Save'}</button>
      </>}>
      <div className="space-y-3 text-sm">
        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="block text-xs text-gray-400 mb-1">When</span>
            <input type="date" value={date} max={todayISO()} onChange={e => setDate(e.target.value)} className="input-dark w-full text-sm" />
          </label>
          <label className="block">
            <span className="block text-xs text-gray-400 mb-1">Time <span className="text-gray-600">(if it matters)</span></span>
            <input type="time" value={time} onChange={e => setTime(e.target.value)} className="input-dark w-full text-sm" />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="block">
            <span className="block text-xs text-gray-400 mb-1">Property</span>
            <select value={propertyId} aria-label="Property" className="input-dark w-full text-sm"
              onChange={e => { setPropertyId(e.target.value); if (lease && lease.unit?.property?.id !== e.target.value) setLeaseId(''); }}>
              <option value="">None — something general</option>
              {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
            </select>
          </label>
          <div>
            <span className="block text-xs text-gray-400 mb-1">Tenant</span>
            <SearchSelect value={leaseId} options={tenantOptions} emptyLabel={propertyId ? 'No tenant — the property itself' : 'No tenant'}
              placeholder="Type a tenant…"
              onChange={id => { setLeaseId(id); if (id) setPropertyId(leases.find(l => l.id === id)?.unit?.property?.id ?? propertyId); }} />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="block text-xs text-gray-400 mb-1">What kind</span>
            <select value={kind} onChange={e => setKind(e.target.value)} className="input-dark w-full text-sm">
              {NOTE_KINDS.map(k => <option key={k.key} value={k.key}>{k.label}</option>)}
            </select>
          </label>
          <label className="block">
            <span className="block text-xs text-gray-400 mb-1">Who said or did it</span>
            <select value={who} onChange={e => setWho(e.target.value)} className="input-dark w-full text-sm">
              <option value="">—</option>
              {WHO.map(w => <option key={w.key} value={w.key}>{w.label}</option>)}
            </select>
          </label>
        </div>
        {who && who !== 'TENANT' && who !== 'OWNER' && (
          <input value={whoName} onChange={e => setWhoName(e.target.value)} placeholder="Their name (optional)" className="input-dark w-full text-sm" />
        )}

        <label className="block">
          <span className="block text-xs text-gray-400 mb-1">What happened</span>
          <input value={title} onChange={e => setTitle(e.target.value)} maxLength={300} autoFocus={!entry}
            placeholder="e.g. Tenant called — said they'll pay the rest Friday" className="input-dark w-full text-sm" />
        </label>
        <label className="block">
          <span className="block text-xs text-gray-400 mb-1">Details <span className="text-gray-600">(what was said, word for word if it may matter later)</span></span>
          <textarea value={detail} onChange={e => setDetail(e.target.value)} rows={4} className="input-dark w-full text-sm" />
        </label>

        <div>
          <span className="block text-xs text-gray-400 mb-1">Photos or screenshots</span>
          <label className="text-xs text-amber-400 hover:text-amber-300 cursor-pointer">
            + Add files
            <input type="file" multiple accept="image/*,application/pdf" className="hidden"
              onChange={e => { const fs = Array.from(e.target.files ?? []); e.target.value = ''; setFiles(prev => [...prev, ...fs]); }} />
          </label>
          {files.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {files.map((f, i) => (
                <li key={`${f.name}-${i}`} className="text-xs text-gray-400 flex items-center gap-2">
                  <span className="truncate">{f.name}</span>
                  <button onClick={() => setFiles(prev => prev.filter((_, j) => j !== i))} className="text-gray-600 hover:text-red-400">✕</button>
                </li>
              ))}
            </ul>
          )}
          {entry?.files?.length ? <p className="text-xs text-gray-500 mt-1">{entry.files.length} already attached (remove them from the list).</p> : null}
        </div>
        {error && <p className="text-xs text-red-400">{error}</p>}
      </div>
    </Modal>
  );
}
