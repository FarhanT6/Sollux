import UrgentNotices from '../components/UrgentNotices';
import NeedsYou from '../components/NeedsYou';
import TodoPreview from '../components/todos/TodoPreview';
import { SetupNudge } from '../components/SetupChecklist';
import { markLoad } from '../lib/loadTiming';
import { monthRentDue } from '../lib/rentDue';
import { rentByDueDate, ordinalDay, pctOf } from '../lib/rentCollected';
import { useEffect, useState, useRef, useCallback } from 'react';
import { CategoryGlyph } from '../ios';
import { Link } from 'react-router-dom';
import { useUser } from '@clerk/clerk-react';
import { previousOverview, getDashboardSummary, getRecentActivity, getInsights, getPlaidItems, getBankAccounts, getLeases, getRentPayments, updateBankAccount, getWallets, type WalletsT } from '../api/client';
import { moneyPicture, moneyTiles, balanceOf } from '../lib/moneyPicture';
import type { DashboardSummary, AIInsight, BankAccount, Lease, RentPayment } from '../types';
import type { PlaidItem } from '../api/client';
import { StatCard, InsightCard, Skeleton, EmptyState } from '../components/ui';
import { format } from 'date-fns';
import AddPropertyModal from '../components/property/AddPropertyModal';
import { fmtDate, todayISO } from '../lib/date';
import { rentDueState, dueLabel, DUE_ORDER } from '../lib/rentDueState';
import AskSollux from '../components/AskSollux';
import { useDataRefresh } from '../lib/dataChanged';


