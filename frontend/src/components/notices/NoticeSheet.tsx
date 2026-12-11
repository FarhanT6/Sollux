import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sheet } from '../../ios';
import { getProperties, getUtilities, matchServiceNotice, resolveServiceNotice, serviceNoticePdfUrl, type ServiceNotice } from '../../api/client';
import type { Property, UtilityAccount } from '../../types';
import { noticeLabel, noticeLine, noticeMeans } from '../../lib/noticeWords';
import { fmtMoney } from '../../lib/money';
import { fmtDate } from '../../lib/date';
import { openFetched } from '../../lib/native';
import { describeApiError } from '../../lib/apiError';

/**
 * One notice, on its own page (a sheet on the phone, a dialog on a computer): what it is — said the way its
 * kind of debt works — whose account it is on, the dates and amount, what it says, the notice itself, and what
 * to do. A notice not matched to an account used to open the Add page with nothing about it. Here it can be
 * put on its account, and one whose "sender" is the owner's own name or company (the addressee read as the
 * sender, or their own 3-day notice to a tenant) says so and can be dismissed.
 */
const SOURCE: Record<string, string> = { email: 'your email', gmail: 'your email', inbox: 'your email', upload: 'an upload', drive_import: 'Google Drive', portal: "the provider's website", reread: 'a bill read again', 'earlier import': 'an earlier import' };
const WHY_YOU: Record<string, string> = {
  entity: 'the owner of', address: 'the company named for', 'payable-to': 'the name rent is paid to', owner: 'your own name',
};

