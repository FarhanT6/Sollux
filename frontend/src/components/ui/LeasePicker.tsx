import { useEffect, useMemo, useState } from 'react';
import SearchSelect from './SearchSelect';

/** What the picker needs of a lease: its tenants, its unit and the unit's property. */
export interface PickableLease {
  id: string;
  unit?: { unitLabel?: string | null; property?: { id?: string; nickname?: string | null; address?: string | null } | null } | null;
  leaseTenants?: { tenant: { fullName: string } }[] | null;
  status?: string | null;
}

const propertyKey = (l: PickableLease) => l.unit?.property?.id ?? l.unit?.property?.address ?? '';
const propertyName = (l: PickableLease) => l.unit?.property?.nickname || l.unit?.property?.address || 'No property';
const tenantsOf = (l: PickableLease) => l.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || 'No tenant';

/**
 * Choosing a tenant: the property first, then that property's tenants (typeable). One long list of every tenant at
 * every property — thirty-odd lines of names, addresses and units — was hard to find anyone in. With no property
 * chosen, every tenant is offered with their property, still typeable ("casey elm").
 */
export default function LeasePicker({ leases, value, onChange, emptyLabel = 'Choose the tenant…', className = '' }: {
  leases: PickableLease[];
  value: string;
  onChange: (leaseId: string) => void;
  emptyLabel?: string;
  className?: string;
}) {
  const properties = useMemo(() => {
    const m = new Map<string, { key: string; name: string; count: number }>();
    for (const l of leases) {
      const key = propertyKey(l);
      const p = m.get(key) ?? { key, name: propertyName(l), count: 0 };
      p.count++;
      m.set(key, p);
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  }, [leases]);
  const chosen = leases.find(l => l.id === value);
  const [prop, setProp] = useState(() => (chosen ? propertyKey(chosen) : ''));
  // A tenant chosen elsewhere (or matched by Sollux): its property shows.
  useEffect(() => { if (chosen) setProp(propertyKey(chosen)); }, [chosen?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const options = useMemo(() => leases
    .filter(l => !prop || propertyKey(l) === prop)
    .map(l => ({ value: l.id, label: `${tenantsOf(l)}${l.unit?.unitLabel ? ` · ${l.unit.unitLabel}` : ''}${l.status === 'PENDING' ? ' (not moved in yet)' : l.status && l.status !== 'ACTIVE' ? ' (ended)' : ''}${prop ? '' : ` — ${propertyName(l)}`}` }))
    .sort((a, b) => a.label.localeCompare(b.label)), [leases, prop]);

  return (
    <div className={`flex flex-wrap gap-2 ${className}`}>
      <select className="field-input text-xs w-auto max-w-[14rem] flex-shrink-0" value={prop} aria-label="Property"
        onChange={e => {
          setProp(e.target.value);
          // The tenant chosen is at another property: cleared, so the next pick is from this one.
          if (chosen && e.target.value && propertyKey(chosen) !== e.target.value) onChange('');
        }}>
        <option value="">All properties</option>
        {properties.map(p => <option key={p.key} value={p.key}>{p.name} ({p.count})</option>)}
      </select>
      <SearchSelect className="flex-1 min-w-[12rem]" value={value} onChange={onChange} options={options}
        emptyLabel={emptyLabel} placeholder={prop ? 'Type a tenant or unit…' : 'Type a tenant, unit or address…'} />
    </div>
  );
}
