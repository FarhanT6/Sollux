import { useEffect, useMemo, useState } from 'react';
import { getQuickPlaces, addTenantQuick, type QuickPlace } from '../../api/client';
import type { Lease } from '../../types';
import { fmtMoney } from '../../lib/money';
import { describeApiError } from '../../lib/apiError';

/** "Alex Rivera / Sam Rivera" or "Alex & Sam Rivera" on a check: the people on it. */
export function namesOnCheck(payer: string | null | undefined): string[] {
  return String(payer ?? '').split(/\s+\/\s+|\s*&\s*|\s+\+\s+/).map(s => s.trim()).filter(Boolean).slice(0, 4);
}

const NEW = '__new__';

/**
 * A tenant added where their payment turned up — a check from someone not in Sollux yet: the name from the check, the
 * property, the unit (one with no tenant, or a new one by its label: "Space 7") and the rent a month, then the
 * payment is put on them (backend services/quickLease.ts). Back rent is not made up for a move-in date in the past.
 */
export default function QuickTenantForm({ payer, leases, defaultPropertyId, startMonth, onAdded, onCancel }: {
  payer?: string | null;
  /** The leases on file: the property most of them are at is offered first, and its usual rent. */
  leases: Lease[];
  defaultPropertyId?: string | null;
  /** YYYY-MM: the month the payment is for, the move-in offered (the first of it). */
  startMonth?: string | null;
  onAdded: (lease: Lease) => void;
  onCancel: () => void;
}) {
  const [places, setPlaces] = useState<QuickPlace[] | null>(null);
  const [names, setNames] = useState(namesOnCheck(payer).join(' / '));
  const [propertyId, setPropertyId] = useState(defaultPropertyId ?? '');
  const [unit, setUnit] = useState(NEW);
  const [unitLabel, setUnitLabel] = useState('');
  const [rent, setRent] = useState('');
  const [dueDay, setDueDay] = useState('1');
  const [start, setStart] = useState(startMonth ? `${startMonth}-01` : '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    getQuickPlaces().then(p => {
      setPlaces(p);
      setPropertyId(id => id || (p.length === 1 ? p[0].id : ''));
    }).catch(() => setPlaces([]));
  }, []);

  const place = places?.find(p => p.id === propertyId) ?? null;
  const open = place?.units.filter(u => !u.occupiedBy) ?? [];
  // What the other tenants there pay most often: a park's spaces are usually one rent.
  const usualRent = useMemo(() => {
    const counts = new Map<number, number>();
    for (const l of leases) if (l.unit?.property?.id === propertyId) counts.set(Number(l.rentAmount), (counts.get(Number(l.rentAmount)) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }, [leases, propertyId]);
  // Offered until the owner types their own: it follows the property picked.
  const [rentTyped, setRentTyped] = useState(false);
  useEffect(() => { if (!rentTyped) setRent(usualRent ? String(usualRent) : ''); }, [usualRent, rentTyped]);

  async function save() {
    const list = names.split(/\s*\/\s*|\s*,\s*|\s*&\s*/).map(s => s.trim()).filter(Boolean);
    const amount = parseFloat(rent);
    if (!list.length) { setErr('Give the tenant’s name.'); return; }
    if (!propertyId) { setErr('Pick the property.'); return; }
    if (unit === NEW && !unitLabel.trim()) { setErr('Pick the unit, or type a new one (like “Space 7”).'); return; }
    if (!(amount > 0)) { setErr('Give the rent a month.'); return; }
    setBusy(true); setErr(null);
    try {
      const lease = await addTenantQuick({
        propertyId, unitId: unit === NEW ? null : unit, unitLabel: unit === NEW ? unitLabel.trim() : null,
        names: list, rentAmount: amount, rentDueDay: Number(dueDay) || 1, startDate: start || null,
      });
      onAdded(lease);
    } catch (e) { setErr(describeApiError(e, 'Could not add the tenant.')); setBusy(false); }
  }

  const input = 'input-dark text-xs py-1 px-1.5';
  return (
    <div className="mt-2 rounded-lg p-3 space-y-2" style={{ background: 'rgba(245,166,35,0.05)', border: '1px solid rgba(245,166,35,0.22)' }}>
      <p className="text-gray-300">New tenant{payer ? ' from the name on the check' : ''}</p>
      <label className="block"><span className="block text-[11px] text-gray-500 mb-0.5">Name (two people: separate with /)</span>
        <input className={`${input} w-full`} value={names} onChange={e => setNames(e.target.value)} placeholder="First and last name" autoFocus /></label>
      <div className="grid grid-cols-2 sm:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto_auto_auto] gap-2 items-end">
        <label><span className="block text-[11px] text-gray-500 mb-0.5">Property</span>
          <select className={`${input} w-full`} value={propertyId} onChange={e => { setPropertyId(e.target.value); setUnit(NEW); }}>
            <option value="">{places ? 'Pick the property…' : 'Loading…'}</option>
            {places?.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select></label>
        <label><span className="block text-[11px] text-gray-500 mb-0.5">Unit or space</span>
          <div className="flex gap-1">
            {open.length > 0 && (
              <select className={`${input} ${unit === NEW ? 'w-28 shrink-0' : 'w-full'}`} value={unit} onChange={e => setUnit(e.target.value)} aria-label="A unit with no tenant, or a new one">
                {open.map(u => <option key={u.id} value={u.id}>{u.label} (no tenant)</option>)}
                <option value={NEW}>New unit…</option>
              </select>
            )}
            {unit === NEW && <input className={`${input} w-full min-w-0`} value={unitLabel} onChange={e => setUnitLabel(e.target.value)} placeholder="New, like Space 7" />}
          </div></label>
        <label><span className="block text-[11px] text-gray-500 mb-0.5">Rent a month</span>
          <input type="number" min={0} step="0.01" className={`${input} w-24`} value={rent} onChange={e => { setRent(e.target.value); setRentTyped(true); }} placeholder={usualRent ? String(usualRent) : 'e.g. 550'} /></label>
        <label><span className="block text-[11px] text-gray-500 mb-0.5">Due day</span>
          <input type="number" min={1} max={31} className={`${input} w-16`} value={dueDay} onChange={e => setDueDay(e.target.value)} /></label>
        <label><span className="block text-[11px] text-gray-500 mb-0.5">Moved in</span>
          <input type="date" className={`${input} w-36`} value={start} onChange={e => setStart(e.target.value)} /></label>
      </div>
      <p className="text-[11px] text-gray-500">
        Month to month{usualRent && place ? ` · most at ${place.name} pay ${fmtMoney(usualRent)}` : ''}. No back rent is made up for an earlier move-in; set it on their payment history if they owe some.
      </p>
      {err && <p className="text-red-400">{err}</p>}
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => void save()} disabled={busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Adding…' : 'Add tenant and use them for this check'}</button>
        <button type="button" onClick={onCancel} disabled={busy} className="text-gray-500 hover:text-gray-300">Cancel</button>
      </div>
    </div>
  );
}