export default function DashboardPage() {
  const { user } = useUser();
  const [summary, setSummary] = useState<DashboardSummary | null>(() => previousOverview() ?? null);
  const [activity, setActivity] = useState<any>(null);
  const [insights, setInsights] = useState<AIInsight[]>([]);
  const [plaidItems, setPlaidItems] = useState<PlaidItem[]>([]);
  const [manualAccounts, setManualAccounts] = useState<BankAccount[]>([]);
  const [loading, setLoading] = useState(!summary);
  const [summaryFailed, setSummaryFailed] = useState(false);
  const [showAddProperty, setShowAddProperty] = useState(false);

  // AI search bar state
  const [leases, setLeases] = useState<Lease[]>([]);
  const [rentPayments, setRentPayments] = useState<RentPayment[]>([]);
  const [showDue, setShowDue] = useState(false);

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  // Each part shows as soon as its own data is in; they used to wait for the slowest of seven.
  const [loadingActivity, setLoadingActivity] = useState(true);
  const [loadingInsights, setLoadingInsights] = useState(true);
  const [loadingRent, setLoadingRent] = useState(true);
  const revision = useRef(0);
  const loadAll = useCallback(async () => {
    const id = ++revision.current;
    try {
      const next = await getDashboardSummary();
      if (revision.current !== id) return;
      setSummary(next);
      setSummaryFailed(false);
      markLoad('shown');
    } catch {
      if (revision.current !== id) return;
      setSummaryFailed(true);
    }
    setLoading(false);
    // Keep secondary cards out of the opening summary's connection queue.
    getRecentActivity().then(setActivity).catch(() => {}).finally(() => setLoadingActivity(false));
    getInsights({ unread: true, limit: 4 }).then(i => setInsights(i.slice(0, 4))).catch(() => {}).finally(() => setLoadingInsights(false));
    // This month's rent only: the whole payment history was most of what the page downloaded.
    const monthStart = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01`;
    Promise.all([getLeases({ status: 'ACTIVE', view: 'rent' }).catch(() => []), getRentPayments({ since: monthStart }).catch(() => [])])
      .then(([ls, rp]) => { setLeases(ls as Lease[]); setRentPayments(rp as RentPayment[]); })
      .finally(() => setLoadingRent(false));
    Promise.all([getPlaidItems().catch(() => []), getBankAccounts().catch(() => [])]).then(([p, ba]) => {
      setPlaidItems(p as PlaidItem[]);
      const plaidIds = new Set((p as PlaidItem[]).flatMap((pi: PlaidItem) => pi.accounts.map((ac: any) => ac.id)));
      setManualAccounts((ba as any[]).filter((ac: any) => !ac.plaidAccountId && !plaidIds.has(ac.id)));
    });
  }, []);
  useEffect(() => { void loadAll(); return () => { revision.current++; }; }, [loadAll]);
  // A payment logged, a bill marked paid, in another part of the app or another tab: the Overview follows.
  useDataRefresh(loadAll);

  return (
    <div>
      {summaryFailed && <div role="status" className="px-8 pt-4 text-amber-400">
        {summary ? 'Showing the last overview. Refresh failed.' : 'Overview unavailable.'}
        <button className="btn ml-3" onClick={loadAll}>Retry overview</button>
      </div>}
      {/* Top bar */}
      <div className="px-8 pt-10 pb-6 flex items-end justify-between gap-3">
        <div>
          <h1 className="text-[28px] leading-9 font-semibold text-white tracking-tight">
            {greeting}, {user?.firstName || 'there'}
          </h1>
          <p className="text-sm text-gray-500 mt-1">
            {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
            {summary?.billsDueSoon ? ` — ${summary.billsDueSoon} bill${summary.billsDueSoon === 1 ? '' : 's'} due this week` : ''}
          </p>
        </div>
        <button onClick={() => setShowAddProperty(true)} className="btn btn-primary text-sm">
          Add property
        </button>
      </div>

      <div className="px-8 pb-8">
        {/* Shut-off and cancellation notices come before everything else. */}
        <UrgentNotices className="mb-5" />
        {/* Everything waiting on the owner, in one list. */}
        {!loading && <NeedsYou className="mb-3" />}
        {/* The first few to-dos across the properties (Home → To do has them all). */}
        {!loading && <TodoPreview className="mb-3" />}
        {!loading && <SetupNudge className="mb-6" />}
        {/* Stats */}
        <p className="section-label mb-2">Portfolio summary</p>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-10">
          {summaryFailed && !summary ? null : loading ? Array(4).fill(0).map((_, i) => <Skeleton key={i} className="h-20" />) : (
            <>
              <StatCard
                label="Total due this month"
                value={`$${summary?.monthlyTotal?.toLocaleString('en-US', { minimumFractionDigits: 0 }) ?? '—'}`}
                sub="Across all utility accounts"
                subColor="neutral"
              />
              <StatCard
                label="Properties tracked"
                value={summary?.totalProperties ?? '—'}
                sub={`${summary?.totalUtilityAccounts ?? 0} utility accounts`}
                subColor="neutral"
              />
              <div className="relative">
                <button
                  type="button"
                  onClick={() => summary?.billsDueSoon && setShowDue(v => !v)}
                  className="stat-card w-full text-left"
                  style={{ cursor: summary?.billsDueSoon ? 'pointer' : 'default' }}
                  aria-expanded={showDue}
                >
                  <p className="text-xs text-gray-500 mb-1">Bills due this week</p>
                  <p className="text-xl font-semibold text-white leading-none">{summary?.billsDueSoon ?? '—'}</p>
                  <p className={`text-xs mt-1 flex items-center gap-1 ${summary?.billsDueSoon ? 'text-red-400' : 'text-gray-500'}`}>
                    {summary?.billsDueSoon ? 'Needs attention' : 'All clear'}
                    {!!summary?.billsDueSoon && <span className="text-gray-500">{showDue ? '▴' : '▾'}</span>}
                  </p>
                </button>
                {showDue && !!summary?.billsDueSoonList?.length && (
                  <div className="absolute left-0 right-0 z-20 mt-1 rounded-xl overflow-hidden shadow-2xl" style={{ background: '#151515', border: '1px solid rgba(255,255,255,0.1)', minWidth: 320 }}>
                    {summary.billsDueSoonList.map(b => (
                      <Link
                        key={b.id}
                        to={`/properties/${b.propertyId}/utilities/${b.accountId}`}
                        className="flex items-center justify-between gap-3 px-3 py-2 hover:bg-white/5"
                        style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}
                        onClick={() => setShowDue(false)}
                      >
                        <div className="min-w-0">
                          <p className="text-xs text-white truncate">{b.propertyLabel}</p>
                          <p className="text-[11px] text-gray-500 truncate">{b.providerName} · due {fmtDate(b.dueDate, 'MMM d')}</p>
                        </div>
                        <div className="text-right flex-shrink-0">
                          <p className="text-xs font-medium text-white">${(b.amountDue ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2 })}</p>
                          {!!b.pastDueCarried && b.pastDueCarried > 0 && <p className="text-[11px] text-red-400">+${b.pastDueCarried.toLocaleString('en-US', { minimumFractionDigits: 2 })} past due</p>}
                        </div>
                      </Link>
                    ))}
                    <Link to="/bills" className="block px-3 py-2 text-xs text-gray-400 hover:text-white" onClick={() => setShowDue(false)}>All bills →</Link>
                  </div>
                )}
              </div>
              <StatCard
                label="AI alerts"
                value={summary?.unreadInsights ?? '—'}
                sub={summary?.alertInsights ? `${summary.alertInsights} urgent` : 'All reviewed'}
                subColor={summary?.alertInsights ? 'red' : 'neutral'}
              />
            </>
          )}
        </div>

        {/* Cash Position */}
        {(plaidItems.length > 0 || manualAccounts.length > 0) && <CashPositionCard items={plaidItems} manualAccounts={manualAccounts} />}

        {/* Rent */}
        {!loadingRent && leases.length > 0 && <RentSummaryCard leases={leases} payments={rentPayments} />}

        {/* Ask Sollux */}
        <div className="mb-10"><AskSollux /></div>

        {/* Two column layout */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-5">
          {/* Upcoming bills */}
          <div className="col-span-3">
            <div className="flex items-center justify-between mb-2.5">
              <p className="section-label">My properties</p>
              <Link to="/properties" className="text-[13px] text-gray-400 hover:text-white transition-colors">View all →</Link>
            </div>
            {loadingActivity ? (
              <div className="space-y-2">{Array(4).fill(0).map((_, i) => <Skeleton key={i} className="h-16" />)}</div>
            ) : activity?.upcomingBills?.length === 0 ? (
              <EmptyState title="No properties yet" body="Add your first property to get started." />
            ) : (
              <div className="space-y-2">
                {(activity?.upcomingBills || []).map((bill: any) => (
                  <Link
                    key={bill.id}
                    to={`/properties/${bill.utilityAccount?.property?.id || ''}`}
                    className="card p-3 flex items-center gap-3 hover:border-gold-300 transition-colors block"
                  >
                    <div className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 text-gray-400"
                      style={{ background: 'rgba(255,255,255,0.06)' }}>
                      <CategoryGlyph category="HOA" size={17} />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-white truncate">
                        {bill.utilityAccount?.property?.nickname || bill.utilityAccount?.property?.address}
                      </p>
                      <p className="text-xs text-gray-500">
                        {bill.utilityAccount?.providerName} · Due {bill.dueDate ? fmtDate(bill.dueDate, 'MMM d') : '—'}
                      </p>
                    </div>
                    <div className="text-right flex-shrink-0">
                      <p className="text-sm font-semibold text-white">${Number(bill.amountDue).toFixed(2)}</p>
                      <span className="pill pill-amber text-xs">Due soon</span>
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>

          {/* AI Insights panel */}
          <div className="col-span-2">
            <div className="flex items-center justify-between mb-2.5">
              <p className="section-label">AI insights</p>
              <Link to="/insights" className="text-[13px] text-gray-400 hover:text-white transition-colors">View all →</Link>
            </div>
            {loadingInsights ? (
              <div className="space-y-2">{Array(3).fill(0).map((_, i) => <Skeleton key={i} className="h-24" />)}</div>
            ) : insights.length === 0 ? (
              <EmptyState title="All clear" body="No new alerts. Sollux is monitoring your accounts." />
            ) : (
              <div>
                {insights.map(insight => (
                  <InsightCard key={insight.id} insight={insight} />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      {showAddProperty && <AddPropertyModal onClose={() => setShowAddProperty(false)} />}
    </div>
  );
}

// ── Cash Position Card ────────────────────────────────────────────────────────

const money = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });

function EyeIcon({ hidden }: { hidden: boolean }) {
  return hidden ? (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/>
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/>
      <line x1="1" y1="1" x2="23" y2="23"/>
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
      <circle cx="12" cy="12" r="3"/>
    </svg>
  );
}

function CashPositionCard({ items, manualAccounts }: { items: PlaidItem[]; manualAccounts: any[] }) {
  const [hidden, setHidden] = useState(() => sessionStorage.getItem('sollux_bal_vis') !== '1');
  // Names set here show at once, before the next load.
  const [named, setNamed] = useState<Record<string, string | null>>({});
  async function rename(acct: any) {
    const current = named[acct.id] !== undefined ? named[acct.id] : acct.nickname;
    const next = window.prompt(`What is x${acct.last4 ?? ''} for? (e.g. Personal, Elm Grove account)\n${acct.name}`, current ?? '');
    if (next === null) return;
    const value = next.trim() || null;
    setNamed(m => ({ ...m, [acct.id]: value }));
    try { await updateBankAccount(acct.id, { nickname: value }); } catch { setNamed(m => ({ ...m, [acct.id]: current ?? null })); }
  }
  // Cash, checks on hand and app balances count toward the total (loaded on their own, after the first screen).
  const [wallets, setWallets] = useState<WalletsT | null>(null);
  useEffect(() => { void getWallets().then(setWallets).catch(() => {}); }, []);
  // Banks + cash, checks & apps: the same total as Settings → Banking and Cash, checks & apps.
  const picture = moneyPicture([...items.flatMap(i => i.accounts), ...manualAccounts] as any[], wallets);
  const grandTotal  = picture.total;
  const creditAccounts = picture.credit.accounts;
  const creditTotal = picture.credit.total;

  const lastSync = items.map(i => i.lastSyncedAt).filter(Boolean).sort().at(-1);
  const mask = '••••';

  const buckets = moneyTiles(picture).map(t => ({ label: t.label, total: t.total, sub: t.sub, to: t.to }));

  const allDisplayAccounts = [...picture.banks.accounts, ...picture.handTyped.accounts, ...creditAccounts];

  return (
    <div className="mb-10">
      <div className="flex items-center justify-between mb-2.5">
        <p className="section-label">Cash position</p>
        <Link to="/settings?tab=banking" className="text-[13px] text-gray-400 hover:text-white transition-colors">Manage accounts →</Link>
      </div>
      <div className="card p-4">
        {/* Grand total + toggle */}
        <div className="flex items-start justify-between mb-4">
          <div>
            <div className="flex items-center gap-1.5 mb-0.5">
              <p className="text-xs text-gray-400">Total available</p>
              <button
                onClick={() => setHidden(h => { const next = !h; sessionStorage.setItem('sollux_bal_vis', next ? '0' : '1'); return next; })}
                className="text-gray-600 hover:text-gray-400 transition-colors"
                title={hidden ? 'Show balances' : 'Hide balances'}
              >
                <EyeIcon hidden={hidden} />
              </button>
            </div>
            <p className="text-2xl font-semibold text-white">{hidden ? '••••••' : money(grandTotal)}</p>
            {creditAccounts.length > 0 && (
              <p className="text-xs text-gray-500 mt-0.5">
                {hidden ? mask : money(creditTotal)} credit outstanding
              </p>
            )}
          </div>
          {lastSync && (
            <span className="text-xs text-gray-600">Synced {new Date(lastSync).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
          )}
        </div>

        {/* 3-bucket breakdown */}
        {buckets.length > 1 && (
          <div className="grid gap-2 mb-4" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))' }}>
            {buckets.map(b => (
              <Link key={b.label} to={b.to} className="rounded-lg p-2.5 hover:bg-white/[0.06] transition-colors" style={{ background: 'rgba(255,255,255,0.04)' }}>
                <p className="text-xs text-gray-500 mb-1">{b.label}</p>
                <p className="text-sm font-semibold text-white">{hidden ? mask : money(b.total)}</p>
                <p className="text-xs text-gray-600 mt-0.5 truncate" title={b.sub}>{b.sub}</p>
              </Link>
            ))}
          </div>
        )}

        {/* Individual account chips */}
        <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
          {allDisplayAccounts.slice(0, 8).map((acct: any) => {
            const displayBal = balanceOf(acct, acct.accountType === 'CREDIT_CARD' ? 'ledger' : 'available');
            return (
              <div key={acct.id} className="rounded-lg p-2.5" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.05)' }}>
                {/* "x1234 · Personal" rather than the bank's long product name; the full name on hover, a click names it. */}
                {(() => {
                  const nick = named[acct.id] !== undefined ? named[acct.id] : acct.nickname;
                  return (
                    <button onClick={() => void rename(acct)} className="block w-full text-left text-xs text-gray-400 hover:text-gray-200 truncate mb-0.5" title={`${acct.name} — click to name it`}>
                      {acct.last4 ? `x${acct.last4}` : String(acct.name ?? '').replace(/[^\x20-\x7E]/g, '').trim()}
                      {nick ? <span className="text-gray-300"> · {nick}</span> : <span className="text-amber-500/80"> · + name</span>}
                    </button>
                  );
                })()}
                {acct.ownerLabel && <p className="text-xs text-amber-500/70 mb-0.5">{acct.ownerLabel}</p>}
                <p className={`text-sm font-semibold ${acct.accountType === 'CREDIT_CARD' ? 'text-red-400' : 'text-white'}`}>
                  {hidden ? mask : acct.accountType === 'CREDIT_CARD' ? `(${money(displayBal)})` : money(displayBal)}
                </p>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}


/**
 * Rent, the way the utility cards already show bills: what the roll expects
 * this month, what has come in against it, who has not paid yet, and what is
 * owed from before. Paid means a received payment whose period is this
 * month, the same rule the rent roll uses when it logs one.
 */
const ordinal = (n: number) => {
  const r = n % 100;
  if (r >= 11 && r <= 13) return `${n}th`;
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;
};

function RentSummaryCard({ leases, payments }: { leases: Lease[]; payments: RentPayment[] }) {
  // Eight at first; "Show all" opens the rest here, the rent roll has the detail.
  const [showAll, setShowAll] = useState(false);
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

  const paidByLease = new Map<string, number>();
  for (const p of payments) {
    if (p.status !== 'RECEIVED') continue;
    if (String(p.periodDate).slice(0, 7) !== ym) continue;
    // The part sent to arrears paid down the balance, not this month.
    paidByLease.set(p.leaseId, (paidByLease.get(p.leaseId) ?? 0) + Number(p.amount) - Number(p.appliedToArrears ?? 0));
  }
  // This month's rent plus any late fee charged on it.
  const dueFor = (l: Lease) => monthRentDue(l, ym)
    + (l.rentCharges ?? []).filter(c => String(c.periodDate).slice(0, 7) === ym).reduce((s, c) => s + Number(c.amount), 0);

  const expected = leases.reduce((s, l) => s + monthRentDue(l, ym), 0);
  const collected = leases.reduce((s, l) => s + Math.min(paidByLease.get(l.id) ?? 0, monthRentDue(l, ym)), 0);
  const arrears = leases.reduce((s, l) => s + Number(l.arrearsBalance ?? 0), 0);
  const unpaid = leases
    .filter(l => (paidByLease.get(l.id) ?? 0) + 0.01 < dueFor(l))
    .map(l => ({
      lease: l,
      remaining: dueFor(l) - (paidByLease.get(l.id) ?? 0),
      // Not due before the due day, due through the grace days, late after them (lib/rentDueState.ts).
      due: rentDueState({ month: ym, dueDay: l.rentDueDay, graceDays: l.lateFeeGraceDays, today: todayISO(), owed: dueFor(l) - (paidByLease.get(l.id) ?? 0) }),
    }))
    .sort((a, b) => DUE_ORDER[a.due.state] - DUE_ORDER[b.due.state] || b.remaining - a.remaining);

  const pct = expected > 0 ? Math.round((collected / expected) * 100) : 0;
  // The rent already due, apart from rent due later in the month (a lease due the 15th is not behind on the 7th).
  const byDue = rentByDueDate(leases.map(l => ({ dueDay: l.rentDueDay, due: monthRentDue(l, ym), paid: paidByLease.get(l.id) ?? 0 })), ym, todayISO());

  return (
    <div className="mb-10">
      <div className="flex items-center justify-between mb-2.5">
        <p className="section-label">Rent · {format(now, 'MMMM')}</p>
        <Link to="/tenants?tab=rent-roll" className="text-[13px] text-gray-400 hover:text-white transition-colors">Rent roll →</Link>
      </div>
      <div className="card p-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
          <div>
            <p className="text-xs text-gray-500 mb-1">Expected</p>
            <p className="text-xl font-semibold text-white leading-none">{money(expected)}</p>
            <p className="text-xs text-gray-500 mt-1">{leases.length} active lease{leases.length === 1 ? '' : 's'}</p>
          </div>
          <div>
            <p className="text-xs text-gray-500 mb-1">Collected</p>
            <p className="text-xl font-semibold text-white leading-none">{money(collected)}</p>
            <p className="text-xs text-gray-500 mt-1">{pct}% of expected</p>
            {byDue.split && (
              <p className="text-xs text-amber-400 mt-0.5">
                {byDue.dueSoFar.expected > 0
                  ? `${pctOf(byDue.dueSoFar.collected, byDue.dueSoFar.expected)}% of what's due so far`
                  : `None due until ${fmtDate(byDue.groups[0].dueOn, 'MMM d')}`}
              </p>
            )}
          </div>
          <div>
            <p className="text-xs text-gray-500 mb-1">Still owed this month</p>
            <p className={`text-xl font-semibold leading-none text-white`}>{money(Math.max(expected - collected, 0))}</p>
            <p className="text-xs text-gray-500 mt-1">{unpaid.length} lease{unpaid.length === 1 ? '' : 's'} unpaid</p>
          </div>
          <div>
            <p className="text-xs text-gray-500 mb-1">Arrears</p>
            <p className={`text-xl font-semibold leading-none ${arrears > 0 ? 'text-red-400' : 'text-white'}`}>{money(arrears)}</p>
            <p className="text-xs text-gray-500 mt-1">owed from earlier months</p>
          </div>
        </div>
        <div className="h-1.5 rounded-full overflow-hidden mb-4" style={{ background: 'rgba(255,255,255,0.06)' }}>
          <div className="h-full rounded-full" style={{ width: `${Math.min(pct, 100)}%`, background: '#10b981' }} />
        </div>
        {/* Each due date on its own: the rent already due, and what is in early of rent due later. */}
        {byDue.split && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4">
            {byDue.groups.map(g => {
              const p = pctOf(g.collected, g.expected);
              return (
                <div key={g.dueOn}>
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="text-gray-400">
                      Due {ordinalDay(g.dueDay)}{g.arrived ? '' : ` · ${fmtDate(g.dueOn, 'MMM d')}`}
                      <span className="text-gray-600"> · {g.leases} lease{g.leases === 1 ? '' : 's'}</span>
                    </span>
                    <span className={g.arrived ? 'text-white' : 'text-gray-500'}>
                      {money(g.collected)} of {money(g.expected)}{g.arrived ? ` · ${p}%` : g.collected > 0 ? ' paid early' : ' · not due yet'}
                    </span>
                  </div>
                  <div className="h-1 rounded-full overflow-hidden mt-1" style={{ background: 'rgba(255,255,255,0.06)' }}>
                    <div className="h-full rounded-full" style={{ width: `${Math.min(p, 100)}%`, background: g.arrived ? '#10b981' : 'rgba(16,185,129,0.45)' }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {unpaid.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {(showAll ? unpaid : unpaid.slice(0, 8)).map(({ lease, remaining, due }) => {
              const prop = lease.unit?.property;
              const tenants = lease.leaseTenants?.map(lt => lt.tenant.fullName).join(', ') || '—';
              return (
                <Link
                  key={lease.id}
                  to={lease.leaseTenants?.[0]?.tenant?.id ? `/tenants/${lease.leaseTenants[0].tenant.id}` : '/tenants?tab=rent-roll'}
                  className="flex items-center justify-between gap-3 rounded-lg px-3 py-2 hover:bg-white/5"
                  style={{ border: '1px solid rgba(255,255,255,0.06)' }}
                >
                  <div className="min-w-0">
                    <p className="text-xs text-white truncate">{prop?.nickname || prop?.address || '—'}{lease.unit?.unitLabel ? ` · ${lease.unit.unitLabel}` : ''}</p>
                    <p className="text-[11px] text-gray-500 truncate">{tenants}{lease.rentDueDay ? ` · due the ${ordinal(lease.rentDueDay)}` : ''}</p>
                  </div>
                  <div className="text-right flex-shrink-0">
                    <p className="text-xs font-medium text-white">{money(remaining)}</p>
                    <p className={`text-[11px] ${due.state === 'late' ? 'text-red-400' : due.state === 'due' ? 'text-amber-400' : 'text-gray-500'}`}>{dueLabel(due)}</p>
                  </div>
                </Link>
              );
            })}
            {unpaid.length > 8 && (
              <div className="md:col-span-2 flex items-center gap-4 px-3 py-2 text-[13px]">
                <button onClick={() => setShowAll(v => !v)} className="text-gray-300 hover:text-white">
                  {showAll ? 'Show fewer' : `Show all ${unpaid.length} here ▾`}
                </button>
                <Link to="/tenants?tab=rent-roll" className="text-gray-500 hover:text-white">Open the rent roll →</Link>
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-emerald-400">Every lease has paid for {format(now, 'MMMM')}.</p>
        )}
      </div>
    </div>
  );
}
