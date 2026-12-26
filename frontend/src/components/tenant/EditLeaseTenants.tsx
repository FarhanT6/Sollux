import { useState } from 'react';
import { updateLeaseTenants } from '../../api/client';
import type { Lease } from '../../types';
import { describeApiError } from '../../lib/apiError';
import { namesOnCheck } from './QuickTenantForm';

const same = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * The people on a lease, corrected where a check shows their real names: a name spelled wrong in Sollux, a first name
 * filled out to the whole name, someone else on the check added to the lease. Sollux matches payments by these names,
 * so the next check from them matches by name (backend services/quickLease.ts updateLeaseTenants).
 */
export default function EditLeaseTenants({ lease, payer, onSaved, onCancel }: {
  lease: Lease;
  /** The name(s) on the check, offered with one tap. */
  payer?: string | null;
  onSaved: (lease: Lease) => void;
  onCancel: () => void;
}) {
  const people = (lease.leaseTenants ?? []).map(lt => ({ id: lt.tenant.id, name: lt.tenant.fullName })).filter(p => p.id);
  const onCheck = namesOnCheck(payer);
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(people.map(p => [p.id, p.name])));
  // People on the check who are not on the lease by any name here: offered to add.
  const notOnLease = onCheck.filter(n => !people.some(p => same(names[p.id] ?? p.name, n)));
  const [add, setAdd] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    const rename = people.filter(p => (names[p.id] ?? '').trim() && !same(names[p.id], p.name)).map(p => ({ tenantId: p.id, fullName: names[p.id].trim() }));
    if (people.some(p => !(names[p.id] ?? '').trim())) { setErr('A name cannot be empty.'); return; }
    const adding = [...add].filter(n => notOnLease.includes(n));
    if (!rename.length && !adding.length) { onCancel(); return; }
    setBusy(true); setErr(null);
    try { onSaved(await updateLeaseTenants(lease.id, { rename, add: adding })); }
    catch (e) { setErr(describeApiError(e, 'Could not save the names.')); setBusy(false); }
  }

  const input = 'input-dark text-xs py-1 px-1.5';
  return (
    <div className="mt-2 rounded-lg p-3 space-y-2" style={{ background: 'rgba(245,166,35,0.05)', border: '1px solid rgba(245,166,35,0.22)' }}>
      <p className="text-gray-300">Tenant details{lease.unit?.unitLabel ? ` · ${lease.unit.unitLabel}` : ''}</p>
      {people.map(p => (
        <div key={p.id} className="space-y-1">
          <input className={`${input} w-full`} value={names[p.id] ?? ''} onChange={e => setNames(n => ({ ...n, [p.id]: e.target.value }))} aria-label={`Name of ${p.name}`} />
          {onCheck.filter(n => !same(n, names[p.id] ?? '')).length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {onCheck.filter(n => !same(n, names[p.id] ?? '')).map(n => (
                <button key={n} type="button" onClick={() => setNames(x => ({ ...x, [p.id]: n }))} className="rounded px-2 py-0.5 text-[11px] text-amber-300 hover:text-amber-200" style={{ background: 'rgba(245,166,35,0.10)' }}>
                  Use “{n}” from the check
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
      {notOnLease.length > 0 && (
        <div className="space-y-1">
          {notOnLease.map(n => (
            <label key={n} className="flex items-center gap-2 text-gray-300">
              <input type="checkbox" checked={add.has(n)} onChange={e => setAdd(s => { const x = new Set(s); if (e.target.checked) x.add(n); else x.delete(n); return x; })} />
              Add {n} to this lease
            </label>
          ))}
        </div>
      )}
      <p className="text-[11px] text-gray-500">Sollux matches payments by these names, so the next check from them matches by itself.</p>
      {err && <p className="text-red-400">{err}</p>}
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" onClick={onCancel} disabled={busy} className="text-gray-500 hover:text-gray-300">Cancel</button>
      </div>
    </div>
  );
}
