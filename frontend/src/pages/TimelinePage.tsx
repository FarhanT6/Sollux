import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '../components/ui';
import { type PickableLease } from '../components/ui/LeasePicker';
import SearchSelect from '../components/ui/SearchSelect';
import TimelineView from '../components/timeline/TimelineView';
import { getLeases, getProperties, getTenant } from '../api/client';
import { GROUPS, type TimelineGroup } from '../lib/timeline';

/**
 * Rent & tenants → Timeline: what happened, for every property or one, every tenant or one — what was logged (a call,
 * a text, something a tenant did or said) beside the payments, notices, repairs and legal steps on record. The
 * address keeps the choice (?property=, ?lease=, ?tenant=, ?groups=), so a tenant's or a property's timeline is a link.
 */
export default function TimelinePage() {
  const [params, setParams] = useSearchParams();
  const propertyId = params.get('property') ?? '';
  const leaseId = params.get('lease') ?? '';
  const tenantId = params.get('tenant') ?? '';
  const groups = useMemo(() => (params.get('groups') ?? '').split(',').filter((g): g is TimelineGroup => GROUPS.some(x => x.key === g)), [params]);
  const [leases, setLeases] = useState<PickableLease[]>([]);
  const [properties, setProperties] = useState<{ id: string; nickname?: string | null; address: string }[]>([]);
  const [tenantName, setTenantName] = useState('');

  useEffect(() => {
    getLeases().then(ls => setLeases(ls as PickableLease[])).catch(() => setLeases([]));
    getProperties().then(ps => setProperties(ps as { id: string; nickname?: string | null; address: string }[])).catch(() => setProperties([]));
  }, []);
  useEffect(() => { if (tenantId) getTenant(tenantId).then(t => setTenantName(t.fullName)).catch(() => setTenantName('')); }, [tenantId]);

  function set(next: Record<string, string>) {
    const p = new URLSearchParams(params);
    for (const [k, v] of Object.entries(next)) if (v) p.set(k, v); else p.delete(k);
    setParams(p, { replace: true });
  }
  // A tenant's link carries only the lease: its property shows as chosen.
  const property = propertyId || leases.find(l => l.id === leaseId)?.unit?.property?.id || '';
  const tenantOptions = leases
    .filter(l => !property || l.unit?.property?.id === property)
    .map(l => ({
      value: l.id,
      label: `${l.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || 'No tenant'}${l.unit?.unitLabel ? ` · ${l.unit.unitLabel}` : ''}${l.status && l.status !== 'ACTIVE' ? (l.status === 'PENDING' ? ' (not moved in yet)' : ' (ended)') : ''}${property ? '' : ` — ${l.unit?.property?.nickname || l.unit?.property?.address || ''}`}`,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return (
    <div>
      <PageHeader title="Timeline" subtitle="What happened with each tenant and property — what you logged, and the payments, notices, repairs and legal steps on record" />
      <div className="px-4 sm:px-6 py-4">
        <div className="flex items-center gap-2 flex-wrap mb-4">
          <select value={property} aria-label="Property" className="input-dark text-sm py-1.5 max-w-[16rem]"
            onChange={e => set({ property: e.target.value, lease: '', tenant: '' })}>
            <option value="">Every property</option>
            {properties.map(p => <option key={p.id} value={p.id}>{p.nickname || p.address}</option>)}
          </select>
          {tenantId && !leaseId ? (
            <span className="text-sm text-gray-300">
              {tenantName || 'This tenant'} <button onClick={() => set({ tenant: '' })} className="text-gray-500 hover:text-red-400 ml-1" title="Every tenant">✕</button>
            </span>
          ) : (
            <SearchSelect className="flex-1 min-w-[14rem] max-w-md" value={leaseId} options={tenantOptions}
              emptyLabel={property ? 'Every tenant here, and the property' : 'Every tenant'} placeholder="Type a tenant…"
              onChange={id => set({ lease: id, tenant: '', property: id ? leases.find(l => l.id === id)?.unit?.property?.id ?? property : property })} />
          )}
        </div>
        <TimelineView key={`${property}|${leaseId}|${tenantId}`}
          scope={{ propertyId: property || null, leaseId: leaseId || null, tenantId: tenantId || null }}
          groups={groups} onGroupsChange={g => set({ groups: g.join(',') })} compact />
      </div>
    </div>
  );
}
