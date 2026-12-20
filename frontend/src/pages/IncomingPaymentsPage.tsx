import { useEffect, useMemo, useState } from 'react';
import DepositRead from '../components/income/DepositRead';
import CheckDeposits from '../components/income/CheckDeposits';
import BouncedChecks from '../components/income/BouncedChecks';
import { format } from 'date-fns';
import {
  getIncomingTransactions, syncIncomingTransactions, incomingEmailSyncState, matchIncomingTransaction,
  applyIncomingTransaction, applyIncomingSplit, getSplitFacts, ignoreIncomingTransaction, unignoreIncomingTransaction, undoIncomingTransaction, getLeases,
} from '../api/client';
import type { IncomingTransaction, IncomingTransactionStatus, Lease } from '../types';
import { fmtDate, thisMonthISO } from '../lib/date';
import PaymentSplit, { emptySplit, splitProblem, splitParts, type SplitDraft } from '../components/payments/PaymentSplit';
import ExtraChoice, { defaultExtra, extraSplit, type ExtraPick } from '../components/payments/ExtraChoice';
import LeasePicker from '../components/ui/LeasePicker';
import { useDataRefresh } from '../lib/dataChanged';

// Amounts come from the API as text (decimals) as often as numbers.
const money = (n: number | string) => Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

const CHANNEL_LABELS: Record<string, string> = {
  ZELLE: 'Zelle', VENMO: 'Venmo', PAYPAL: 'PayPal', CASH_APP: 'Cash App', APPLE_CASH: 'Apple Cash',
  CHECK: 'Check', ACH: 'ACH', DEPOSIT: 'Deposit', OTHER: 'Other',
};

const FILTERS: { key: IncomingTransactionStatus | 'ALL'; label: string }[] = [
  { key: 'ALL', label: 'All' },
  { key: 'SUGGESTED', label: 'Suggested' },
  { key: 'UNMATCHED', label: 'Unmatched' },
  { key: 'APPLIED', label: 'Applied' },
  { key: 'IGNORED', label: 'Ignored' },
];

