import { useEffect, useMemo, useState } from 'react';
import { readDeposit, recordDeposit, undoDeposit, getBankAccounts, getLeases, updateLeaseTenants, type DepositDraft, type DepositDraftCheck } from '../../api/client';
import type { Lease } from '../../types';
import { fmtMoney } from '../../lib/money';
import { fmtDate, fmtMoment } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import LeasePicker from '../ui/LeasePicker';
import QuickTenantForm, { namesOnCheck } from '../tenant/QuickTenantForm';
import EditLeaseTenants from '../tenant/EditLeaseTenants';
import Overlay from '../ui/Overlay';

const r2 = (n: number) => Math.round(n * 100) / 100;
const toBase64 = (f: File) => new Promise<string>((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve(String(fr.result).split(',')[1] ?? '');
  fr.onerror = () => reject(fr.error);
  fr.readAsDataURL(f);
});

type Row = DepositDraftCheck & { key: number };

/**
 * A bank deposit of several checks, read from the bank's "Deposit details"
 * page: the screenshots (or a PDF) in, each check matched to a tenant by the
 * name on it and split into the month's rent and their utilities, reviewed,
 * recorded — and undone, if need be. The bank connection only sees the total.
 */
export default function DepositRead({ onClose, onRecorded, prefill }: {
  onClose: () => void; onRecorded?: () => void;
  /** Opened from a check deposit the bank showed: its account, date and total. */
  prefill?: { bankAccountId: string | null; postDate: string; total: number; account?: string | null };
}) {
  const [files, setFiles] = useState<File[]>([]);
  const [reading, setReading] = useState(false);
  const [draft, setDraft] = useState<DepositDraft | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [account, setAccount] = useState(prefill?.bankAccountId ?? '');
  const [accounts, setAccounts] = useState<{ id: string; label: string }[]>([]);
  const [leases, setLeases] = useState<Lease[]>([]);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState<{ key: string; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    getBankAccounts().then(list => setAccounts((list as any[]).filter(a => a.accountType !== 'CREDIT_CARD').map(a => {
      const name = a.nickname || a.name;
      return { id: a.id, label: `${name}${a.last4 && !String(name).includes(a.last4) ? ` ··${a.last4}` : ''}` };
    }))).catch(() => setAccounts([]));
    getLeases({ status: 'ACTIVE', view: 'rent' }).then(setLeases).catch(() => setLeases([]));
  }, []);

  async function read() {
    if (!files.length) { setErr('Add the screenshots or PDF of the deposit first.'); return; }
    setReading(true); setErr(null);
    try {
      const d = await readDeposit(await Promise.all(files.map(async f => ({ fileData: await toBase64(f), filename: f.name }))));
      setDraft(d);
      setRows(d.checks.map((c, i) => ({ ...c, key: i })));
      setAccount(d.bankAccountId ?? prefill?.bankAccountId ?? '');
    } catch (e) { setErr(describeApiError(e, 'Could not read the deposit.')); }
    finally { setReading(false); }
  }

  const set = (key: number, patch: Partial<Row>) => setRows(rs => rs.map(r => (r.key === key ? { ...r, ...patch } : r)));
  // A check from someone not in Sollux yet: a tenant added from its row (+ New tenant), then picked for it.
  const [adding, setAdding] = useState<number | null>(null);
  // A tenant whose name in Sollux is spelled wrong or is only a first name: corrected from the check (Edit tenant).
  const [editing, setEditing] = useState<number | null>(null);
  const [renaming, setRenaming] = useState<number | null>(null);
  /** The lease's people saved: the list shows the new names, and this check is theirs by name now. */
  const tenantsSaved = (r: Row, updated: Lease) => {
    setLeases(ls => ls.map(l => (l.id === updated.id ? { ...l, leaseTenants: updated.leaseTenants } : l)));
    set(r.key, { matchedBy: 'name', tenant: updated.leaseTenants?.map(t => t.tenant.fullName).join(', ') ?? r.tenant });
    setEditing(null);
  };
  async function takeCheckName(r: Row, lease: Lease, onCheck: string[]) {
    const first = lease.leaseTenants?.[0]?.tenant;
    if (!first) return;
    setRenaming(r.key); setErr(null);
    try { tenantsSaved(r, await updateLeaseTenants(lease.id, { rename: [{ tenantId: first.id, fullName: onCheck[0] }], add: onCheck.slice(1) })); }
    catch (e) { setErr(describeApiError(e, 'Could not update the name.')); }
    finally { setRenaming(null); }
  }
  /** The check put on a lease: the month's rent first (up to the rent), the rest utilities. */
  const putOnLease = (r: Row, l: Lease | undefined) => {
    const rent = l ? r2(Math.min(r.amount, Number(l.rentAmount))) : 0;
    set(r.key, { leaseId: l?.id ?? null, include: !!l, month: r.month ?? (draft?.postDate ?? '').slice(0, 7), rent, utilities: r2(r.amount - rent), rentDue: 0, utilitiesOwed: 0, matchedBy: null });
  };
  // The property this deposit's matched checks are at, offered first for a new tenant.
  const usualProperty = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of rows) {
      const p = leases.find(l => l.id === r.leaseId)?.unit?.property?.id;
      if (p) counts.set(p, (counts.get(p) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }, [rows, leases]);
  const chosen = rows.filter(r => r.include && r.leaseId);
  const bad = chosen.filter(r => Math.abs(r.rent + r.utilities - r.amount) > 0.01 || !r.month);
  const totals = useMemo(() => ({ rent: r2(chosen.reduce((s, r) => s + r.rent, 0)), utilities: r2(chosen.reduce((s, r) => s + r.utilities, 0)) }), [chosen]);

  async function record() {
    if (!draft) return;
    if (!account) { setErr('Pick the bank account the deposit went into.'); return; }
    if (bad.length) { setErr('Each check\'s rent and utilities must add up to the check, with a month for the rent.'); return; }
    setSaving(true); setErr(null);
    try {
      const r = await recordDeposit({
        bankAccountId: account, postDate: draft.postDate!, total: draft.total ?? draft.checksSum,
        checks: chosen.map(c => ({ leaseId: c.leaseId!, amount: c.amount, month: c.month!, rent: c.rent, utilities: c.utilities, payer: c.payer, checkNumber: c.checkNumber, memo: c.memo })),
      });
      setDone({ key: r.key, text: `Recorded ${r.checks} check${r.checks === 1 ? '' : 's'}: ${fmtMoney(r.rent)} rent and ${fmtMoney(r.utilities)} utilities, deposited ${fmtDate(draft.postDate)}.` });
      onRecorded?.();
    } catch (e) { setErr(describeApiError(e, 'Not recorded.')); }
    finally { setSaving(false); }
  }
  async function undo(key: string) {
    setSaving(true); setErr(null);
    try { await undoDeposit(key); setDone(null); setDraft(d => (d ? { ...d, recorded: null } : d)); onRecorded?.(); }
    catch (e) { setErr(describeApiError(e, 'Could not undo it.')); }
    finally { setSaving(false); }
  }

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="card p-5 w-full max-w-4xl max-h-[92vh] overflow-y-auto space-y-3" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-white">Read a bank deposit</p>
            <p className="text-xs text-gray-500">The bank connection only sees a deposit&rsquo;s total. From the bank&rsquo;s deposit details, each check is matched to the tenant whose name is on it and split into rent and their utilities.</p>
            {prefill && <p className="text-xs text-amber-400 mt-1">The {fmtMoney(prefill.total)} deposit on {fmtDate(prefill.postDate)}{prefill.account ? ` into ${prefill.account}` : ''}.</p>}
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300" aria-label="Close">✕</button>
        </div>

        {!draft && (
          <div className="space-y-2">
            <p className="text-xs text-gray-400">On your bank&rsquo;s website, open the deposit and expand each check so its picture shows (the name on it is how Sollux knows whose it is). Take screenshots — as many as it takes — or print the page to PDF, and add them here. The pictures are read, not kept.</p>
            <label className="block rounded-lg border border-dashed border-white/15 px-4 py-6 text-center text-xs text-gray-400 cursor-pointer hover:border-amber-500/50"
              onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); setFiles(f => [...f, ...Array.from(e.dataTransfer.files)]); }}>
              <input type="file" multiple accept="image/*,application/pdf" className="hidden" onChange={e => setFiles(f => [...f, ...Array.from(e.target.files ?? [])])} />
              {files.length ? `${files.length} file${files.length === 1 ? '' : 's'}: ${files.map(f => f.name).join(', ')}` : 'Drop screenshots or a PDF here, or click to choose'}
            </label>
            <div className="flex gap-2 justify-end">
              {files.length > 0 && <button className="btn text-xs" onClick={() => setFiles([])} disabled={reading}>Clear</button>}
              <button className="btn btn-primary text-xs disabled:opacity-50" disabled={reading || !files.length} onClick={() => void read()}>{reading ? 'Reading the checks…' : 'Read the deposit'}</button>
            </div>
          </div>
        )}

        {draft && (
          <>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
              <span className="text-white text-sm font-semibold">{fmtMoney(draft.total ?? draft.checksSum)}</span>
              <span className="text-gray-400">{draft.postDate ? `posted ${fmtDate(draft.postDate)}` : 'no post date read'} · {draft.checks.length} check{draft.checks.length === 1 ? '' : 's'}{draft.bank ? ` · ${draft.bank}` : ''}</span>
              <span className="flex items-center gap-1.5 ml-auto">
                <span className="text-gray-500">Into</span>
                <select className="input-dark text-xs" value={account} onChange={e => setAccount(e.target.value)}>
                  <option value="">Pick the account…</option>
                  {accounts.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
                </select>
              </span>
            </div>
            {draft.problems.map(p => <p key={p} className="text-xs text-amber-400">{p}</p>)}
            {draft.recorded && !done && (
              <p className="text-xs text-amber-400">This deposit was recorded {fmtMoment(draft.recorded.at)}. <button className="underline" onClick={() => void undo(draft.recorded!.key)} disabled={saving}>Undo it</button> to record it again.</p>
            )}

            <div className="space-y-2">
              {rows.map(r => {
                // Only a check put on a tenant has to add up: one with none is left out.
                const off = !!r.leaseId && Math.abs(r.rent + r.utilities - r.amount) > 0.01;
                return (
                  <div key={r.key} className="rounded-lg px-3 py-2.5 text-xs" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.07)' }}>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <input type="checkbox" checked={r.include} onChange={e => set(r.key, { include: e.target.checked })} aria-label="Record this check" />
                      <span className="text-gray-500">#{r.index}</span>
                      <span className="text-white font-semibold">{fmtMoney(r.amount)}</span>
                      <span className="text-gray-400 min-w-0 flex-1 truncate">{[r.payer ? `from ${r.payer}` : 'no name read', r.checkNumber ? `check ${r.checkNumber}` : null, r.memo ? `"${r.memo}"` : null].filter(Boolean).join(' · ')}</span>
                      {r.matchedBy === 'amount' && <span className="text-amber-400/80">matched by amount — check the tenant</span>}
                      {r.matchedBy === 'close' && <span className="text-amber-400/80" title="The name on the check is closest to this tenant's (spelled a little differently, or the only one at this deposit's property)">closest name — check the tenant</span>}
                    </div>
                    <div className="mt-2 grid grid-cols-2 sm:grid-cols-[minmax(0,2fr)_auto_auto_auto] gap-2 items-end">
                      <label className="col-span-2 sm:col-span-1"><span className="block text-[11px] text-gray-500 mb-0.5">Tenant</span>
                        <LeasePicker leases={leases} value={r.leaseId ?? ''} emptyLabel="Not rent — leave it out" onChange={id => putOnLease(r, leases.find(x => x.id === id))} /></label>
                      <label><span className="block text-[11px] text-gray-500 mb-0.5">Rent for</span>
                        <input type="month" className="input-dark text-xs w-36" value={r.month ?? ''} onChange={e => set(r.key, { month: e.target.value })} disabled={!r.leaseId} /></label>
                      <label><span className="block text-[11px] text-gray-500 mb-0.5">Rent</span>
                        <input type="number" step="0.01" className="input-dark text-xs w-28" value={r.rent} disabled={!r.leaseId}
                          onChange={e => { const rent = r2(Math.max(0, Math.min(r.amount, Number(e.target.value) || 0))); set(r.key, { rent, utilities: r2(r.amount - rent) }); }} /></label>
                      <label><span className="block text-[11px] text-gray-500 mb-0.5">Utilities</span>
                        <input type="number" step="0.01" className="input-dark text-xs w-28" value={r.utilities} disabled={!r.leaseId}
                          onChange={e => { const utilities = r2(Math.max(0, Math.min(r.amount, Number(e.target.value) || 0))); set(r.key, { utilities, rent: r2(r.amount - utilities) }); }} /></label>
                    </div>
                    {(() => {
                      const lease = r.leaseId ? leases.find(l => l.id === r.leaseId) : undefined;
                      const onCheck = namesOnCheck(r.payer);
                      const tenantsOnLease = lease?.leaseTenants ?? [];
                      // The closest name, not the same one: the name on the check, put on the tenant with one tap.
                      const offerName = r.matchedBy === 'close' && lease && onCheck.length > 0 && tenantsOnLease.length === 1
                        && tenantsOnLease[0].tenant.fullName.trim().toLowerCase() !== onCheck[0].toLowerCase();
                      if (adding === r.key) return (
                        <QuickTenantForm payer={r.payer} leases={leases} defaultPropertyId={usualProperty} startMonth={r.month ?? (draft.postDate ?? '').slice(0, 7)}
                          onCancel={() => setAdding(null)}
                          onAdded={l => { setLeases(ls => [...ls, l]); putOnLease(r, l); setAdding(null); }} />
                      );
                      if (editing === r.key && lease) return (
                        <EditLeaseTenants lease={lease} payer={r.payer} onCancel={() => setEditing(null)} onSaved={updated => tenantsSaved(r, updated)} />
                      );
                      return (
                        <>
                          {offerName && (
                            <p className="mt-1.5 text-gray-400">
                              Closest name: <span className="text-white">{tenantsOnLease[0].tenant.fullName}</span>. If it&rsquo;s them,{' '}
                              <button type="button" disabled={renaming === r.key} onClick={() => void takeCheckName(r, lease!, onCheck)} className="text-amber-400 hover:text-amber-300 disabled:opacity-50">
                                {renaming === r.key ? 'saving…' : `update their name to “${onCheck[0]}”`}
                              </button>
                              {onCheck.length > 1 ? ` and add ${onCheck.slice(1).join(' & ')}` : ''}.
                            </p>
                          )}
                          <div className="mt-1.5 flex flex-wrap gap-x-4">
                            {lease && (
                              <button type="button" onClick={() => { setEditing(r.key); setAdding(null); }} className="text-amber-400 hover:text-amber-300" title="Fix a name spelled wrong, fill in a whole name, or add someone else on the check to the lease">
                                Edit tenant
                              </button>
                            )}
                            <button type="button" onClick={() => { setAdding(r.key); setEditing(null); }} className="text-amber-400 hover:text-amber-300" title="Someone not in Sollux yet: add them as a tenant and put this check on them">
                              + New tenant{!r.leaseId && r.payer ? ` — ${onCheck.join(' & ')}` : ''}
                            </button>
                          </div>
                        </>
                      );
                    })()}
                    {r.leaseId && (r.rentDue > 0 || r.utilitiesOwed > 0) && (
                      <p className="text-gray-500 mt-1">Owes {fmtMoney(r.rentDue)} rent for {r.month ? fmtDate(`${r.month}-01`, 'MMMM') : 'the month'}{r.utilitiesOwed > 0 ? ` and ${fmtMoney(r.utilitiesOwed)} in open utility invoices (paid oldest first)` : ''}.</p>
                    )}
                    {r.alreadyLogged && <p className="text-amber-400/90 mt-1">{r.alreadyLogged} — left out so it isn&rsquo;t counted twice. Tick it if this is a different check.</p>}
                    {off && <p className="text-red-400 mt-1">Rent and utilities add up to {fmtMoney(r.rent + r.utilities)}, not the check&rsquo;s {fmtMoney(r.amount)}.</p>}
                  </div>
                );
              })}
            </div>

            {err && <p className="text-xs text-red-400">{err}</p>}
            {done ? (
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-emerald-400">{done.text}</p>
                <div className="flex gap-2 shrink-0">
                  <button className="btn text-xs" disabled={saving} onClick={() => void undo(done.key)}>Undo</button>
                  <button className="btn btn-primary text-xs" onClick={onClose}>Done</button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-end gap-3">
                <span className="text-xs text-gray-400">{chosen.length} check{chosen.length === 1 ? '' : 's'} · {fmtMoney(totals.rent)} rent · {fmtMoney(totals.utilities)} utilities</span>
                <button className="btn text-xs" onClick={() => { setDraft(null); setRows([]); }}>Start over</button>
                <button className="btn btn-primary text-xs disabled:opacity-50" disabled={saving || !chosen.length || !!draft.recorded} onClick={() => void record()}>{saving ? 'Recording…' : `Record ${chosen.length} check${chosen.length === 1 ? '' : 's'}`}</button>
              </div>
            )}
          </>
        )}
      </div>
    </Overlay>
  );
}
