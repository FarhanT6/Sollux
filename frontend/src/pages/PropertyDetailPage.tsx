import { useEffect, useState, useRef, useMemo } from 'react';
import { LogoMark } from '../components/brand/Logo';
import { useParams, Link, useNavigate } from 'react-router-dom';
import BillPicker, { emptyBillPick, splitAllocations, type BillPickerValue } from '../components/payments/BillPicker';
import PaymentSourcePicker, { emptyNewCard, resolvePaymentSource, useBankAccounts, type NewCardForm } from '../components/payments/PaymentSourcePicker';
import { getProperty, getStatements, getPayments, getInsights, createPayment, createSplitPayment, syncUtility, updateUtility, deleteUtility, setUtilitiesPersonal, updateProperty, markInsightRead, dismissInsight, getStatementDownloadUrl, revealUtilityAccountNumber, getUtilityUsername, getUtilityPassword, getCostSettings } from '../api/client';
import DeletePropertyModal from '../components/DeletePropertyModal';
import type { Property, Statement, Payment, AIInsight, UtilityAccount } from '../types';
import { CATEGORY_LABELS, CATEGORY_COLORS, INSURANCE_TYPE_LABELS, LOAN_TYPE_LABELS, UTILITY_PAYMENT_METHODS, PAYMENT_STATUS_LABELS } from '../types';
import PaymentBreakdownLine from '../components/utility/PaymentBreakdownLine';
import { todayISO } from '../lib/date';
import { accountView, newestIssued, nextInstallment } from '../lib/paidState';
import { PageHeader, StatCard, InsightCard, Skeleton, EmptyState, Pill, Modal } from '../components/ui';
import { format } from 'date-fns';
import AddUtilityModal from '../components/utility/AddUtilityModal';
import { BillsSheet } from './BillsPage';
import { fmtDate } from '../lib/date';
import { computeMonthlySpend } from '../lib/monthlySpend';
import AddressInput from '../components/AddressInput';
import { openFetched } from '../lib/native';
import Overlay from '../components/ui/Overlay';
import { useDataRefresh } from '../lib/dataChanged';

type Tab = 'sheet' | 'utilities' | 'payments' | 'insights' | 'documents';

// Surface what the API actually said. A generic "not found" hides the useful
// part — an unrun migration, for instance, reports a missing column.
function errorMessage(err: any): string {
  return err?.response?.data?.error
    ?? (err?.response?.status ? `Request failed (${err.response.status}).` : null)
    ?? err?.message
    ?? 'Unknown error.';
}

/**
 * A property's utility accounts, payments and AI insights. Shown as the Bills
 * tab of the property page (`embedded`); /properties/:id redirects there, so
 * a property has one page instead of two.
 */