export default function IncomingPaymentsPage({ embedded }: { embedded?: boolean } = {}) {
  const [transactions, setTransactions] = useState<IncomingTransaction[]>([]);
  const [leases, setLeases] = useState<Lease[]>([]);
  const [filter, setFilter] = useState<IncomingTransactionStatus | 'ALL'>('SUGGESTED');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [readingDeposit, setReadingDeposit] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);

  const load = async () => {
    const [tx, l] = await Promise.all([
      getIncomingTransactions(filter === 'ALL' ? undefined : filter),
      // Active and pending: a new tenant's move-in money comes before the lease starts.
      getLeases().then(ls => ls.filter(l => l.status === 'ACTIVE' || l.status === 'PENDING')),
    ]);
    setTransactions(tx);
    setLeases(l);
  };

  useEffect(() => { setLoading(true); load().finally(() => setLoading(false)); }, [filter]);
  useDataRefresh(load);

  async function handleSync() {
    setSyncing(true);
    setSyncMsg(null);
    try {
      const result = await syncIncomingTransactions();
      const bank = result.errors.length > 0
        ? `Bank feed: ${result.itemsSynced} account(s), ${result.added} new — ${result.errors.join('; ')}`
        : `Bank feed: ${result.itemsSynced} account(s), ${result.added} new.`;
      const auto = result.autoApplied ? ` ${result.autoApplied} waiting payment${result.autoApplied === 1 ? '' : 's'} logged as rent (sender names the tenant).` : '';
      if (!result.emailJobId) {
        setSyncMsg(`${bank}${auto} No mailbox is connected, so Zelle and Venmo emails were not read (Settings → Gmail).`);
        await load();
        return;
      }
      setSyncMsg(`${bank}${auto} Reading ${result.mailboxes} mailbox${result.mailboxes === 1 ? '' : 'es'} for Zelle, Venmo and Cash App emails…`);
      await load();
      // The mailbox read runs on the workers; wait for it (up to 3 minutes).
      for (let i = 0; i < 45; i++) {
        await new Promise(r => setTimeout(r, 4000));
        const st = await incomingEmailSyncState(result.emailJobId, result.startedAt).catch(() => null);
        if (!st?.done) continue;
        const found = st.payments.map(p => p.detail).filter(Boolean);
        setSyncMsg(`${bank}${auto} ${st.failed ? `Email read failed: ${st.failed}` : found.length
          ? `Email: ${found.join(' · ')}`
          : 'Email: no new payment emails since the last read.'}`);
        await load();
        return;
      }
      setSyncMsg(`${bank} Email is still being read — the workers may be busy or off (Settings → AI usage shows their status). New payments will show here when it finishes.`);
    } finally {
      setSyncing(false);
    }
  }

  async function handleMatch(id: string, leaseId: string) {
    await matchIncomingTransaction(id, leaseId || null);
    load();
  }
  // The rent month each payment is applied to; starts at what Sollux reads from it.
  const [months, setMonths] = useState<Record<string, string>>({});
  // An overpayment with back rent or utilities owed: the plan the API answered with, until the owner chooses.
  const [asking, setAsking] = useState<Record<string, { note: string; extra: number; arrears: number; utilitiesOwed: number; nextMonth: string }>>({});
  // Rent or utilities: starts at utilities when the memo says so or the amount is an open utility invoice's.
  // Split: one transfer that is several things (a move-in's rent and deposit, rent with utilities or the late fee).
  type Kind = 'rent' | 'utilities' | 'split';
  const [kinds, setKinds] = useState<Record<string, Kind>>({});
  const kindOf = (tx: IncomingTransaction): Kind => kinds[tx.id] ?? (tx.utilities?.suggested ? 'utilities' : tx.deposit?.suggested ? 'split' : 'rent');
  // Each split as typed, filled in from what the tenant owes (components/payments/PaymentSplit.tsx).
  const [splits, setSplits] = useState<Record<string, SplitDraft>>({});
  const splitOf = (tx: IncomingTransaction) => splits[tx.id] ?? emptySplit;
  const monthOf = (tx: IncomingTransaction) => months[tx.id] ?? tx.forMonth ?? thisMonthISO();
  // Rent over what the month owes: what the extra is for (next month, back rent, utilities, a late fee, something else).
  const [extraPicks, setExtraPicks] = useState<Record<string, ExtraPick>>({});
  const extraOf = (tx: IncomingTransaction): number => {
    if (kindOf(tx) !== 'rent' || !tx.matchedLeaseId) return 0;
    const due = asking[tx.id] ? Number(tx.amount) - asking[tx.id].extra : tx.deposit?.rentDue;
    return due != null && Number(tx.amount) > due + 0.5 ? Math.round((Number(tx.amount) - due) * 100) / 100 : 0;
  };
  const pickOf = (tx: IncomingTransaction) => extraPicks[tx.id] ?? defaultExtra(asking[tx.id]?.arrears ?? tx.deposit?.arrears ?? 0);
  // The invoice a utility payment goes on: the open one it pays, unless the owner picks another (a paid one is replaced).
  const [invoicePick, setInvoicePick] = useState<Record<string, string>>({});
  const invoiceOf = (tx: IncomingTransaction) => invoicePick[tx.id] ?? tx.utilities?.invoiceId ?? '';
  async function handleApply(tx: IncomingTransaction, extraTo?: 'next' | 'arrears' | 'utilities') {
    const chosen = months[tx.id];
    try {
      // Only a month the owner changed is sent; the one Sollux read is what it records anyway.
      const inv = kindOf(tx) === 'utilities' ? tx.utilities?.invoices.find(i => i.id === invoiceOf(tx)) : undefined;
      if (inv?.status === 'PAID' && !confirm(`The ${inv.label} invoice is already paid. Use this payment in place of what is logged on it (${money(inv.paid)})? The earlier payment is removed.`)) return;
      const kind = kindOf(tx);
      // Over what the month owes, with the extra's use chosen: logged as the month's rent and the extra where it goes,
      // the month's figure read fresh for the month picked.
      if (kind === 'rent' && !extraTo && tx.matchedLeaseId && extraOf(tx) > 0) {
        const f = await getSplitFacts(tx.matchedLeaseId, monthOf(tx));
        const monthDue = Math.min(Number(tx.amount), Math.round((f.rentOwed + f.feeOwed) * 100) / 100);
        const extra = Math.round((Number(tx.amount) - monthDue) * 100) / 100;
        if (extra > 0.005) {
          await applyIncomingSplit(tx.id, extraSplit(pickOf(tx), monthDue, extra, monthOf(tx)));
          setAsking(a => { const n = { ...a }; delete n[tx.id]; return n; });
          load();
          return;
        }
      }
      if (kind === 'split') {
        const problem = splitProblem(splitOf(tx), Number(tx.amount));
        if (problem) { alert(problem); return; }
        await applyIncomingSplit(tx.id, splitParts(splitOf(tx), monthOf(tx)));
      } else {
        await applyIncomingTransaction(tx.id, chosen && chosen !== tx.forMonth ? chosen : undefined, extraTo, kind, invoiceOf(tx) || null);
      }
      setAsking(a => { const n = { ...a }; delete n[tx.id]; return n; });
    } catch (e: any) {
      const plan = e?.response?.status === 409 ? e.response.data?.plan : null;
      if (plan) setAsking(a => ({ ...a, [tx.id]: plan }));
      else alert(e?.response?.data?.error ?? 'Could not apply it.');
    }
    load();
  }
  async function handleIgnore(id: string) {
    await ignoreIncomingTransaction(id);
    load();
  }
  async function handleUnignore(id: string) {
    await unignoreIncomingTransaction(id);
    load();
  }
  // Applied to the wrong tenant (or not rent): what it logged is removed, the sender's name saved on that lease is
  // forgotten, and it comes back here unmatched to apply to the right one.
  async function handleUndo(tx: IncomingTransaction) {
    const who = tx.matchedLease?.leaseTenants.map(lt => lt.tenant.fullName).join(', ') || 'this tenant';
    if (!confirm(`Undo this ${money(tx.amount)} payment? What it logged for ${who} is removed (their balance goes back to what it was), and it comes back here to apply to the right tenant.`)) return;
    try {
      const r = await undoIncomingTransaction(tx.id);
      if (r.kept > 0) alert('It was linked to a payment you had logged by hand; that payment is kept — delete it on the tenant\'s payment history if it was wrong too.');
      setFilter(f => (f === 'APPLIED' ? 'ALL' : f));
    } catch (e: any) { alert(e?.response?.data?.error ?? 'Could not undo it.'); }
    load();
  }

  return (
    <div className={embedded ? '' : 'p-6 max-w-4xl mx-auto'}>
      {!embedded && (
        <div className="mb-4">
          <h1 className="text-xl font-semibold text-white">Incoming Payments</h1>
          <p className="text-sm text-gray-400 mt-0.5">Transfers, checks and deposits into your watched bank accounts, matched to tenants</p>
        </div>
      )}

      <div className="flex items-center justify-between mb-4">
        <div className="flex gap-1">
          {FILTERS.map(f => (
            <button key={f.key} onClick={() => setFilter(f.key)}
              className={`text-xs px-3 py-1.5 rounded-full transition-colors ${
                filter === f.key ? 'bg-amber-500/20 text-amber-400' : 'text-gray-500 hover:text-gray-300'
              }`}>
              {f.label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          {/* The bank sends a deposit of several checks as one total: read the checks from its deposit details. */}
          <button onClick={() => setReadingDeposit(true)} className="btn text-xs px-3 py-1.5">Read a bank deposit…</button>
          <button onClick={handleSync} disabled={syncing} className="btn-primary text-xs px-3 py-1.5 disabled:opacity-50">
            {syncing ? 'Syncing…' : 'Sync now'}
          </button>
        </div>
      </div>
      {readingDeposit && <DepositRead onClose={() => setReadingDeposit(false)} />}
      {/* Check deposits the bank showed as one total: worked out into tenants, or read. */}
      <BouncedChecks />
      <CheckDeposits />

      {syncMsg && <p className="text-xs text-gray-500 mb-3">{syncMsg}</p>}
      <p className="text-xs text-gray-600 mb-3">Choosing the tenant saves the sender's name on their lease; from then on their payments are logged as rent automatically when the amount is no more than they owe and the memo doesn't say it's for something else. Anything else waits here.</p>

      {loading ? (
        <p className="text-sm text-gray-500 py-8 text-center">Loading…</p>
      ) : transactions.length === 0 ? (
        <p className="text-sm text-gray-500 py-8 text-center">
          No {filter === 'ALL' ? '' : filter.toLowerCase()} transactions. Payments from Zelle, Venmo and Cash App emails in your connected Gmail land here, and so do transfers into bank accounts with "Watch for rent payments" on (Settings → Banking).
        </p>
      ) : (
        <div className="space-y-2">
          {transactions.map(tx => (
            <div key={tx.id} className="rounded-xl p-3" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
              <div className="flex items-center justify-between mb-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs px-1.5 py-0.5 rounded bg-white/10 text-gray-300">{CHANNEL_LABELS[tx.channel ?? 'OTHER']}</span>
                  <span className="text-xs text-gray-500">{fmtDate(tx.date, 'MMM d, yyyy')}</span>
                  <span className="text-xs text-gray-600">
                    · {tx.bankAccount?.name ?? (tx.depositLast4 ? `account …${tx.depositLast4}` : 'account not named')}
                    {tx.source === 'email' && ' · from email'}
                  </span>
                </div>
                <p className="text-sm font-semibold text-emerald-500">{money(tx.amount)}</p>
              </div>
              {/* The whole descriptor and memo on hover (a tap unfolds it on a phone: lib/fullText.ts). */}
              <p className="text-xs text-gray-500 mb-2 truncate"
                title={[tx.name, tx.memo && `“${tx.memo}”`, tx.confirmation && `conf. ${tx.confirmation}`].filter(Boolean).join(' · ')}>
                {tx.name}
                {tx.memo && <span className="text-gray-400"> · “{tx.memo}”</span>}
                {tx.confirmation && <span className="text-gray-600"> · conf. {tx.confirmation}</span>}
              </p>

              {tx.reviewNote && !asking[tx.id] && (tx.status === 'APPLIED' || kindOf(tx) === 'rent') && (
                <p className={`text-xs mb-2 ${tx.status === 'APPLIED' ? 'text-sky-400' : 'text-amber-400'}`}>{tx.reviewNote}</p>
              )}
              {/* The overpayment question is about rent: choosing rent + deposit or utilities answers it. */}
              {asking[tx.id] && tx.status !== 'APPLIED' && kindOf(tx) === 'rent' && (
                <p className="text-xs text-amber-300 mb-1.5">{asking[tx.id].note} Say what it is for below, then Apply.</p>
              )}
              {tx.status !== 'APPLIED' && tx.status !== 'IGNORED' && extraOf(tx) > 0 && (
                <div className="mb-2">
                  <ExtraChoice extra={extraOf(tx)} arrears={asking[tx.id]?.arrears ?? tx.deposit?.arrears ?? 0}
                    value={pickOf(tx)} onChange={v => setExtraPicks(m => ({ ...m, [tx.id]: v }))} />
                </div>
              )}
              <div className="flex items-center gap-2 flex-wrap">
                {tx.status === 'APPLIED' ? (
                  <p className="text-xs text-emerald-500">
                    Applied to {tx.matchedLease?.leaseTenants.map(lt => lt.tenant.fullName).join(', ')} ({tx.matchedLease?.unit.property.nickname || tx.matchedLease?.unit.property.address})
                    {' · '}<button onClick={() => void handleUndo(tx)} className="text-amber-400 hover:text-amber-300 font-medium" title="Applied to the wrong tenant, or not rent: remove what it logged and apply it again">Undo</button>
                  </p>
                ) : tx.status === 'IGNORED' ? (
                  <p className="text-xs text-gray-600">Ignored · <button onClick={() => void handleUnignore(tx.id)} className="text-amber-400 hover:text-amber-300 font-medium">Undo</button></p>
                ) : (
                  <>
                    <LeasePicker
                      className="flex-1 min-w-[16rem]"
                      leases={leases}
                      value={tx.matchedLeaseId ?? ''}
                      onChange={v => handleMatch(tx.id, v)}
                      emptyLabel="— No tenant matched —"
                    />
                    <select className="field-input text-xs w-auto flex-shrink-0" value={kindOf(tx)} title="Rent, or paying back utilities (recorded on the lease's open utility invoice)"
                      onChange={e => setKinds(k => ({ ...k, [tx.id]: e.target.value as Kind }))}>
                      <option value="rent">Rent</option>
                      <option value="split">Split: rent, deposit, utilities, fee</option>
                      <option value="utilities">Utilities</option>
                    </select>
                    {kindOf(tx) === 'utilities' ? (
                      tx.utilities?.invoices.length ? (
                        <select className="field-input text-xs w-auto max-w-[16rem] flex-shrink-0" value={invoiceOf(tx)}
                          title="The utility invoice this pays. Picking a paid one replaces the payment that closed it."
                          onChange={e => setInvoicePick(p => ({ ...p, [tx.id]: e.target.value }))}>
                          {!invoiceOf(tx) && <option value="">Pick an invoice…</option>}
                          {tx.utilities.invoices.map(i => (
                            <option key={i.id} value={i.id}>
                              {i.label} · {i.status === 'PAID' ? `paid ${money(i.paid)} — replace` : `${money(i.outstanding)} open`}{Math.abs(i.total - tx.amount) < 0.5 ? ' ✓ matches' : ''}
                            </option>
                          ))}
                        </select>
                      ) : <span className="text-xs text-gray-500 flex-shrink-0">no utility invoices on this lease</span>
                    ) : tx.forMonth && (
                      <label className="flex items-center gap-1 text-xs text-gray-500 flex-shrink-0" title="The month's rent this payment is for. It pays that month first, before older balances.">
                        for
                        <input type="month" className="field-input text-xs w-[9.5rem]" value={months[tx.id] ?? tx.forMonth}
                          onChange={e => e.target.value && setMonths(m => ({ ...m, [tx.id]: e.target.value }))} />
                      </label>
                    )}
                    <button
                      disabled={!tx.matchedLeaseId}
                      onClick={() => handleApply(tx)}
                      className="text-xs text-amber-400 hover:text-amber-300 disabled:opacity-30 disabled:cursor-not-allowed flex-shrink-0"
                    >Apply</button>
                    <button onClick={() => handleIgnore(tx.id)} className="text-xs text-red-500 hover:text-red-400 flex-shrink-0"
                      title={tx.source === 'email' ? `Not rent. Later emails from ${tx.name} are ignored too.` : 'Not rent'}>Ignore</button>
                  </>
                )}
              </div>
              {tx.status !== 'APPLIED' && tx.status !== 'IGNORED' && kindOf(tx) === 'split' && tx.matchedLeaseId && (
                <div className="mt-2 max-w-md">
                  <PaymentSplit leaseId={tx.matchedLeaseId} total={Number(tx.amount)} month={monthOf(tx)}
                    value={splitOf(tx)} onChange={v => setSplits(m => ({ ...m, [tx.id]: v }))} />
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
