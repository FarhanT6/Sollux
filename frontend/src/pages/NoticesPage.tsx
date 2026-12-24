import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { LoadFailed } from '../components/ui';
import { getNotices, getLeases } from '../api/client';
import type { RentNotice, Lease } from '../types';
import { fmtDate } from '../lib/date';
import { fmtMoney } from '../lib/money';
import NoticeComposer from '../components/tenant/NoticeComposer';
import { useDataRefresh } from '../lib/dataChanged';

/**
 * 3-day notices to pay rent or quit: the ones served, and a new one written in the owner's own form
 * (NoticeComposer). `?lease=<id>` opens a new notice for that lease (from a tenant's rent row).
 */
export default function NoticesPage({ embedded }: { embedded?: boolean } = {}) {
  const [params, setParams] = useSearchParams();
  const startLease = params.get('lease') ?? undefined;
  const [notices, setNotices] = useState<RentNotice[]>([]);
  const [activeLeases, setActiveLeases] = useState<Lease[]>([]);
  const [loading, setLoading] = useState(true);
  const [composing, setComposing] = useState(!!startLease);
  const [loadError, setLoadError] = useState<unknown>(null);
  const load = (quiet = false) => {
    setLoadError(null); if (!quiet) setLoading(true);
    Promise.all([getNotices(), getLeases({ status: 'ACTIVE' })]).then(([n, l]) => {
      setNotices(n);
      setActiveLeases(l);
    }).catch(setLoadError).finally(() => setLoading(false));
  };
  useEffect(load, []);
  useDataRefresh(() => load(true));
  const close = () => {
    setComposing(false);
    if (params.has('lease')) { params.delete('lease'); setParams(params, { replace: true }); }
  };

  return (
    <div className={embedded ? '' : 'p-6'}>
      <div className="flex items-center justify-between mb-4">
        {embedded ? <p className="section-label mb-0">{notices.length} notice{notices.length === 1 ? '' : 's'} on file</p> : (
          <div>
            <h1 className="text-xl font-semibold text-white">3-Day Notices</h1>
            <p className="text-sm text-gray-400 mt-0.5">{notices.length} notice{notices.length === 1 ? '' : 's'} on file</p>
          </div>
        )}
        {!composing && <button onClick={() => setComposing(true)} className={embedded ? 'btn text-xs' : 'btn btn-primary text-sm'}>+ New notice</button>}
      </div>

      {composing && <NoticeComposer leases={activeLeases} leaseId={startLease} onCancel={close} />}

      {loading ? (
        <div className="text-gray-500 text-sm">Loading…</div>
      ) : loadError ? (
        <LoadFailed what="your notices" error={loadError} onRetry={load} />
      ) : notices.length === 0 ? (
        !composing && <div className="text-center py-16 text-gray-500 text-sm">No notices on file</div>
      ) : (
        <div className="card overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 text-xs border-b border-white/5">
                  <th className="px-4 py-3 font-normal">Dated</th>
                  <th className="px-4 py-3 font-normal">Property</th>
                  <th className="px-4 py-3 font-normal">Tenant(s)</th>
                  <th className="px-4 py-3 font-normal text-right">Total due</th>
                  <th className="px-4 py-3 font-normal">Signed by</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody>
                {notices.map(n => {
                  const tenants = n.lease?.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || '—';
                  const prop = n.lease?.unit?.property;
                  return (
                    <tr key={n.id} className="border-b border-white/5 last:border-0 hover:bg-white/[0.02]">
                      <td className="px-4 py-3 text-gray-400 text-xs whitespace-nowrap">{fmtDate(n.noticeDate, 'MMM d, yyyy')}</td>
                      <td className="px-4 py-3 text-white text-xs">{prop?.nickname || prop?.address || '—'}{n.lease?.unit?.unitLabel ? ` · ${n.lease.unit.unitLabel}` : ''}</td>
                      <td className="px-4 py-3 text-gray-300 text-xs">{tenants}</td>
                      <td className="px-4 py-3 text-right font-medium text-red-400 text-xs">{fmtMoney(Number(n.totalDue))}</td>
                      <td className="px-4 py-3 text-gray-400 text-xs">{n.signedByName}</td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <Link to={`/notices/${n.id}`} className="text-xs text-amber-400 hover:text-amber-300">Open</Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