export default function PropertyDetailPage({ embedded }: { embedded?: boolean } = {}) {
  const { id } = useParams<{ id: string }>();
  const [property, setProperty] = useState<Property | null>(null);
  const [statements, setStatements] = useState<Statement[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [insights, setInsights] = useState<AIInsight[]>([]);
  const [tab, setTab] = useState<Tab>(embedded ? 'sheet' : 'utilities');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [partialError, setPartialError] = useState<string | null>(null);
  const navigate = useNavigate();
  const [syncing, setSyncing] = useState<string | null>(null);
  const [showAddUtility, setShowAddUtility] = useState(false);
  const [movingPersonal, setMovingPersonal] = useState(false);
  const [showLogPayment, setShowLogPayment] = useState(false);
  const [showEditProperty, setShowEditProperty] = useState(false);
  const [showDeleteProperty, setShowDeleteProperty] = useState(false);
  const [showInactive, setShowInactive] = useState(false);

  useEffect(() => {
    if (!id) return;
    // allSettled, not all: these four are independent, and a single rejection
    // used to take the whole page down — property included — so the render fell
    // through to "Property not found" and blamed the property for someone
    // else's failure. Each result is now applied on its own.
    Promise.allSettled([
      getProperty(id),
      getStatements({ propertyId: id }),
      getPayments({ propertyId: id }),
      getInsights({ propertyId: id }),
    ]).then(([p, s, pmt, ins]) => {
      if (p.status === 'fulfilled') setProperty(p.value);
      else setLoadError(errorMessage(p.reason));
      if (s.status === 'fulfilled') setStatements(s.value);
      if (pmt.status === 'fulfilled') setPayments(pmt.value);
      if (ins.status === 'fulfilled') setInsights(ins.value.filter(i => !i.isDismissed));

      // The property loaded but something alongside it did not — say which,
      // rather than showing a page with silently missing sections.
      const partial = [
        s.status === 'rejected' ? 'statements' : null,
        pmt.status === 'rejected' ? 'payments' : null,
        ins.status === 'rejected' ? 'insights' : null,
      ].filter(Boolean) as string[];
      if (p.status === 'fulfilled' && partial.length > 0) {
        setPartialError(`Could not load ${partial.join(', ')}. ${errorMessage(
          (s.status === 'rejected' && s.reason) || (pmt.status === 'rejected' && pmt.reason) || (ins as any).reason,
        )}`);
      }
    }).finally(() => setLoading(false));
  }, [id]);
  // After any change (a payment logged, a bill edited): in place, each part on its own.
  useDataRefresh(() => {
    if (!id) return;
    getProperty(id).then(setProperty).catch(() => {});
    getStatements({ propertyId: id }).then(setStatements).catch(() => {});
    getPayments({ propertyId: id }).then(setPayments).catch(() => {});
    getInsights({ propertyId: id }).then(ins => setInsights(ins.filter(i => !i.isDismissed))).catch(() => {});
  });

  const [costOptions, setCostOptions] = useState({ includePenalties: false, includePaymentPlan: false });
  useEffect(() => {
    getCostSettings()
      .then(cs => setCostOptions({
        includePenalties: !!cs.includePenaltiesInOperating,
        includePaymentPlan: !!cs.includePaymentPlanInOperating,
      }))
      .catch(() => {});
  }, []);

  // Personal bills filed on this property (the Bills page's Personal section) are not its costs and are not listed here.
  const allAccounts = property?.utilityAccounts || [];
  const accounts = allAccounts.filter(a => !a.isPersonal);
  const personalCount = allAccounts.length - accounts.length;
  const activeAccounts = accounts.filter(a => a.isActive !== false);
  const inactiveAccounts = accounts.filter(a => a.isActive === false);
  // Two figures rather than one, and both explainable — see lib/monthlySpend.ts
  // for why the previous single number belonged to no particular month.
  // Built from the full statement list, not from the handful the property
  // payload carries per account. Averaging over the six most recent bills is
  // not an average over a year — it silently becomes "the last six bills",
  // and for an account with a two-bill month it is not even six months.
  const spend = useMemo(() => {
    const byAccount = new Map<string, any[]>();
    for (const st of statements) {
      const list = byAccount.get(st.utilityAccountId) ?? [];
      list.push(st);
      byAccount.set(st.utilityAccountId, list);
    }
    const enriched = activeAccounts.map(a => ({
      ...a,
      statements: byAccount.get(a.id) ?? a.statements ?? [],
    }));
    return computeMonthlySpend(enriched as any, costOptions);
  }, [activeAccounts, statements, costOptions]);
  const [showBreakdown, setShowBreakdown] = useState(false);

  const lastSynced = activeAccounts.map(a => a.lastSyncedAt).filter(Boolean).sort().pop();

  async function handleSync(accountId: string) {
    setSyncing(accountId);
    try {
      await syncUtility(accountId);
      // Poll until the worker finishes (status leaves PENDING)
      const poll = async () => {
        const updated = await getProperty(id!);
        setProperty(updated);
        const acct = updated.utilityAccounts?.find((a: UtilityAccount) => a.id === accountId);
        if (acct?.lastSyncStatus === 'PENDING' || acct?.lastSyncStatus === null) {
          setTimeout(poll, 2000);
        } else {
          setSyncing(null);
        }
      };
      setTimeout(poll, 2000);
    } catch { setSyncing(null); }
  }

  async function handleReadInsight(insightId: string) {
    await markInsightRead(insightId);
    setInsights(prev => prev.map(i => i.id === insightId ? { ...i, isRead: true } : i));
  }

  async function handleDismissInsight(insightId: string) {
    await dismissInsight(insightId);
    setInsights(prev => prev.filter(i => i.id !== insightId));
  }

  if (loading) return <div className="p-6"><Skeleton className="h-40 mb-4" /><Skeleton className="h-64" /></div>;
  if (!property) return (
    <div className="p-6 text-sm text-gray-400">
      <p className="text-gray-300 font-medium mb-1">Couldn't load this property</p>
      <p className="text-xs text-gray-500">{loadError ?? 'The property could not be found.'}</p>
    </div>
  );

  const TABS: { key: Tab; label: string }[] = [
    // On the property page the sheet comes first, as on Bills; the cards hold syncing, adding and moving accounts.
    ...(embedded ? [{ key: 'sheet' as Tab, label: 'By month' }] : []),
    { key: 'utilities', label: embedded ? 'Accounts' : 'Utilities' },
    // ClickUp tasks and documents have their own places on the property page.
    { key: 'payments', label: 'Payment history' },
    { key: 'insights', label: `AI insights${insights.filter(i => !i.isRead).length > 0 ? ` (${insights.filter(i => !i.isRead).length})` : ''}` },
    ...(embedded ? [] : [{ key: 'documents' as Tab, label: 'Documents' }]),
  ];

  return (
    <div>
      {partialError && (
        <div className="mx-6 mt-4 rounded-lg px-3 py-2 text-xs text-amber-300"
          style={{ background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.25)' }}>
          {partialError}
        </div>
      )}
      {!embedded && <PageHeader
        title={property.nickname || property.address}
        subtitle={`${property.city}, ${property.state} · ${property.type.charAt(0) + property.type.slice(1).toLowerCase()}`}
        breadcrumb={[
          { label: 'All properties', href: '/properties' },
          { label: property.nickname || property.address },
        ]}
        action={
          <div className="flex items-center gap-2">
            <button onClick={() => setShowEditProperty(true)} className="btn text-xs">Edit property</button>
            <button
              onClick={() => setShowDeleteProperty(true)}
              className="btn text-xs text-red-400 border-red-500/30 hover:border-red-500/60"
            >
              Delete
            </button>
            <button
              onClick={() => accounts.forEach(a => handleSync(a.id))}
              className="btn btn-primary text-xs"
            >
              Sync all
            </button>
          </div>
        }
      />}
      {embedded && (
        <div className="px-6 pt-4 -mb-2 flex justify-end">
          <button onClick={() => accounts.forEach(a => handleSync(a.id))} className="btn btn-primary text-xs">Sync all</button>
        </div>
      )}

      {showBreakdown && (
        <Modal title="How the monthly total is calculated" onClose={() => setShowBreakdown(false)}
          footer={<button className="btn text-xs" onClick={() => setShowBreakdown(false)}>Close</button>}>
          <div className="space-y-5">
            <div>
              <div className="flex items-baseline justify-between mb-2">
                <p className="text-xs text-gray-400">
                  {spend.currentMonthKey
                    ? `${fmtDate(spend.currentMonthKey + '-01', 'MMMM yyyy')} — the most recent month with bills`
                    : 'No bills yet'}
                </p>
                <p className="text-sm font-semibold text-white">
                  ${spend.current.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </p>
              </div>
              {spend.currentLines.map(line => (
                <div key={line.accountId} className="flex items-baseline justify-between py-1 text-xs border-t border-white/5">
                  <span className="text-gray-300">{line.label}</span>
                  <span className="flex items-baseline gap-3">
                    <span className="text-gray-600">{line.basis}</span>
                    <span className={line.amount > 0 ? 'text-gray-200' : 'text-gray-600'}>
                      ${line.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </span>
                </div>
              ))}
            </div>

            <div>
              <div className="flex items-baseline justify-between mb-2">
                <p className="text-xs text-gray-400">
                  Average across {spend.averageMonths} month{spend.averageMonths === 1 ? '' : 's'} of bills
                </p>
                <p className="text-sm font-semibold text-white">
                  ${spend.average.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </p>
              </div>
              {spend.averageLines.map(line => (
                <div key={line.accountId} className="flex items-baseline justify-between py-1 text-xs border-t border-white/5">
                  <span className="text-gray-300">{line.label}</span>
                  <span className="flex items-baseline gap-3">
                    <span className="text-gray-600">{line.basis}</span>
                    <span className="text-gray-200">
                      ${line.amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                    </span>
                  </span>
                </div>
              ))}
            </div>

            <p className="text-xs text-gray-500 leading-relaxed">
              Amounts are what each bill charged for its period. A past-due balance carried
              onto a bill is left out: it was counted in the month it was first billed.
              It still shows as owed.
              {(!costOptions.includePenalties || !costOptions.includePaymentPlan) &&
                ' Penalties and arrears installments are excluded too; change that on an account\u2019s Fees tab.'}
              {' '}A bill that does not arrive monthly is spread over the months it covers.
            </p>
          </div>
        </Modal>
      )}

      {/* Property hero stats */}
      <div className="px-6 py-4 border-b border-white/8">
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <button onClick={() => setShowBreakdown(true)} className="text-left" title="See how this is calculated">
            <StatCard
              label={spend.currentMonthKey ? `Monthly total · ${fmtDate(spend.currentMonthKey + '-01', 'MMM yyyy')}` : 'Monthly total'}
              value={`$${spend.current.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
              sub="View breakdown"
            />
          </button>
          <StatCard
            label="Average monthly"
            value={`$${spend.average.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
            sub={`across ${spend.averageMonths} month${spend.averageMonths === 1 ? '' : 's'}`}
          />
          <StatCard label="Last synced" value={lastSynced ? format(new Date(lastSynced), 'h:mm a') : 'Never'} sub={lastSynced ? fmtDate(lastSynced, 'MMM d') : ''} />
          <StatCard label="Utility accounts" value={accounts.length} sub="All connected" subColor="green" />
          <StatCard label="AI insights" value={insights.filter(i => !i.isRead).length} sub={insights.filter(i => !i.isRead).length > 0 ? 'Unread' : 'All clear'} subColor={insights.filter(i => !i.isRead).length > 0 ? 'red' : 'neutral'} />
        </div>
      </div>

      {/* Tabs */}
      <div className="flex border-b border-white/8 px-6 bg-transparent">
        {TABS.map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`text-sm py-3 px-4 border-b-2 transition-colors ${
              tab === t.key
                ? 'border-amber-400 text-amber-400 font-medium'
                : 'border-transparent text-gray-500 hover:text-gray-300'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div className="px-6 py-5">

        {tab === 'sheet' && id && <BillsSheet propertyId={id} />}

        {/* ── Utilities tab ─────────────────────────────── */}
        {tab === 'utilities' && (
          <>
            <div className="flex items-center justify-between mb-3">
              <p className="section-label">Active utility accounts</p>
              <div className="flex items-center gap-2">
                {activeAccounts.length > 0 && <button onClick={() => setMovingPersonal(true)} className="btn text-xs">Move to personal…</button>}
                <button onClick={() => setShowAddUtility(true)} className="btn btn-primary text-xs">+ Add utility</button>
              </div>
            </div>
            {personalCount > 0 && (
              <p className="text-xs text-gray-500 mb-3">{personalCount} personal bill{personalCount === 1 ? '' : 's'} filed on this property {personalCount === 1 ? 'is' : 'are'} under <Link to="/bills" className="text-amber-400 hover:text-amber-300">Personal on Bills</Link>, not counted as this property's costs.</p>
            )}
            {movingPersonal && (
              <MoveToPersonal accounts={activeAccounts} onClose={() => setMovingPersonal(false)}
                onMoved={() => { setMovingPersonal(false); getProperty(id!).then(setProperty); }} />
            )}
            {accounts.length === 0 ? (
              <EmptyState title="No utility accounts" body="Add a utility account to start tracking bills for this property." />
            ) : activeAccounts.length === 0 ? (
              <p className="text-sm text-gray-500 py-4">No active utility accounts.</p>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                {activeAccounts.map(account => (
                  <UtilityAccountCardWithHistory
                    key={account.id}
                    account={account}
                    payments={payments.filter(p => p.utilityAccountId === account.id)}
                    propertyId={id!}
                    syncing={syncing === account.id}
                    onSync={() => handleSync(account.id)}
                    onRefresh={() => getProperty(id!).then(setProperty)}
                  />
                ))}
              </div>
            )}

            {inactiveAccounts.length > 0 && (
              <div className="mt-6">
                <button
                  onClick={() => setShowInactive(v => !v)}
                  className="text-xs text-gray-500 hover:text-gray-300 transition-colors flex items-center gap-1 mb-3"
                >
                  <span>{showInactive ? '▾' : '▸'}</span>
                  Inactive utility accounts ({inactiveAccounts.length})
                </button>
                {showInactive && (
                  <div className="grid grid-cols-2 gap-3">
                    {inactiveAccounts.map(account => (
                      <UtilityAccountCardWithHistory
                        key={account.id}
                        account={account}
                        payments={payments.filter(p => p.utilityAccountId === account.id)}
                        propertyId={id!}
                        syncing={syncing === account.id}
                        onSync={() => handleSync(account.id)}
                        onRefresh={() => getProperty(id!).then(setProperty)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* ── Payments tab ──────────────────────────────── */}
        {tab === 'payments' && (
          <>
            <div className="flex items-center justify-between mb-3">
              <p className="section-label mb-0">Payment history</p>
              <button onClick={() => setShowLogPayment(true)} className="btn btn-primary text-xs">+ Log payment</button>
            </div>
            {showLogPayment && (
              <LogPropertyPaymentModal
                accounts={accounts}
                statements={statements}
                payments={payments}
                onClose={() => setShowLogPayment(false)}
                onSaved={async () => { setShowLogPayment(false); setPayments(await getPayments({ propertyId: id! })); }}
              />
            )}
            {payments.length === 0 ? (
              <EmptyState title="No payments yet" body="Log a payment above, or import a bill that confirms one." />
            ) : (
              <div className="overflow-x-auto">
                <table className="table-base">
                  <thead>
                    <tr>
                      <th>Utility</th>
                      <th>Date</th>
                      <th>Amount</th>
                      <th>Applied to</th>
                      <th>Confirmation #</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {payments.map(p => (
                      <tr key={p.id}>
                        <td className="font-medium">
                          <Link to={`/properties/${id}/utilities/${p.utilityAccountId}`} className="hover:text-amber-400">{p.utilityAccount?.providerName}</Link>
                          {p.paymentMethod && <span className="block text-xs text-gray-500">{p.paymentMethod}{p.bankAccount ? ` · ${p.bankAccount.name}${p.bankAccount.last4 ? ` ••${p.bankAccount.last4}` : ''}` : ''}</span>}
                        </td>
                        <td className="text-gray-500">{fmtDate(p.paymentDate, 'MMM d, yyyy')}</td>
                        <td className="font-semibold">
                          ${Number(p.amount).toFixed(2)}
                          {Number(p.feeAmount ?? 0) > 0 && <span className="block text-xs text-gray-500 font-normal">+ ${Number(p.feeAmount).toFixed(2)} fee · ${(Number(p.amount) + Number(p.feeAmount)).toFixed(2)} out</span>}
                        </td>
                        <td><PaymentBreakdownLine b={p.breakdown} /></td>
                        <td><span className="font-mono text-xs text-gray-400">{p.confirmationNumber || '—'}</span></td>
                        <td><Pill color={p.status === 'PAID' ? 'green' : p.status === 'PENDING' ? 'amber' : 'red'}>{PAYMENT_STATUS_LABELS[p.status] ?? p.status}</Pill></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        {/* ── Insights tab ──────────────────────────────── */}
        {tab === 'insights' && (
          <>
            <div className="mb-4 flex items-center gap-3 bg-amber-500/10 border border-amber-500/20 rounded-xl p-4">
              <div className="flex-shrink-0"><LogoMark size={36} /></div>
              <div>
                <p className="text-sm font-medium text-amber-300">Sollux AI is monitoring {accounts.length} utility accounts</p>
                <p className="text-xs text-amber-400">Last synced {lastSynced ? format(new Date(lastSynced), 'MMM d \'at\' h:mm a') : 'never'} · {insights.length} total insights</p>
              </div>
            </div>
            {insights.length === 0 ? (
              <EmptyState title="No active insights" body="Sollux will surface anomalies and savings tips here once enough data is collected." />
            ) : (
              insights.map(insight => (
                <InsightCard
                  key={insight.id}
                  insight={insight}
                  onRead={handleReadInsight}
                  onDismiss={handleDismissInsight}
                />
              ))
            )}
          </>
        )}

        {/* ── Documents tab ─────────────────────────────── */}
        {tab === 'documents' && (() => {
          // Group statements by utility account (already filtered to this property)
          const byAccount = accounts
            .map(acct => ({
              acct,
              stmts: statements.filter(s => s.utilityAccountId === acct.id),
            }))
            .filter(g => g.stmts.length > 0);

          // Statements for accounts not in the accounts list (shouldn't happen, but guard)
          const knownIds = new Set(accounts.map(a => a.id));
          const orphaned = statements.filter(s => !knownIds.has(s.utilityAccountId));

          const allGroups = [...byAccount, ...(orphaned.length > 0 ? [{ acct: null, stmts: orphaned }] : [])];

          return (
            <>
              {allGroups.length === 0 ? (
                <EmptyState title="No statements yet" body="Statements will appear here automatically once accounts are synced." />
              ) : (
                <div className="space-y-6 pb-8">
                  {allGroups.map(({ acct, stmts }) => (
                    <div key={acct?.id || 'orphaned'}>
                      <div className="flex items-center gap-2 mb-3">
                        <p className="section-label mb-0">{acct?.providerName || 'Unknown account'}</p>
                        <span className="text-xs text-gray-600">{stmts.length} statement{stmts.length !== 1 ? 's' : ''}</span>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        {stmts.map(stmt => (
                          <div
                            key={stmt.id}
                            className={`card p-3 transition-colors ${stmt.pdfS3Key ? 'hover:border-amber-500/40 cursor-pointer' : 'cursor-default'}`}
                            onClick={async () => {
                              if (!stmt.pdfS3Key) return;
                              try {
                                await openFetched(async () => (await getStatementDownloadUrl(stmt.id)).url);
                              } catch {
                                alert('Could not open PDF. Please try again.');
                              }
                            }}
                          >
                            <div className={`w-8 h-9 rounded flex items-center justify-center mb-2 ${stmt.pdfS3Key ? 'bg-red-500/10' : 'bg-white/4'}`}>
                              {stmt.pdfS3Key
                                ? <div className="w-3.5 h-4 bg-red-400 rounded-sm" />
                                : null
                              }
                            </div>
                            <p className="text-xs font-medium text-gray-200 truncate">
                              {fmtDate(stmt.statementDate, 'MMM d, yyyy')}
                            </p>
                            <p className="text-xs text-gray-400 mt-0.5">
                              {stmt.amountDue ? `$${Number(stmt.amountDue).toFixed(2)}` : 'No amount'}
                              {stmt.dueDate ? ` · Due ${fmtDate(stmt.dueDate, 'MMM d')}` : ''}
                            </p>
                            <p className="text-xs mt-1" style={{ color: stmt.pdfS3Key ? '#ef4444' : '#6b7280' }}>
                              {stmt.pdfS3Key ? 'PDF' : 'No PDF'}
                            </p>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          );
        })()}

      </div>
      {showAddUtility && <AddUtilityModal propertyId={property.id} onClose={() => setShowAddUtility(false)} onSuccess={() => { getProperty(id!).then(setProperty); }} />}

      {showEditProperty && (
        <EditPropertyModal
          property={property}
          onClose={() => setShowEditProperty(false)}
          onSaved={updated => { setProperty(updated); setShowEditProperty(false); }}
        />
      )}

      {showDeleteProperty && (
        <DeletePropertyModal
          property={property}
          onClose={() => setShowDeleteProperty(false)}
          onDeleted={() => navigate('/portfolio', { replace: true })}
        />
      )}
    </div>
  );
}

const UTILITY_CATEGORIES = ['ELECTRIC','GAS','WATER','SEWER','TRASH','SOLAR','INTERNET','PHONE','INSURANCE','HOA','TAXES','LOAN','CREDIT_CARD','OTHER'];

/** The account's details: name, type, account number, portal login, website, lookup fields, nickname, notes. Also opened from the account page's More menu. */
export function EditUtilityModal({ account, onClose, onSaved }: { account: UtilityAccount; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    providerName:  account.providerName || '',
    category:      account.category     || 'OTHER',
    accountNumber: '',
    username:      '',
    password:      '',
    notes:         (account as any).notes || '',
    loginUrl:      account.loginUrl || '',
    // What this account is, in your words — "House", "Unit 3", "Laundry".
    // Two meters for one provider are otherwise distinguishable only by
    // account number, which is not how anyone thinks about them.
    serviceLabel:  account.serviceLabel || '',
    // A bill lookup page's second field (City of El Centro's "Customer ID").
    lookupCustomerId: account.lookupCustomerId || '',
    lookupName: (account as any).lookupName || '',
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [revealedAccountNumber, setRevealedAccountNumber] = useState<string | null>(null);
  const [revealingAccountNumber, setRevealingAccountNumber] = useState(false);
  const [insuranceType, setInsuranceType] = useState('PROPERTY');
  const [insuranceTypeTouched, setInsuranceTypeTouched] = useState(false);
  const [loanType, setLoanType] = useState('OTHER');
  const [loanTypeTouched, setLoanTypeTouched] = useState(false);
  const [revealedPassword, setRevealedPassword] = useState<string | null>(null);
  const [revealingPassword, setRevealingPassword] = useState(false);
  const [fetchedUsername, setFetchedUsername] = useState<string | null>(null);

  // Username is low-sensitivity (just a login/email) so it's always shown,
  // fetched once on open and prefilled into the editable field. Password
  // stays hidden until explicitly revealed below.
  useEffect(() => {
    if (!account.hasCredentials) return;
    getUtilityUsername(account.id).then(({ username }) => {
      setFetchedUsername(username ?? '');
      setForm(f => ({ ...f, username: username ?? '' }));
    }).catch(() => {});
  }, [account.id]);

  async function toggleAccountNumber() {
    if (revealedAccountNumber != null) { setRevealedAccountNumber(null); return; }
    setRevealingAccountNumber(true);
    try {
      const { accountNumber } = await revealUtilityAccountNumber(account.id);
      setRevealedAccountNumber(accountNumber ?? '');
    } finally {
      setRevealingAccountNumber(false);
    }
  }

  async function togglePassword() {
    if (revealedPassword != null) { setRevealedPassword(null); return; }
    setRevealingPassword(true);
    try {
      const { password } = await getUtilityPassword(account.id);
      setRevealedPassword(password ?? '');
    } finally {
      setRevealingPassword(false);
    }
  }

  const fieldCls = 'w-full rounded-lg px-3 py-2 text-sm text-white bg-white/5 border border-white/10 focus:border-amber-500/50 outline-none';

  async function handleSave() {
    setLoading(true); setError('');
    try {
      const patch: Record<string, string> = {};
      if (form.providerName.trim()  !== account.providerName) patch.providerName = form.providerName.trim();
      if (form.category             !== account.category)     patch.category     = form.category;
      if (form.accountNumber.trim()) patch.accountNumber = form.accountNumber.trim();
      if (form.username.trim() !== (fetchedUsername ?? '')) patch.username = form.username.trim();
      if (form.password.trim())      patch.password      = form.password.trim();
      if (form.notes.trim()         !== ((account as any).notes || '')) patch.notes = form.notes.trim();
      if (form.loginUrl.trim()      !== (account.loginUrl || ''))       patch.loginUrl = form.loginUrl.trim();
      if (form.lookupCustomerId.trim() !== (account.lookupCustomerId || '')) patch.lookupCustomerId = form.lookupCustomerId.trim();
      if (form.lookupName.trim() !== ((account as any).lookupName || '')) patch.lookupName = form.lookupName.trim();
      // Sent even when cleared, so a nickname can be removed as well as set.
      if (form.serviceLabel.trim()  !== (account.serviceLabel || ''))    patch.serviceLabel = form.serviceLabel.trim();
      // Only send insuranceType/loanType if the user actually touched the
      // dropdown — otherwise we'd silently overwrite an existing policy's/
      // loan's type with the form's default every time they save.
      if (form.category === 'INSURANCE' && insuranceTypeTouched) patch.insuranceType = insuranceType;
      if ((form.category === 'LOAN' || form.category === 'CREDIT_CARD') && loanTypeTouched) patch.loanType = loanType;
      if (Object.keys(patch).length === 0) { onClose(); return; }
      await updateUtility(account.id, patch);
      onSaved();
      onClose();
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Failed to update');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl p-6 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">Edit utility account</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 text-lg leading-none">×</button>
        </div>

        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">Provider name</label>
              <input className={fieldCls} value={form.providerName} onChange={e => setForm(f => ({ ...f, providerName: e.target.value }))} />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">Category</label>
              <select className={fieldCls} value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value as any }))}>
                {UTILITY_CATEGORIES.map(c => <option key={c} value={c}>{CATEGORY_LABELS[c as keyof typeof CATEGORY_LABELS]}</option>)}
              </select>
            </div>
            <div className="col-span-2">
              <label className="text-xs text-gray-400 block mb-1">
                Nickname <span className="text-gray-600">(optional)</span>
              </label>
              <input className={fieldCls} value={form.serviceLabel}
                placeholder="e.g. House, Unit 3, Laundry room"
                onChange={e => setForm(f => ({ ...f, serviceLabel: e.target.value }))} />
              <p className="text-xs text-gray-500 mt-1">
                Shown on the account card, so several meters for one provider can be told apart.
              </p>
            </div>
          </div>
          {form.category === 'INSURANCE' && (
            <div>
              <label className="text-xs text-gray-400 block mb-1">Insurance type</label>
              <select
                className={fieldCls}
                value={insuranceType}
                onChange={e => { setInsuranceType(e.target.value); setInsuranceTypeTouched(true); }}
              >
                {Object.entries(INSURANCE_TYPE_LABELS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
          )}
          {(form.category === 'LOAN' || form.category === 'CREDIT_CARD') && (
            <div>
              <label className="text-xs text-gray-400 block mb-1">Loan type</label>
              <select
                className={fieldCls}
                value={loanType}
                onChange={e => { setLoanType(e.target.value); setLoanTypeTouched(true); }}
              >
                {Object.entries(LOAN_TYPE_LABELS).filter(([v]) => v !== 'MORTGAGE').map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </div>
          )}
          <div>
            <label className="text-xs text-gray-400 block mb-1">
              {form.category === 'INSURANCE' ? 'Account number (policy number)' : 'Account number'}
              {account.providerSlug === 'wm' && <span className="text-gray-600 ml-1">(e.g. 8-92846-35002)</span>}
            </label>
            {account.accountNumber && (
              <div className="flex items-center gap-1.5 mb-1.5">
                <span className="font-mono text-xs text-gray-400">
                  Current: {revealedAccountNumber != null ? revealedAccountNumber : account.accountNumber}
                </span>
                <button
                  type="button"
                  onClick={toggleAccountNumber}
                  disabled={revealingAccountNumber}
                  title={revealedAccountNumber != null ? 'Hide account number' : 'Show full account number'}
                  className="text-gray-500 hover:text-gray-300 transition-colors disabled:opacity-40"
                >
                  {revealingAccountNumber ? '…' : revealedAccountNumber != null ? 'Hide' : 'Show'}
                </button>
              </div>
            )}
            <input className={fieldCls} placeholder="Enter a new account number to replace it" value={form.accountNumber} onChange={e => setForm(f => ({ ...f, accountNumber: e.target.value }))} />
          </div>
          <div>
            <p className="text-xs mb-1.5">
              {account.hasCredentials
                ? <span className="text-emerald-500">✓ Login credentials are saved</span>
                : <span className="text-amber-400">No login credentials saved yet</span>}
            </p>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-400 block mb-1">Username / Email</label>
                <input
                  className={fieldCls} placeholder="Your login email or username" value={form.username}
                  onChange={e => setForm(f => ({ ...f, username: e.target.value }))}
                  autoComplete="off" name="utility-username" type="text"
                />
              </div>
              <div>
                <label className="text-xs text-gray-400 block mb-1">Password</label>
                {account.hasCredentials && (
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <span className="font-mono text-xs text-gray-400 truncate">
                      {revealedPassword != null ? revealedPassword : '••••••••'}
                    </span>
                    <button
                      type="button"
                      onClick={togglePassword}
                      disabled={revealingPassword}
                      title={revealedPassword != null ? 'Hide password' : 'Show current password'}
                      className="text-gray-500 hover:text-gray-300 transition-colors disabled:opacity-40 flex-shrink-0"
                    >
                      {revealingPassword ? '…' : revealedPassword != null ? 'Hide' : 'Show'}
                    </button>
                  </div>
                )}
                <input
                  type="password" className={fieldCls} placeholder="New password" value={form.password}
                  onChange={e => setForm(f => ({ ...f, password: e.target.value }))}
                  autoComplete="new-password" name="utility-password"
                />
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">
                Customer number <span className="text-gray-600">(if the bill prints one)</span>
              </label>
              <input className={fieldCls} placeholder="As the bill prints it" value={form.lookupCustomerId}
                onChange={e => setForm(f => ({ ...f, lookupCustomerId: e.target.value }))} />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">
                Name on the bill <span className="text-gray-600">(if the lookup asks)</span>
              </label>
              <input className={fieldCls} placeholder="As the bill prints it" value={form.lookupName}
                onChange={e => setForm(f => ({ ...f, lookupName: e.target.value }))} />
            </div>
            <p className="col-span-2 text-xs text-gray-500 -mt-1">For billers that find bills by account number (City of Oceanside, InvoiceCloud and Tyler pages): with these and the account number, Sollux looks the bills up — no username or password needed. Put that lookup page's address in Pay/login link.</p>
          </div>
          <div>
            <label className="text-xs text-gray-400 block mb-1">Pay/login link</label>
            <input className={fieldCls} placeholder="https://provider.com/login" value={form.loginUrl} onChange={e => setForm(f => ({ ...f, loginUrl: e.target.value }))} />
          </div>
          <div>
            <label className="text-xs text-gray-400 block mb-1">Notes (optional)</label>
            <input className={fieldCls} placeholder="Any notes about this account" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} />
          </div>
        </div>
        <p className="text-xs text-gray-600">Credential fields left blank keep their existing value.</p>

        {error && <p className="text-xs text-red-400">{error}</p>}

        <div className="flex gap-2 pt-1">
          <button className="btn text-xs flex-1" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary text-xs flex-1" onClick={handleSave} disabled={loading}>
            {loading ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

function DeleteUtilityModal({ account, onClose, onDeleted }: { account: UtilityAccount; onClose: () => void; onDeleted: () => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState('');

  async function handleDelete() {
    setLoading(true);
    try {
      await deleteUtility(account.id);
      onDeleted();
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Failed to delete');
      setLoading(false);
    }
  }

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="w-full max-w-sm rounded-2xl p-6 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <h3 className="text-sm font-semibold text-white">Delete {account.providerName}?</h3>
        <p className="text-xs text-gray-400">
          This will permanently delete the utility account and all its statements, payments, and history.
          This cannot be undone.
        </p>
        {error && <p className="text-xs text-red-400">{error}</p>}
        <div className="flex gap-2">
          <button className="btn text-xs flex-1" onClick={onClose}>Cancel</button>
          <button
            className="flex-1 rounded-lg px-3 py-2 text-xs font-medium bg-red-500/15 text-red-400 border border-red-500/30 hover:bg-red-500/25 transition-colors disabled:opacity-40"
            onClick={handleDelete}
            disabled={loading}
          >
            {loading ? 'Deleting…' : 'Delete permanently'}
          </button>
        </div>
      </div>
    </Overlay>
  );
}

function EditPropertyModal({ property, onClose, onSaved }: { property: Property; onClose: () => void; onSaved: (p: Property) => void }) {
  const [form, setForm] = useState({
    address:  property.address  || '',
    city:     property.city     || '',
    state:    property.state    || '',
    zip:      property.zip      || '',
    nickname: property.nickname || '',
    type:     property.type     || 'RENTAL',
  });
  const [loading, setLoading] = useState(false);
  const [error, setError]     = useState('');

  const fieldCls = 'w-full rounded-lg px-3 py-2 text-sm text-white bg-white/5 border border-white/10 focus:border-amber-500/50 outline-none';

  async function handleSave() {
    setLoading(true); setError('');
    try {
      const updated = await updateProperty(property.id, form);
      onSaved(updated);
    } catch (err: any) {
      setError(err?.response?.data?.error || 'Failed to update');
    } finally { setLoading(false); }
  }

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl p-6 space-y-4" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">Edit property</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-gray-300 text-lg leading-none">×</button>
        </div>
        <div className="space-y-3">
          <div>
            <label className="text-xs text-gray-400 block mb-1">Street address</label>
            <AddressInput className={fieldCls} value={form.address} onChange={v => setForm(f => ({ ...f, address: v }))} near={{ city: form.city, state: form.state, zip: form.zip }}
              onPick={a => setForm(f => ({ ...f, address: a.line1, city: a.city || f.city, state: a.state || f.state, zip: a.zip || f.zip }))} />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">City</label>
              <input className={fieldCls} value={form.city} onChange={e => setForm(f => ({ ...f, city: e.target.value }))} />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">State</label>
              <input className={fieldCls} maxLength={2} value={form.state} onChange={e => setForm(f => ({ ...f, state: e.target.value.toUpperCase().slice(0,2) }))} />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">ZIP</label>
              <input className={fieldCls} value={form.zip} onChange={e => setForm(f => ({ ...f, zip: e.target.value }))} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-xs text-gray-400 block mb-1">Nickname (optional)</label>
              <input className={fieldCls} placeholder="e.g. Beach House" value={form.nickname} onChange={e => setForm(f => ({ ...f, nickname: e.target.value }))} />
            </div>
            <div>
              <label className="text-xs text-gray-400 block mb-1">Type</label>
              <select className={fieldCls} value={form.type} onChange={e => setForm(f => ({ ...f, type: e.target.value as any }))}>
                {['PRIMARY','RENTAL','INVESTMENT','COMMERCIAL'].map(t => (
                  <option key={t} value={t}>{t.charAt(0) + t.slice(1).toLowerCase()}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
        {error && <p className="text-xs text-red-400">{error}</p>}
        <div className="flex gap-2 pt-1">
          <button className="btn text-xs flex-1" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary text-xs flex-1" onClick={handleSave} disabled={loading || !form.address || !form.city || !form.state}>
            {loading ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </div>
    </Overlay>
  );
}
function UtilityAccountCardWithHistory({
  account, payments, syncing, onSync, onRefresh, propertyId,
}: { account: UtilityAccount; payments: Payment[]; syncing: boolean; onSync: () => void; onRefresh: () => void; propertyId: string }) {
  const [editing,  setEditing]  = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [togglingActive, setTogglingActive] = useState(false);
  const navigate = useNavigate();

  async function handleToggleActive() {
    setTogglingActive(true);
    try {
      await updateUtility(account.id, { isActive: account.isActive === false });
      onRefresh();
    } finally {
      setTogglingActive(false);
    }
  }

  return (
    <div>
      {editing  && <EditUtilityModal   account={account} onClose={() => setEditing(false)}  onSaved={onRefresh} />}
      {deleting && <DeleteUtilityModal account={account} onClose={() => setDeleting(false)} onDeleted={onRefresh} />}
      <UtilityAccountCard
        account={account} payments={payments} syncing={syncing} onSync={onSync}
        onEdit={() => setEditing(true)} onDelete={() => setDeleting(true)}
        onToggleActive={handleToggleActive} togglingActive={togglingActive}
        onOpenDetail={() => navigate(`/properties/${propertyId}/utilities/${account.id}`)}
      />
    </div>
  );
}

function UtilityAccountCard({
  account, payments, syncing, onSync, onEdit, onDelete, onToggleActive, togglingActive, onOpenDetail
}: { account: UtilityAccount; payments: Payment[]; syncing: boolean; onSync: () => void; onEdit: () => void; onDelete: () => void; onToggleActive: () => void; togglingActive: boolean; onOpenDetail: () => void }) {
  const [revealedAccountNumber, setRevealedAccountNumber] = useState<string | null>(null);
  const [revealingAccountNumber, setRevealingAccountNumber] = useState(false);

  async function toggleAccountNumber() {
    if (revealedAccountNumber != null) { setRevealedAccountNumber(null); return; }
    setRevealingAccountNumber(true);
    try {
      const { accountNumber } = await revealUtilityAccountNumber(account.id);
      setRevealedAccountNumber(accountNumber ?? '');
    } finally {
      setRevealingAccountNumber(false);
    }
  }

  const latest = newestIssued(account.statements ?? []) ?? undefined;
  // The next installment scheduled ahead (a financed premium's whole schedule
  // is filed in advance): shown once the current one is paid.
  const { next: nextUp, paid: nextPaid, left: nextLeft } = nextInstallment((account.statements ?? []) as any[], payments as any[]);
  // The due day as a date-only string: read as a Date it shifted a day west of UTC (due the 28th showed the 27th).
  const dueDay = latest?.dueDate ? String(latest.dueDate).slice(0, 10) : null;
  const color = CATEGORY_COLORS[account.category] || '#888';

  // Reconcile balance against recent payments so a payment that hasn't yet posted
  // to the provider's API still shows up correctly. If the latest payment is after
  // the latest statement AND covers the open balance, treat the bill as paid.
  // Open balance from the editable columns: current charge + any carried past due.
  // Payable now: the charge less anything deferred to a net-metering true-up,
  // plus what was carried in.
  const openBalance = latest
    ? Number(latest.amountDue ?? 0) - Number((latest as any).trueUpDeferred ?? 0) + Number((latest as any).pastDueCarried ?? 0)
    : undefined;
  const stmtDate = latest?.statementDate ? new Date(latest.statementDate) : null;
  // The payment that paid THIS bill: one logged against it by name first;
  // failing that, unlinked money since the bill was issued. Two payments on
  // the same day used to tie on date, and the card named whichever the
  // database returned first — the July bill's $1,919.03 instead of the
  // $990.40 card payment logged toward August.
  const counted = (p: any) => p.status !== 'FAILED' && p.status !== 'PENDING';
  const linkedToLatest = latest ? payments.filter(p => counted(p) && (p as any).statementId === latest.id) : [];
  // Failing a payment logged against it, unlinked money since the bill was
  // issued. A payment logged against an OLDER bill is that bill's, however
  // recent: two Sep 15 payments toward earlier Cox bills used to read as
  // paying the Aug 26 bill, and the card said Paid while the account page
  // said Due.
  const paidForBill = linkedToLatest.length > 0
    ? linkedToLatest
    : payments.filter(p => counted(p) && !(p as any).statementId && (stmtDate ? new Date(p.paymentDate) >= stmtDate : true));
  const recentPmt = [...paidForBill].sort((a, b) =>
    (new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime())
    || (new Date((b as any).createdAt ?? 0).getTime() - new Date((a as any).createdAt ?? 0).getTime()))[0];
  const paidForBillTotal = paidForBill.reduce((s, p) => s + Number(p.amount ?? 0), 0);
  // Paid ahead: the newest payment went to the next installment, so it is the one to name.
  const newestPmt = [...payments].filter(counted).sort((a, b) => new Date(b.paymentDate).getTime() - new Date(a.paymentDate).getTime())[0];
  const nextPart = !nextPaid && nextUp && nextLeft < Number(nextUp.amountDue ?? 0) - 0.01;
  const shownPmt = (nextPaid || nextPart) && newestPmt && recentPmt && new Date(newestPmt.paymentDate) > new Date(recentPmt.paymentDate) ? newestPmt : null;
  // A bill-reported paid figure that covers the bill's own open balance.
  const isPaidViaStatement = latest?.amountPaid != null && openBalance != null
    && Number(latest.amountPaid) >= openBalance - 0.01;
  // The one paid rule shared with the account page and the properties list:
  // a payment tied to a bill pays that bill only, unlinked money pools to the
  // oldest open bill, a settled prior bill makes the carried balance moot, a
  // carried credit always applies, and the owner's "unpaid" pin wins. The
  // card used to add its own "any payment since the bill" shortcut on top,
  // which is how it disagreed with the account page.
  const view = accountView((account.statements ?? []) as any[], payments as any[]);
  const isPaid = view.isPaid;

  // Past due once the due day itself has passed (home time zone), as everywhere else.
  const today = todayISO();
  const weekOut = new Date(`${today}T12:00:00Z`); weekOut.setUTCDate(weekOut.getUTCDate() + 7);
  const isPastDue = !isPaid && dueDay != null && dueDay < today;
  const isDueSoon = !isPaid && !isPastDue && dueDay != null && dueDay <= weekOut.toISOString().slice(0, 10);

  // Status pill: inactive overrides everything else — an account you've
  // deactivated isn't "past due" or "syncing", it's just parked.
  // Otherwise: paid > past due > due soon > sync status, since bill state
  // takes priority over sync state (the user cares about whether they owe money).
  const statusLabel = account.isActive === false ? 'Inactive'
    : account.escrowLoanId ? 'Escrow'
    : isPaid ? 'Paid'
    : isPastDue ? 'Past due'
    : isDueSoon ? 'Due soon'
    : account.lastSyncStatus === 'SUCCESS' ? 'Synced'
    : account.lastSyncStatus === 'FAILED' ? 'Sync failed'
    : account.lastSyncStatus === 'PENDING' ? 'Syncing…'
    : 'Not synced';

  const pillColor: any = account.isActive === false ? 'gray'
    : account.escrowLoanId ? 'green'
    : isPaid ? 'green'
    : isPastDue ? 'red'
    : isDueSoon ? 'amber'
    : account.lastSyncStatus === 'SUCCESS' ? 'green'
    : account.lastSyncStatus === 'FAILED' ? 'red' : 'gray';

  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handler = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [menuOpen]);

  return (
    <div className={`card p-4 flex flex-col ${account.isActive === false ? 'bg-white/[0.01] border-white/5' : ''}`}>
      <div className="flex items-start justify-between mb-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: color }} />
          <div className="min-w-0">
            <button
              onClick={onOpenDetail}
              title="View statements & payments"
              className="text-sm font-semibold text-white truncate hover:text-[#F5A623] transition-colors text-left"
            >
              {account.providerName}
            </button>
            {/* Which meter this is. On a property with several meters for one
                utility, the provider name and a masked number are identical
                between them — this is the only thing that tells them apart. */}
            {(account.serviceLabel || account.unit?.unitLabel) && (
              <p className="text-xs text-[#F5A623]/80 truncate">
                {account.serviceLabel || account.unit?.unitLabel}
              </p>
            )}
            {account.escrowLoanId && (
              <p className="text-xs text-emerald-500/80 truncate" title="The mortgage payment carries this; nothing is owed here and it is not counted in the property's costs.">
                Paid by {account.escrowLoan?.lender ?? 'the lender'} from escrow
              </p>
            )}
            {account.accountNumber ? (
              <p className="text-xs font-mono text-gray-400 flex items-center gap-1">
                {revealedAccountNumber != null ? revealedAccountNumber : account.accountNumber}
                <button
                  onClick={toggleAccountNumber}
                  disabled={revealingAccountNumber}
                  title={revealedAccountNumber != null ? 'Hide account number' : 'Show full account number'}
                  className="text-gray-500 hover:text-gray-300 transition-colors disabled:opacity-40"
                >
                  {revealingAccountNumber ? '…' : revealedAccountNumber != null ? 'Hide' : 'Show'}
                </button>
              </p>
            ) : (
              <p className="text-xs font-mono text-gray-400">No account #</p>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <Pill color={pillColor}>{statusLabel}</Pill>
          <div ref={menuRef} className="relative">
            <button
              onClick={() => setMenuOpen(v => !v)}
              title="Account options"
              className="w-6 h-6 rounded-lg flex items-center justify-center text-gray-500 hover:text-gray-300 hover:bg-white/10 transition-colors"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/>
              </svg>
            </button>
            {menuOpen && (
              <div className="absolute right-0 top-7 z-20 w-40 rounded-xl overflow-hidden shadow-xl" style={{ background: '#252525', border: '1px solid rgba(255,255,255,0.1)' }}>
                <button
                  onClick={() => { setMenuOpen(false); onEdit(); }}
                  className="w-full text-left px-3 py-2 text-xs text-gray-300 hover:bg-white/8 transition-colors"
                >
                  Edit
                </button>
                <button
                  onClick={() => { setMenuOpen(false); onToggleActive(); }}
                  disabled={togglingActive}
                  className={`w-full text-left px-3 py-2 text-xs transition-colors disabled:opacity-40 ${
                    account.isActive === false ? 'text-emerald-400 hover:bg-emerald-500/10' : 'text-gray-300 hover:bg-white/8'
                  }`}
                >
                  {togglingActive ? '…' : account.isActive === false ? 'Reactivate' : 'Deactivate'}
                </button>
                <button
                  onClick={() => { setMenuOpen(false); onDelete(); }}
                  className="w-full text-left px-3 py-2 text-xs text-red-400 hover:bg-red-500/10 transition-colors"
                >
                  Delete
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="flex-1 flex flex-col">
      <div className="flex items-end justify-between">
        <div className="flex-1 min-w-0">
          {(() => {
            const fmt = (n: number) => `$${Number(n).toFixed(2)}`;

            // All from the editable columns:
            //   Current charge = this billing period only (amountDue)
            //   Past due       = balance carried from prior periods (pastDueCarried)
            //   Total balance  = current + past due
            const currentCharge = latest?.amountDue != null ? Number(latest.amountDue) : undefined;
            // Arrears only while the bill they came from is still open; a
            // carried credit comes off the total.
            const pastDueAmt = view.pastDue > 0 ? view.pastDue : undefined;
            const totalBalance = latest ? Math.max(view.current + view.pastDue - view.credit, 0) : undefined;

            if (!latest) {
              return (
                <p className="text-sm text-gray-500">No statement yet</p>
              );
            }

            // When the bill is paid (either via amountPaid in DB OR by a recent matching payment
            // that hasn't yet posted on the provider's side), show $0 as the topline and a small
            // "paid" sub-line instead of repeating the now-stale balance.
            const displayBalance = isPaid ? 0 : (totalBalance ?? 0);
            return (
              <>
                {/* Total balance — big topline number */}
                <p className="text-xl font-semibold text-white">
                  {totalBalance != null ? fmt(displayBalance) : '—'}
                </p>

                {/* Paid sub-line: reassures the user their payment is recognized even when
                    the provider's API hasn't reflected it yet. */}
                {/* Every paid card says how it was paid, not only the ones
                    with a payment logged here: the bill's own paid stamp, a
                    credit, or a later bill that carried nothing forward. */}
                {isPaid && (
                  <div className="mt-1 flex items-center gap-1.5">
                    <span className="text-xs text-emerald-400">
                      {shownPmt ? (
                        <>Paid {fmt(Number(shownPmt.amount ?? 0))} on {fmtDate(shownPmt.paymentDate, 'MMM d')}</>
                      ) : recentPmt && paidForBillTotal > 0 ? (
                        <>
                          Paid {fmt(paidForBillTotal)} on {fmtDate(recentPmt.paymentDate, 'MMM d')}
                          {paidForBill.length > 1 && <span className="text-gray-500"> · {paidForBill.length} payments</span>}
                        </>
                      ) : view.credit > 0 && view.current - view.credit <= 0.01 ? (
                        <>Covered by credit{view.credit - view.current > 0.01 ? ` · ${fmt(view.credit - view.current)} credit remains` : ''}</>
                      ) : isPaidViaStatement ? (
                        <>Bill shows {fmt(Number(latest?.amountPaid ?? 0))} paid</>
                      ) : (
                        <>Cleared · later bill carries no balance</>
                      )}
                    </span>
                  </div>
                )}

                {isPaid && nextUp && (
                  <p className={`mt-0.5 text-xs ${nextPaid ? 'text-emerald-400/80' : 'text-blue-400'}`}>
                    Next: {fmt(Number(nextUp.amountDue ?? 0))} due {fmtDate(nextUp.dueDate, 'MMM d')}{nextPaid ? ' · already paid' : nextPart ? ` · ${fmt(Number(nextUp.amountDue ?? 0) - nextLeft)} paid, ${fmt(nextLeft)} left` : ''}
                  </p>
                )}

                {/* Past due row — red, due immediately */}
                {!isPaid && pastDueAmt != null && pastDueAmt > 0 && (
                  <div className="mt-1 flex items-center gap-1.5">
                    <span className="text-xs font-medium text-red-400">Past due: {fmt(pastDueAmt)}</span>
                    <span className="text-xs text-red-500/70">· due immediately</span>
                  </div>
                )}

                {/* Current charge row */}
                {!isPaid && currentCharge != null && (
                  <div className="mt-0.5 flex items-center gap-1.5">
                    <span className="text-xs text-gray-400">
                      Current: {fmt(currentCharge)}
                    </span>
                    {dueDay && (
                      <span className="text-xs text-gray-500">· due {fmtDate(dueDay, 'MMM d')}</span>
                    )}
                  </div>
                )}

                {latest.usageValue && (
                  <p className="text-xs text-gray-500 mt-0.5">{latest.usageValue} {latest.usageUnit}</p>
                )}
              </>
            );
          })()}
        </div>
        <div className="flex items-center gap-2 ml-3 flex-shrink-0">
          {account.loginUrl && (
            <a
              href={account.loginUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`Pay on ${account.providerName}'s site`}
              className="btn text-xs"
            >
              Pay ↗
            </a>
          )}
          <button
            onClick={onSync}
            disabled={syncing}
            className="btn text-xs"
          >
            {syncing ? 'Syncing…' : 'Sync ↻'}
          </button>
        </div>
      </div>

      <div className="mt-auto">
        {/* No credentials banner */}
        {account.lastSyncStatus === 'FAILED' && account.lastSyncError?.startsWith('No credentials') && (
          <div className="mt-3 px-3 py-2 rounded-lg text-xs space-y-1"
            style={{ background: 'rgba(99,102,241,0.08)', border: '1px solid rgba(99,102,241,0.25)' }}>
            <p className="font-medium text-indigo-400">Credentials required to sync</p>
            <p className="text-gray-400">
              Click <span className="text-gray-200">Edit</span> and add the username and password you use to log in to the{' '}
              <span className="text-gray-200">{account.providerName}</span> portal.
            </p>
          </div>
        )}

        {/* MFA required banner */}
        {account.lastSyncStatus === 'FAILED' && account.lastSyncError?.startsWith('MFA_REQUIRED') && (
          <div className="mt-3 px-3 py-2 rounded-lg text-xs space-y-1"
            style={{ background: 'rgba(245,166,35,0.08)', border: '1px solid rgba(245,166,35,0.25)' }}>
            <p className="font-medium text-amber-400">Phone verification required</p>
            <p className="text-gray-400">
              Log in to <span className="text-gray-200">{account.providerName}</span> manually in your browser,
              complete the verification code step, then click Sync — Sollux will reuse the trusted session automatically.
            </p>
          </div>
        )}

        {account.lastSyncedAt && account.lastSyncStatus !== 'FAILED' && (
          <p className="text-xs text-gray-300 mt-2">
            Last synced {format(new Date(account.lastSyncedAt), 'MMM d \'at\' h:mm a')}
          </p>
        )}
      </div>
      </div>
    </div>
  );
}


/**
 * Log a payment from the property, against any of its accounts. The same
 * fields as the account page's form; the allocation (fees, past due,
 * installment, current) is worked out on the server from the bills.
 */
function LogPropertyPaymentModal({ accounts, statements, payments, onClose, onSaved }: {
  accounts: UtilityAccount[]; statements: Statement[]; payments: Payment[]; onClose: () => void; onSaved: () => void;
}) {
  const [form, setForm] = useState({ utilityAccountId: accounts[0]?.id ?? '', amount: '', feeAmount: '', paymentDate: todayISO(), paymentMethod: 'ACH', status: 'PAID', confirmationNumber: '', notes: '' });
  const [bill, setBill] = useState<BillPickerValue>(emptyBillPick);
  const [bankAccountId, setBankAccountId] = useState('');
  const [newCard, setNewCard] = useState<NewCardForm>(emptyNewCard);
  const [bankAccounts, setBankAccounts] = useBankAccounts();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accountStatements = statements.filter(s => s.utilityAccountId === form.utilityAccountId);
  const accountPayments = payments.filter(p => p.utilityAccountId === form.utilityAccountId);
  async function save() {
    const amount = parseFloat(form.amount);
    if (!form.utilityAccountId || !(amount > 0)) { setError('Pick an account and enter an amount.'); return; }
    const split = bill.split ? splitAllocations(bill, amount) : null;
    if (split && 'error' in split) { setError(split.error); return; }
    setSaving(true); setError(null);
    try {
      const sourceId = await resolvePaymentSource(bankAccountId, newCard, b => setBankAccounts(prev => [...prev, b]));
      const body = {
        utilityAccountId: form.utilityAccountId, amount,
        feeAmount: form.feeAmount ? parseFloat(form.feeAmount) : null,
        paymentDate: form.paymentDate, paymentMethod: form.paymentMethod || null, status: form.status,
        confirmationNumber: form.confirmationNumber || null, notes: form.notes || null,
        bankAccountId: sourceId,
      };
      if (split && 'allocations' in split) await createSplitPayment({ ...body, allocations: split.allocations });
      else await createPayment({ ...body, statementId: bill.statementId || null });
      onSaved();
    } catch (err: any) { setError(err?.response?.data?.error ?? err?.message ?? 'Could not save that payment.'); }
    finally { setSaving(false); }
  }
  const input = 'input-dark text-sm w-full';
  return (
    <Modal title="Log a payment" onClose={onClose}>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <select value={form.utilityAccountId} onChange={e => { setForm(f => ({ ...f, utilityAccountId: e.target.value })); setBill(emptyBillPick); }} className={`${input} sm:col-span-2`}>
          {accounts.map(a => <option key={a.id} value={a.id}>{a.providerName}{a.serviceLabel ? ` — ${a.serviceLabel}` : ''}{a.accountNumber ? ` (${a.accountNumber})` : ''}</option>)}
        </select>
        <input type="number" placeholder="Amount *" value={form.amount} onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} className={input} />
        <input type="number" placeholder="Transaction fee (optional)" value={form.feeAmount} onChange={e => setForm(f => ({ ...f, feeAmount: e.target.value }))} className={input} />
        <input type="date" value={form.paymentDate} onChange={e => setForm(f => ({ ...f, paymentDate: e.target.value }))} className={input} />
        <select value={form.paymentMethod} onChange={e => setForm(f => ({ ...f, paymentMethod: e.target.value }))} className={input}>
          {UTILITY_PAYMENT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
        </select>
        <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} className={input}>
          {['PAID', 'PENDING', 'PARTIAL', 'FAILED'].map(st => <option key={st} value={st}>{PAYMENT_STATUS_LABELS[st]}</option>)}
        </select>
        <BillPicker className="sm:col-span-2" statements={accountStatements} payments={accountPayments}
          amount={parseFloat(form.amount) || 0} value={bill} onChange={setBill} />
        <PaymentSourcePicker className="sm:col-span-2" inputClass="input-dark text-sm" accounts={bankAccounts} paymentMethod={form.paymentMethod}
          value={bankAccountId} onChange={setBankAccountId} card={newCard} onCardChange={setNewCard} />
        <input placeholder="Confirmation #" value={form.confirmationNumber} onChange={e => setForm(f => ({ ...f, confirmationNumber: e.target.value }))} className={input} />
        <input placeholder="Notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className={input} />
      </div>
      {error && <p className="text-xs text-red-400 mt-2">{error}</p>}
      <div className="flex justify-end gap-3 mt-4">
        <button onClick={onClose} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
        <button onClick={save} disabled={saving} className="btn btn-primary text-xs disabled:opacity-50">{saving ? '…' : 'Log payment'}</button>
      </div>
    </Modal>
  );
}

/**
 * Moving the owner's own bills (a phone, car insurance, a card) off a
 * property: ticked accounts go to the Personal section on Bills and stop counting as the
 * property's costs. They keep fetching and taking payments as before.
 */
function MoveToPersonal({ accounts, onClose, onMoved }: { accounts: UtilityAccount[]; onClose: () => void; onMoved: () => void }) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const toggle = (id: string) => setPicked(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const sorted = [...accounts].sort((a, b) => a.providerName.localeCompare(b.providerName));
  async function move() {
    setBusy(true); setErr(null);
    try { await setUtilitiesPersonal([...picked], true); onMoved(); }
    catch (e: any) { setErr(e?.response?.data?.error ?? 'Could not move them.'); setBusy(false); }
  }
  return (
    <Modal title="Move to personal" onClose={onClose}
      footer={<div className="flex items-center justify-between gap-2 w-full">
        <div className="flex gap-3 text-xs">
          <button onClick={() => setPicked(new Set(sorted.map(a => a.id)))} className="text-gray-400 hover:text-white">Select all</button>
          <button onClick={() => setPicked(new Set())} className="text-gray-400 hover:text-white">Clear</button>
        </div>
        <div className="flex gap-2">
          <button onClick={onClose} className="btn text-xs">Cancel</button>
          <button onClick={move} disabled={!picked.size || busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Moving…' : `Move ${picked.size || ''} to personal`}</button>
        </div>
      </div>}>
      <p className="text-xs text-gray-400 mb-3">Tick your own bills. They move to the Personal section on Bills and stop counting as this property's costs; fetching and payments carry on as before. Each can be moved back from there.</p>
      {err && <p className="text-xs text-red-400 mb-2">{err}</p>}
      <div className="space-y-1">
        {sorted.map(a => (
          <label key={a.id} className="flex items-center gap-3 px-2 py-1.5 rounded hover:bg-white/5 cursor-pointer text-sm">
            <input type="checkbox" checked={picked.has(a.id)} onChange={() => toggle(a.id)} />
            <span className="text-gray-100">{a.providerName}</span>
            <span className="text-xs text-gray-500">{CATEGORY_LABELS[a.category] ?? a.category}{a.serviceLabel ? ` · ${a.serviceLabel}` : ''}{a.accountNumber ? ` · ••${String(a.accountNumber).slice(-4)}` : ''}</span>
          </label>
        ))}
      </div>
    </Modal>
  );
}