export default function NoticeSheet({ notice: n, onClose, onChanged }: { notice: ServiceNotice | null; onClose: () => void; onChanged: () => void }) {
  const navigate = useNavigate();
  const [picking, setPicking] = useState(false);
  const [accounts, setAccounts] = useState<UtilityAccount[]>([]);
  const [props, setProps] = useState<Property[]>([]);
  const [pick, setPick] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setPicking(false); setPick(''); setErr(null); }, [n?.id]);
  useEffect(() => {
    if (!picking || accounts.length) return;
    void Promise.all([getUtilities(), getProperties()]).then(([a, p]) => { setAccounts(a); setProps(p); }).catch(() => setErr('Could not load your accounts.'));
  }, [picking, accounts.length]);

  // The property the notice points to first, and its accounts with the same last 4 or a like name at the top.
  const options = useMemo(() => {
    if (!n) return [];
    const name = (n.fromYou ? '' : n.provider ?? '').toLowerCase().split(/\s+/)[0] ?? '';
    const score = (a: UtilityAccount) =>
      (n.accountLast4 && String(a.accountNumber ?? '').endsWith(n.accountLast4) ? 4 : 0)
      + (name && a.providerName.toLowerCase().includes(name) ? 2 : 0)
      + (n.fromYou?.propertyId && a.propertyId === n.fromYou.propertyId ? 1 : 0);
    const label = (a: UtilityAccount) => {
      const p = props.find(x => x.id === a.propertyId);
      return `${a.providerName}${a.accountNumber ? ` ··${String(a.accountNumber).replace(/\D/g, '').slice(-4)}` : ''} — ${p ? (p.nickname || p.address) : ''}`;
    };
    return accounts.filter(a => a.isActive !== false).map(a => ({ id: a.id, label: label(a), score: score(a) }))
      .sort((x, y) => y.score - x.score || x.label.localeCompare(y.label));
  }, [n, accounts, props]);

  if (!n) return null;
  const line = noticeLine(n);
  const means = noticeMeans(n);
  const onAccount = n.utilityAccountId && n.propertyId;

  async function act(fn: () => Promise<unknown>, done = true) {
    setBusy(true); setErr(null);
    try { await fn(); onChanged(); if (done) onClose(); }
    catch (e) { setErr(describeApiError(e, 'Could not save that.')); }
    finally { setBusy(false); }
  }

  const facts: [string, string][] = [
    ['From', n.provider ?? 'Not read'],
    ['Account', onAccount ? `${n.provider ?? ''}${n.property ? ` · ${n.property}` : ''}` : n.accountLast4 ? `ending ${n.accountLast4} — not matched to one of your accounts` : 'not matched to one of your accounts'],
    ['Notice dated', fmtDate(n.noticeDate, 'MMM d, yyyy')],
    ...(n.cutoffDate ? [[n.kind === 'CANCELLATION' ? 'Coverage ends' : ['MORTGAGE', 'STUDENT_LOAN', 'LOAN', 'CREDIT_CARD', 'HOA', 'TAXES'].includes(n.accountKind ?? '') ? 'Pay by' : 'Shut-off date', fmtDate(n.cutoffDate, 'MMM d, yyyy')] as [string, string]] : []),
    ...(n.pastDueSince ? [['Past due since', fmtDate(n.pastDueSince, 'MMM d, yyyy')] as [string, string]] : []),
    ...(n.amountDemanded != null ? [['Amount demanded', fmtMoney(n.amountDemanded)] as [string, string]] : []),
    ...(n.source ? [['Read from', SOURCE[n.source] ?? n.source] as [string, string]] : []),
  ];

  return (
    <Sheet open={!!n} onClose={onClose} title={noticeLabel(n)}>
      <div className="space-y-4 px-4 pb-8 pt-1 text-sm">
        <p className={line.urgent ? 'text-red-400' : 'text-amber-300'}>{line.text}</p>

        {n.fromYou && (
          <div className="rounded-lg p-3 text-xs" style={{ background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.3)' }}>
            <p className="text-amber-300 font-medium">The sender was read as {n.fromYou.name} — {n.fromYou.why === 'owner' ? WHY_YOU.owner : `${WHY_YOU[n.fromYou.why]}${n.fromYou.property ? ` ${n.fromYou.property}` : ' your properties'}`}.</p>
            <p className="text-gray-300 mt-1">So it is either a notice addressed to you that was read with your name as the sender — open it to see who really sent it, then put it on that account — or your own paper (a 3-day notice you served a tenant), which is not one you owe: dismiss it.</p>
          </div>
        )}

        <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1.5">
          {facts.map(([k, v]) => <div key={k} className="contents"><dt className="text-gray-500">{k}</dt><dd className="text-gray-200">{v}</dd></div>)}
        </dl>

        {n.summary && (
          <div>
            <p className="text-xs text-gray-500 mb-1">What it says</p>
            <p className="text-gray-300 whitespace-pre-line">{n.summary}</p>
          </div>
        )}
        {means && <p className="text-xs text-gray-400">{means}</p>}

        <div className="flex flex-wrap gap-2">
          {n.hasPdf
            ? <button className="btn text-xs" onClick={() => void openFetched(() => serviceNoticePdfUrl(n.id))}>View the notice</button>
            : <span className="text-xs text-gray-600 self-center">No copy of the notice was kept{n.source && /mail/i.test(n.source) ? ' (it came as an email)' : ''}.</span>}
          {onAccount && <button className="btn text-xs" onClick={() => { onClose(); navigate(`/properties/${n.propertyId}/utilities/${n.utilityAccountId}`); }}>Open the account</button>}
          {!onAccount && <button className="btn btn-primary text-xs" onClick={() => setPicking(p => !p)}>Put it on an account…</button>}
        </div>

        {picking && !onAccount && (
          <div className="space-y-2">
            <select className="input-dark w-full text-sm" value={pick} onChange={e => setPick(e.target.value)}>
              <option value="">{accounts.length ? 'Which account is it about?' : 'Loading your accounts…'}</option>
              {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
            <button className="btn btn-primary text-xs disabled:opacity-50" disabled={!pick || busy} onClick={() => void act(() => matchServiceNotice(n.id, pick))}>{busy ? 'Saving…' : 'Put it there'}</button>
            <p className="text-xs text-gray-600">Then it is tracked on that account, and closes itself once payments there cover it.</p>
          </div>
        )}

        {err && <p className="text-xs text-red-400">{err}</p>}

        <div className="flex flex-wrap gap-2 pt-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          <button className="btn text-xs" disabled={busy} onClick={() => void act(() => resolveServiceNotice(n.id, 'Paid / handled'))}>Paid / handled</button>
          <button className="btn text-xs" disabled={busy} onClick={() => { if (confirm('Dismiss this notice? It was not a notice to you (your own paper, or not about anything you owe).')) void act(() => resolveServiceNotice(n.id, 'Not a notice to the owner')); }}>Not mine — dismiss</button>
        </div>
      </div>
    </Sheet>
  );
}
