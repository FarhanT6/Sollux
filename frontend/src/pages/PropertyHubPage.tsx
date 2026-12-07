import { useEffect, useState, useRef, useMemo } from 'react';
import CompliancePage from './CompliancePage';
import { useParams, Link, useSearchParams, useNavigate } from 'react-router-dom';
import BackLink from '../components/ui/BackLink';
import { bankAccountLabel } from '../lib/bankAccountLabel';
import { format } from 'date-fns';
import {
  deleteLeaseAgreement,
  getProperty, getLeases, getLoans, getExpenses, getInsurancePolicies,
  getTaxAssessments, getImprovements, getPropertyPnL, getRentPayments,
  createRentPayment, waiveRentCharge, getReimbursableItems, getReimbursementPayments, createReimbursementPayment, deleteReimbursementPayment, createExpense, createImprovement, createInsurancePolicy,
  createTaxAssessment, createLoan, deleteLoan,
  updateExpense, deleteExpense, updateInsurancePolicy, deleteInsurancePolicy,
  updateTaxAssessment, deleteTaxAssessment, updateImprovement, deleteImprovement,
  updateLease, updateProperty, lookupPropertyByAddress,
  createLease, getLease, deleteLease, getTenants, createTenant, deleteTenant, getUnits, createUnit,
  updateUnit, deleteUnit,
  getDocuments, getDocumentUrl, deleteDocument, confirmScannedDocument, downloadRentRoll, downloadT12,
  getT12Manifest, RENT_ROLL_COLUMNS,
  getRentChanges, addRentChange, deleteRentChange, uploadLeaseDocument,
  getLeaseDocuments, addLeaseDocument, getLeaseDocumentViewUrl, deleteLeaseDocument, extractLeaseTerms, extractLeaseTermsFromFile,
  addScheduledIncrease, applyScheduledIncrease, deleteScheduledIncrease,
  addLeaseUtilityCharge, deleteLeaseUtilityCharge, getTurnover, getBankAccounts,
  addPaymentAlias, deletePaymentAlias, deleteRentPayment, updateRentPayment, updateTenant,
  addLeaseDeposit, deleteLeaseDeposit,
} from '../api/client';
import type { PaymentApplyTo } from '../types';
import type { ReimbursableItem, ReimbursableBills, ReimbursementPaymentRow, LeaseDetails, ExtractedLeaseTerms } from '../api/client';
import { rentPlan, summaryOf } from '../lib/leaseTerms';
import { monthRentDue, autoProrated } from '../lib/rentDue';
import { chargeLabel } from '../lib/rentChargeKinds';
import LeaseSummary from '../components/tenant/LeaseSummary';
import type {
  Property, Lease, Loan, Expense, InsurancePolicy, TaxAssessment,
  Improvement, PropertyPnL, Tenant, Unit, Document, DocumentCategory, PropertyType, RentChange, ScheduledRentIncrease, LeaseUtilityCharge,
  TurnoverReport, UnitTurnover, BankAccount, RentPaymentMethod,
} from '../types';
import { PROPERTY_TYPE_LABELS, EXPENSE_CATEGORY_LABELS, DOCUMENT_CATEGORY_LABELS, CATEGORY_LABELS,
  RENT_PAYMENT_METHODS, RENT_PAYMENT_METHOD_LABELS, BANK_LINKED_METHODS } from '../types';
import type { Document as DocType } from '../types';
import { fmtDate as fmtDateSafe, monthKey, localMonthKey, todayISO, thisMonthISO, addMonthsIso } from '../lib/date';
import { addDaysIso } from '../lib/rentDueState';
import LegalPage from './LegalPage';
import UnitsTab from '../components/UnitsTab';
import { usePhone, Section, Row } from '../ios';
import PropertyDetailPage from './PropertyDetailPage';
import DriveButton from '../components/DriveButton';
import TenantDetailPage from './TenantDetailPage';
import PropertyHubScreen from './phone/PropertyHubScreen';
import PropertyStrategy from '../components/property/PropertyStrategy';
import AddressInput from '../components/AddressInput';
import { openFetched } from '../lib/native';

const LEASE_DOC_CATEGORIES = ['LEASE', 'APPLICATION', 'IDENTITY', 'SCREENING', 'OTHER'] as const;

const UTILITY_CHARGE_CATEGORIES = ['WATER', 'ELECTRIC', 'GAS', 'SEWER', 'TRASH', 'INTERNET', 'PHONE', 'SOLAR', 'OTHER'];

// Lease term status: expired / expiring soon / active, from the end date.
// A fixed-term lease past its end date continues month-to-month (holdover)
// until a new one is signed — the worker flips leaseType, and we surface it
// here so it's visible either way.
function leaseTermStatus(lease: Lease): { label: string; pill: 'green' | 'amber' | 'red' | 'gray'; detail: string } | null {
  if (lease.status !== 'ACTIVE') return null;
  if (!lease.endDate) return { label: 'Month-to-month', pill: 'gray', detail: 'No fixed end date' };

  const end = new Date(lease.endDate);
  const now = new Date();
  const days = Math.ceil((end.getTime() - now.getTime()) / 86400000);

  if (days < 0) {
    return {
      label: 'Holdover',
      pill: 'red',
      detail: `Lease ended ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago — continuing month-to-month until a new lease is signed`,
    };
  }
  if (days <= 60) {
    return { label: `Expires in ${days}d`, pill: 'amber', detail: `Lease ends ${fmtDateSafe(lease.endDate)}` };
  }
  return { label: 'Active term', pill: 'green', detail: `Lease ends ${fmtDateSafe(lease.endDate)}` };
}

// A lease's rentAmount is the TOTAL the tenant pays each month: the rent plus
// the utilities billed on top of it (utility charges). Rent is what the owner
// types and what increases apply to; adding or removing a utility moves the
// total, not the rent.
function rentBreakdown(lease: Lease) {
  const total = Number(lease.rentAmount ?? 0);
  const utilities = (lease.utilityCharges ?? []).reduce((s, c) => s + Number(c.amount), 0);
  return { total, utilities, baseRent: Math.round((total - utilities) * 100) / 100 };
}

// How each payment splits between the rent and the utilities billed with it.
// Within a month, what a payment put toward the month (not what went to
// arrears) pays the rent first, then the utilities: $2,900 on $2,800 rent +
// $100 utilities is $2,800 rent and $100 utilities.
function rentUtilitySplit(lease: Lease, pays: any[]) {
  const { utilities, baseRent } = rentBreakdown(lease);
  const out = new Map<string, { rent: number; utilities: number }>();
  if (utilities <= 0) return out;
  const byMonth = new Map<string, any[]>();
  for (const p of pays) {
    if (p.status === 'PENDING') continue;
    const k = monthKey(p.periodDate) ?? '';
    byMonth.set(k, [...(byMonth.get(k) ?? []), p]);
  }
  for (const list of byMonth.values()) {
    list.sort((a, b) => String(a.paidDate).localeCompare(String(b.paidDate)) || String(a.createdAt).localeCompare(String(b.createdAt)));
    let rentLeft = baseRent, utilLeft = utilities;
    for (const p of list) {
      const portion = Math.max(0, Number(p.amount) - Number(p.appliedToArrears ?? 0));
      const r = Math.min(portion, rentLeft); rentLeft -= r;
      const u = Math.min(portion - r, utilLeft); utilLeft -= u;
      out.set(p.id, { rent: Math.round(r * 100) / 100, utilities: Math.round(u * 100) / 100 });
    }
  }
  return out;
}

// "Chase Checking ••4821" — bank and last4 are both optional in the schema.
const bankLabel = (b: BankAccount) =>
  bankAccountLabel(b);

const money = (n: number) =>
  n.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const pct = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
const fmtDate = (d?: string | null) => fmtDateSafe(d);
// One page per property. Bills is the property's utility accounts (the old
// /properties/:id page); Tenants holds units and turnover too; Legal holds
// compliance. Old tab names in links land on the tab that holds them now.
const TABS = ['Overview', 'Strategy', 'Tenants', 'Bills', 'Loans', 'Insurance', 'Tax', 'Repairs', 'Expenses', 'Legal', 'Documents'] as const;
type Tab = typeof TABS[number];
const OLD_TABS: Record<string, Tab> = { Units: 'Tenants', Turnover: 'Tenants', Maintenance: 'Repairs', Compliance: 'Legal', Utilities: 'Bills' };

/** A section of a tab that folds away, so a tab holding several things stays short. */
function Fold({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <details className="border-t border-white/5 mt-2 group">
      <summary className="px-6 py-3 text-sm font-medium text-gray-300 cursor-pointer hover:text-white list-none flex items-center gap-2">
        <span className="text-gray-600 text-xs group-open:rotate-90 transition-transform">▶</span>{title}
      </summary>
      {children}
    </details>
  );
}

export default function PropertyHubPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') ?? 'Overview';
  const activeTab: Tab = OLD_TABS[rawTab] ?? ((TABS as readonly string[]).includes(rawTab) ? rawTab as Tab : 'Overview');
  const phone = usePhone();

  const [property, setProperty] = useState<Property | null>(null);
  const [loading, setLoading] = useState(true);

  // Tab data (lazy)
  const [leases, setLeases] = useState<Lease[]>([]);
  const [loans, setLoans]   = useState<Loan[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [policies, setPolicies] = useState<InsurancePolicy[]>([]);
  const [taxes, setTaxes]       = useState<TaxAssessment[]>([]);
  const [improvements, setImprovements] = useState<Improvement[]>([]);
  const [documents, setDocuments] = useState<Document[]>([]);
  const [turnover, setTurnover] = useState<TurnoverReport | null>(null);
  const [pnl, setPnl] = useState<PropertyPnL | null>(null);
  const [showEditProperty, setShowEditProperty] = useState(false);
  const [exportModal, setExportModal] = useState<'rentroll' | 't12' | null>(null);

  const loaded = useRef<Set<Tab>>(new Set());

  function setTab(t: Tab) {
    setSearchParams({ tab: t }, { replace: true });
  }

  // Load property on mount. A failed load must end the spinner: a deleted
  // or merged property (404) says so, anything else offers a retry (#229).
  const [loadError, setLoadError] = useState<'missing' | 'failed' | null>(null);
  const loadProperty = () => {
    if (!id) return;
    // A reload of the same property (after an edit) updates in place; only a first load or another property blanks the page.
    if (property?.id !== id) setLoading(true);
    setLoadError(null);
    getProperty(id)
      .then(p => setProperty(p))
      .catch(e => setLoadError(e?.response?.status === 404 ? 'missing' : 'failed'))
      .finally(() => setLoading(false));
  };
  useEffect(loadProperty, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load tab data lazily. A section that fails to load says so and can be
  // retried (it is taken off the loaded list), rather than staying empty.
  const [tabError, setTabError] = useState<Tab | null>(null);
  const [tabRetry, setTabRetry] = useState(0);
  useEffect(() => {
    // Sections load once the property itself has; a missing property has none.
    if (!id || !property || !activeTab || loaded.current.has(activeTab)) return;
    loaded.current.add(activeTab);
    setTabError(null);
    const fail = () => { loaded.current.delete(activeTab); setTabError(activeTab); };
    let p: Promise<unknown> | null = null;
    if (activeTab === 'Overview') {
      p = Promise.all([
        getLeases({ propertyId: id, status: 'ACTIVE' }),
        getLoans({ propertyId: id, isActive: true }),
        getPropertyPnL(id),
      ]).then(([l, lo, pl]) => { setLeases(l); setLoans(lo); setPnl(pl); });
    } else if (activeTab === 'Tenants') {
      p = Promise.all([getLeases({ propertyId: id }).then(setLeases), getTurnover({ propertyId: id }).then(setTurnover)]);
    } else if (activeTab === 'Loans') {
      p = getLoans({ propertyId: id }).then(setLoans);
    } else if (activeTab === 'Expenses') {
      p = getExpenses({ propertyId: id }).then(setExpenses);
    } else if (activeTab === 'Insurance') {
      p = getInsurancePolicies({ propertyId: id }).then(setPolicies);
    } else if (activeTab === 'Tax') {
      p = getTaxAssessments({ propertyId: id }).then(setTaxes);
    } else if (activeTab === 'Repairs') {
      p = getImprovements({ propertyId: id }).then(setImprovements);
    } else if (activeTab === 'Documents') {
      p = getDocuments({ propertyId: id }).then(setDocuments);
    }
    p?.catch(fail);
  }, [id, property?.id, activeTab, tabRetry]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return (
    <div className="flex items-center justify-center h-64 text-gray-500 text-sm">Loading…</div>
  );
  if (!property) return (
    <div className="flex flex-col items-center justify-center h-64 gap-3 text-sm text-center px-6">
      <p className="text-gray-300">{loadError === 'failed' ? "Couldn't load this property." : 'This property no longer exists.'}</p>
      <p className="text-gray-500 text-xs">{loadError === 'failed' ? 'Check your connection and try again.' : 'It may have been deleted or merged into another.'}</p>
      <div className="flex gap-2">
        {loadError === 'failed' && <button onClick={loadProperty} className="btn btn-primary text-xs">Try again</button>}
        <Link to="/portfolio" className="btn text-xs">Back to Portfolio</Link>
      </div>
    </div>
  );
  const tabFailed = tabError === activeTab ? (
    <div className="card p-4 mb-4 flex items-center justify-between gap-3 text-sm">
      <span className="text-gray-300">Couldn't load {activeTab.toLowerCase()}.</span>
      <button onClick={() => setTabRetry(n => n + 1)} className="btn text-xs">Try again</button>
    </div>
  ) : null;

  const activeLeases = leases.filter(l => l.status === 'ACTIVE');
  const totalRent = activeLeases.reduce((s, l) => s + Number(l.rentAmount), 0);
  const totalArrears = activeLeases.reduce((s, l) => s + Number(l.arrearsBalance), 0);
  const totalDebt = loans.filter(l => l.isActive).reduce((s, l) => s + Number(l.currentBalance ?? 0), 0);
  const equity = Number(property.estimatedValue ?? 0) - totalDebt;
  const units = property.units ?? [];
  const occ = units.length > 0
    ? Math.round(new Set(activeLeases.map(l => l.unitId)).size / units.length * 100)
    : null;

  // What each section shows, and the dialogs; both layouts render these.
  const tabContent = (
    <>
      {tabFailed}
      {activeTab === 'Overview' && <OverviewTab property={property} pnl={pnl} leases={activeLeases} loans={loans.filter(l => l.isActive)} onPropertyChange={setProperty} />}
      {/* The property as a whole: its numbers, taxes and insurance over time, and researched ways to earn more. */}
      {activeTab === 'Strategy' && <PropertyStrategy propertyId={id!} />}
      {activeTab === 'Tenants' && (
        <>
          {searchParams.get('tenant') && !phone && (
            <TenantDetailPage tenantId={searchParams.get('tenant')!} onClose={() => {
              // Opening and closing the panel replace the history entry, so Back leaves the property page instead of reopening the panel.
              const next = new URLSearchParams(searchParams); next.delete('tenant'); setSearchParams(next, { replace: true });
              // The panel may have changed a lease or a payment.
              getLeases({ propertyId: id! }).then(setLeases).catch(() => {});
            }} />
          )}
          <TenantsTab propertyId={id!} leases={leases} setLeases={setLeases} propertyType={property.type} />
          <Fold title="Units"><UnitsTab propertyId={id!} /></Fold>
          <Fold title="Turnover"><TurnoverTab report={turnover} /></Fold>
        </>
      )}
      {activeTab === 'Bills' && <PropertyDetailPage embedded />}
      {activeTab === 'Loans' && <LoansTab propertyId={id!} loans={loans} setLoans={setLoans} />}
      {activeTab === 'Expenses' && <ExpensesTab propertyId={id!} expenses={expenses} setExpenses={setExpenses} />}
      {activeTab === 'Insurance' && <InsuranceTab propertyId={id!} policies={policies} setPolicies={setPolicies} />}
      {activeTab === 'Repairs' && <MaintenanceTab propertyId={id!} items={improvements} setItems={setImprovements} />}
      {activeTab === 'Tax' && <TaxTab propertyId={id!} taxes={taxes} setTaxes={setTaxes} />}
      {activeTab === 'Legal' && (
        <>
          <LegalPage embedded propertyId={id!} />
          <Fold title="Compliance"><div className="px-6 py-5"><CompliancePage propertyId={id!} /></div></Fold>
        </>
      )}
      {activeTab === 'Documents' && <DocumentsTab propertyId={id!} documents={documents} setDocuments={setDocuments} />}
    </>
  );
  const modals = (
    <>
      {showEditProperty && (
        <PropertyEditModal property={property} onClose={() => setShowEditProperty(false)} onSave={setProperty} />
      )}
      {exportModal && (
        <ReportExportModal
          kind={exportModal}
          propertyId={property.id}
          propertyName={property.nickname || property.address}
          onClose={() => setExportModal(null)}
        />
      )}
    </>
  );

  if (phone) return (
    <PropertyHubScreen property={property} tab={activeTab} tabs={TABS}
      stats={{ rent: totalRent, arrears: totalArrears, equity, occupancy: occ, units: units.length }}
      onEdit={() => setShowEditProperty(true)} onExport={setExportModal}
      content={tabContent} modals={modals} />
  );

  return (
    <div>
      {/* Header */}
      <div className="sticky top-0 z-10" style={{ background: '#1e1e1e', borderBottom: '1px solid rgba(255,255,255,0.07)' }}>
        <div className="px-6 pt-4 pb-0">
          <div className="flex items-start justify-between mb-3">
            <div className="flex items-start gap-3">
              <BackLink fallback="/portfolio" className="mt-0.5 text-gray-500 hover:text-gray-300 transition-colors">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M19 12H5M12 19l-7-7 7-7"/>
                </svg>
              </BackLink>
              <div>
                <h1 className="text-base font-semibold text-white leading-tight">
                  {property.nickname || property.address}
                </h1>
                <p className="text-xs text-gray-500 mt-0.5">
                  {property.address}{property.nickname ? '' : ''}, {property.city}, {property.state} {property.zip}
                  {property.ownerEntity ? ` · ${property.ownerEntity}` : ''}
                </p>
              </div>
            </div>
            <div className="flex gap-1.5 flex-wrap justify-end items-center">
              <span className="pill pill-gray">{PROPERTY_TYPE_LABELS[property.type] ?? property.type}</span>
              <span className={`pill ${property.status === 'ACTIVE' ? 'pill-green' : 'pill-gray'}`}>
                {property.status}
              </span>
              {occ !== null && (
                <span className={`pill ${occ === 100 ? 'pill-green' : occ >= 75 ? 'pill-amber' : 'pill-red'}`}>
                  {occ}% occupied
                </span>
              )}
              <button
                onClick={() => setExportModal('rentroll')}
                className="btn text-xs ml-1"
                title="Export a Rent Roll workbook (unit, lease, and rent data)"
              >Rent Roll</button>
              <button
                onClick={() => setExportModal('t12')}
                className="btn text-xs"
                title="Export a trailing-12-month operating statement"
              >T-12</button>
              <button onClick={() => setShowEditProperty(true)} className="btn text-xs ml-1">Edit</button>
            </div>
          </div>

          {/* Quick stats */}
          <div className="flex flex-wrap gap-x-6 gap-y-2 pb-3 text-xs">
            {[
              { label: 'Rent/mo', value: money(totalRent), color: 'text-white' },
              { label: 'Arrears', value: money(totalArrears), color: totalArrears > 0 ? 'text-red-400' : 'text-gray-600' },
              { label: 'Est. value', value: property.estimatedValue ? money(Number(property.estimatedValue)) : '—', color: 'text-white' },
              { label: 'Equity', value: equity > 0 ? money(equity) : '—', color: 'text-emerald-400' },
              { label: 'Acquired', value: property.acquisitionDate ? fmtDateSafe(property.acquisitionDate, 'MMM yyyy') : '—', color: 'text-gray-400' },
              { label: 'Purchase price', value: property.acquisitionPrice ? money(Number(property.acquisitionPrice)) : '—', color: 'text-gray-400' },
            ].map(s => (
              <div key={s.label}>
                <span className="text-gray-500">{s.label}: </span>
                <span className={`font-medium ${s.color}`}>{s.value}</span>
              </div>
            ))}
          </div>

          {/* Tabs */}
          <div className="flex gap-0.5">
            {TABS.map(t => (
              <button key={t} onClick={() => setTab(t)}
                className={`px-3 py-2 text-sm font-medium border-b-2 transition-colors ${
                  activeTab === t
                    ? 'border-amber-500 text-white'
                    : 'border-transparent text-gray-500 hover:text-gray-300'
                }`}>
                {t}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Tab content */}
      <div className="px-6 py-5">
        {tabContent}
      </div>

      {modals}
    </div>
  );
}

// ─── Report export modal (choose columns/rows before downloading) ───────────

function ReportExportModal({ kind, propertyId, propertyName, onClose }: {
  kind: 'rentroll' | 't12'; propertyId: string; propertyName: string; onClose: () => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [manifestLoaded, setManifestLoaded] = useState(kind === 'rentroll');
  const [downloading, setDownloading] = useState(false);

  const rentRollOptions = RENT_ROLL_COLUMNS;
  const [t12IncomeRows, setT12IncomeRows] = useState<string[]>([]);
  const [t12ExpenseRows, setT12ExpenseRows] = useState<string[]>([]);

  useEffect(() => {
    if (kind === 'rentroll') {
      setSelected(new Set(rentRollOptions.map(c => c.key)));
      return;
    }
    getT12Manifest(propertyId).then(m => {
      setT12IncomeRows(m.incomeRows);
      setT12ExpenseRows(m.expenseRows);
      setSelected(new Set([...m.incomeRows, ...m.expenseRows]));
      setManifestLoaded(true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, propertyId]);

  function toggle(key: string) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  async function handleExport() {
    setDownloading(true);
    try {
      if (kind === 'rentroll') {
        await downloadRentRoll(propertyId, propertyName, [...selected]);
      } else {
        // Income rows (Rents Collected, GROSS INCOME, NET INCOME) are always part of
        // the statement's structure — only expense line items are actually optional.
        const rows = t12ExpenseRows.filter(r => selected.has(r));
        await downloadT12(propertyId, propertyName, rows);
      }
      onClose();
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-2xl p-6 max-h-[85vh] overflow-y-auto" style={{ background: '#1a1a1a', border: '1px solid rgba(255,255,255,0.1)' }}>
        <div className="flex justify-between items-center mb-1">
          <h3 className="text-lg font-semibold text-white">{kind === 'rentroll' ? 'Export Rent Roll' : 'Export T-12'}</h3>
          <button onClick={onClose} className="text-gray-500 hover:text-white text-xl leading-none">×</button>
        </div>
        <p className="text-xs text-gray-500 mb-4">Choose what to include.</p>

        {!manifestLoaded ? (
          <p className="text-sm text-gray-500 py-6 text-center">Loading…</p>
        ) : kind === 'rentroll' ? (
          <div className="space-y-1.5 mb-5">
            {rentRollOptions.map(c => (
              <label key={c.key} className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer px-1 py-1 hover:bg-white/5 rounded">
                <input type="checkbox" checked={selected.has(c.key)} onChange={() => toggle(c.key)} />
                {c.label}
              </label>
            ))}
          </div>
        ) : (
          <div className="mb-5">
            <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Income (always included)</p>
            <div className="space-y-1 mb-3">
              {t12IncomeRows.map(label => (
                <p key={label} className="text-sm text-gray-500 px-1 py-1">{label}</p>
              ))}
            </div>
            <p className="text-xs text-gray-500 uppercase tracking-wide mb-1">Expenses</p>
            {t12ExpenseRows.length === 0 ? (
              <p className="text-xs text-gray-600 px-1">No expense data in the trailing 12 months.</p>
            ) : (
              <div className="space-y-1">
                {t12ExpenseRows.map(label => (
                  <label key={label} className="flex items-center gap-2 text-sm text-gray-300 cursor-pointer px-1 py-1 hover:bg-white/5 rounded">
                    <input type="checkbox" checked={selected.has(label)} onChange={() => toggle(label)} />
                    {label}
                  </label>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2">
          <button onClick={onClose} className="btn-ghost px-4 py-2 text-sm">Cancel</button>
          <button disabled={downloading || !manifestLoaded} onClick={handleExport} className="btn-primary px-4 py-2 text-sm disabled:opacity-50">
            {downloading ? 'Exporting…' : 'Export'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Property edit modal ─────────────────────────────────────────────────────

function PropertyEditModal({ property, onClose, onSave }: {
  property: Property; onClose: () => void; onSave: (p: Property) => void;
}) {
  const [form, setForm] = useState({
    nickname: property.nickname ?? '',
    address: property.address,
    addressLine2: property.addressLine2 ?? '',
    city: property.city,
    county: property.county ?? '',
    state: property.state,
    zip: property.zip,
    region: property.region ?? '',
    type: property.type,
    status: property.status,
    ownerEntity: property.ownerEntity ?? '',
    lotSqft: property.lotSqft != null ? String(property.lotSqft) : '',
    parcelGroupName: property.parcelGroupName ?? '',
    notes: property.notes ?? '',
    acquisitionDate: property.acquisitionDate?.slice(0, 10) ?? '',
    acquisitionPrice: property.acquisitionPrice != null ? String(property.acquisitionPrice) : '',
    estimatedValue: property.estimatedValue != null ? String(property.estimatedValue) : '',
    landValue: property.landValue != null ? String(property.landValue) : '',
    valuationDate: property.valuationDate?.slice(0, 10) ?? '',
    valuationNotes: property.valuationNotes ?? '',
  });
  const [saving, setSaving] = useState(false);
  const [lookingUpDetails, setLookingUpDetails] = useState(false);
  const [lookingUpValue, setLookingUpValue] = useState(false);
  const [lookupError, setLookupError] = useState<string | null>(null);

  const f = (field: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm(prev => ({ ...prev, [field]: e.target.value }));

  async function fillDetailsFromRentCast() {
    setLookupError(null);
    setLookingUpDetails(true);
    try {
      const { record } = await lookupPropertyByAddress({ address: form.address, city: form.city, state: form.state, zip: form.zip || undefined });
      if (!record) { setLookupError('No RentCast data found for this address.'); return; }
      setForm(prev => ({
        ...prev,
        zip: prev.zip || record.zipCode || prev.zip,
        county: prev.county || record.county || prev.county,
        lotSqft: prev.lotSqft || (record.lotSize != null ? String(record.lotSize) : prev.lotSqft),
        notes: prev.notes || (record.bedrooms || record.squareFootage
          ? `${record.bedrooms ?? '?'}bd/${record.bathrooms ?? '?'}ba, ${record.squareFootage ?? '?'} sqft, built ${record.yearBuilt ?? '?'} (via RentCast)`
          : prev.notes),
      }));
    } catch (e: any) {
      setLookupError(e?.response?.data?.error || 'RentCast lookup failed.');
    } finally { setLookingUpDetails(false); }
  }

  async function fillValueFromRentCast() {
    setLookupError(null);
    setLookingUpValue(true);
    try {
      const { valuation } = await lookupPropertyByAddress({ address: form.address, city: form.city, state: form.state, zip: form.zip || undefined });
      if (!valuation?.price) { setLookupError('No RentCast valuation found for this address.'); return; }
      setForm(prev => ({
        ...prev,
        estimatedValue: String(valuation.price),
        valuationDate: todayISO(),
        valuationNotes: `RentCast AVM estimate${valuation.priceRangeLow && valuation.priceRangeHigh ? ` ($${valuation.priceRangeLow.toLocaleString()}–$${valuation.priceRangeHigh.toLocaleString()} range)` : ''}, ${new Date().toLocaleDateString()}`,
      }));
    } catch (e: any) {
      setLookupError(e?.response?.data?.error || 'RentCast lookup failed.');
    } finally { setLookingUpValue(false); }
  }

  async function handleSave() {
    if (!form.address || !form.city || !form.state) return;
    setSaving(true);
    try {
      const updated = await updateProperty(property.id, {
        nickname: form.nickname || undefined,
        address: form.address,
        addressLine2: form.addressLine2 || undefined,
        city: form.city,
        county: form.county || undefined,
        state: form.state.toUpperCase(),
        zip: form.zip || undefined,
        region: form.region || undefined,
        type: form.type,
        status: form.status,
        ownerEntity: form.ownerEntity || undefined,
        lotSqft: form.lotSqft ? parseInt(form.lotSqft, 10) : undefined,
        parcelGroupName: form.parcelGroupName || undefined,
        notes: form.notes || undefined,
        acquisitionDate: form.acquisitionDate || undefined,
        acquisitionPrice: form.acquisitionPrice ? parseFloat(form.acquisitionPrice) : undefined,
        estimatedValue: form.estimatedValue ? parseFloat(form.estimatedValue) : undefined,
        landValue: form.landValue ? parseFloat(form.landValue) : undefined,
        valuationDate: form.valuationDate || undefined,
        valuationNotes: form.valuationNotes || undefined,
      } as any);
      onSave(updated);
      onClose();
    } finally { setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="rounded-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto"
        style={{ background: '#1a1a1a', border: '1px solid rgba(255,255,255,0.1)' }}>
        <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 border-b border-white/8" style={{ background: '#1a1a1a' }}>
          <h2 className="text-base font-semibold text-white">Edit property</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-white text-lg leading-none">×</button>
        </div>

        <div className="px-6 py-5 space-y-5">
          {lookupError && (
            <div className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">{lookupError}</div>
          )}
          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Property details</p>
              <button onClick={fillDetailsFromRentCast} disabled={lookingUpDetails || !form.address}
                className="text-xs text-amber-400 hover:text-amber-300 disabled:opacity-40">
                {lookingUpDetails ? 'Looking up…' : 'Auto-fill from RentCast'}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Nickname</label>
                <input value={form.nickname} onChange={f('nickname')} className="input-dark w-full text-sm" placeholder="e.g. Elm Grove" />
              </div>
              <div className="col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Address *</label>
                <AddressInput value={form.address} onChange={v => setForm(prev => ({ ...prev, address: v }))} className="input-dark w-full text-sm"
                  onPick={a => setForm(prev => ({ ...prev, address: a.line1, city: a.city || prev.city, state: a.state || prev.state, zip: a.zip || prev.zip, county: a.county || prev.county }))} />
              </div>
              <div className="col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Address line 2</label>
                <input value={form.addressLine2} onChange={f('addressLine2')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">City *</label>
                <input value={form.city} onChange={f('city')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">County</label>
                <input value={form.county} onChange={f('county')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">State *</label>
                <input value={form.state} onChange={f('state')} maxLength={2} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Zip *</label>
                <input value={form.zip} onChange={f('zip')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Type</label>
                <select value={form.type} onChange={f('type')} className="input-dark w-full text-sm">
                  {Object.entries(PROPERTY_TYPE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Status</label>
                <select value={form.status} onChange={f('status')} className="input-dark w-full text-sm">
                  {['ACTIVE', 'SOLD', 'UNDER_CONTRACT', 'INACTIVE'].map(s => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Owner entity</label>
                <input value={form.ownerEntity} onChange={f('ownerEntity')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Lot size (sqft)</label>
                <input type="number" value={form.lotSqft} onChange={f('lotSqft')} className="input-dark w-full text-sm" />
              </div>
              <div className="col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Parcel group</label>
                <input value={form.parcelGroupName} onChange={f('parcelGroupName')} className="input-dark w-full text-sm" />
              </div>
              <div className="col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Notes</label>
                <textarea value={form.notes} onChange={f('notes')} rows={2} className="input-dark w-full text-sm" />
              </div>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Purchase & valuation</p>
              <button onClick={fillValueFromRentCast} disabled={lookingUpValue || !form.address}
                className="text-xs text-amber-400 hover:text-amber-300 disabled:opacity-40">
                {lookingUpValue ? 'Estimating…' : 'Get automated valuation'}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-gray-500 mb-1">Acquisition date</label>
                <input type="date" value={form.acquisitionDate} onChange={f('acquisitionDate')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Purchase price</label>
                <input type="number" value={form.acquisitionPrice} onChange={f('acquisitionPrice')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Estimated value</label>
                <input type="number" value={form.estimatedValue} onChange={f('estimatedValue')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Land value</label>
                <input type="number" value={form.landValue} onChange={f('landValue')} className="input-dark w-full text-sm" />
              </div>
              <div>
                <label className="block text-xs text-gray-500 mb-1">Valuation date</label>
                <input type="date" value={form.valuationDate} onChange={f('valuationDate')} className="input-dark w-full text-sm" />
              </div>
              <div className="col-span-2">
                <label className="block text-xs text-gray-500 mb-1">Valuation notes</label>
                <input value={form.valuationNotes} onChange={f('valuationNotes')} className="input-dark w-full text-sm" placeholder="e.g. source of estimate" />
              </div>
            </div>
          </div>
        </div>

        <div className="sticky bottom-0 flex justify-end gap-2 px-6 py-4 border-t border-white/8" style={{ background: '#1a1a1a' }}>
          <button onClick={onClose} className="btn text-sm">Cancel</button>
          <button onClick={handleSave} disabled={saving || !form.address || !form.city} className="btn btn-primary text-sm">{saving ? '…' : 'Save changes'}</button>
        </div>
      </div>
    </div>
  );
}

// ─── Overview ──────────────────────────────────────────────────────────────────

// Next occurrence of dueDay (1-31) on or after today, clamped to short months.
function nextDueDate(dueDay: number): Date {
  const today = new Date();
  const thisMonth = new Date(today.getFullYear(), today.getMonth(), Math.min(dueDay, 28));
  const daysInThisMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const clampedThisMonth = new Date(today.getFullYear(), today.getMonth(), Math.min(dueDay, daysInThisMonth));
  if (clampedThisMonth >= new Date(today.getFullYear(), today.getMonth(), today.getDate())) return clampedThisMonth;
  const daysNextMonth = new Date(today.getFullYear(), today.getMonth() + 2, 0).getDate();
  return new Date(today.getFullYear(), today.getMonth() + 1, Math.min(dueDay, daysNextMonth));
}

function OverviewTab({ property, pnl, leases, loans, onPropertyChange }: {
  property: Property; pnl: PropertyPnL | null; leases: Lease[]; loans: Loan[];
  onPropertyChange: (p: Property) => void;
}) {
  const units = property.units ?? [];
  // Units could be created (inside the new-lease modal) but never renamed or
  // removed, so a typo in a label was permanent.
  const [editUnit, setEditUnit] = useState<string | null>(null);
  const [unitLabel, setUnitLabel] = useState('');
  const [busyUnit, setBusyUnit] = useState<string | null>(null);

  const refreshProperty = async () => onPropertyChange(await getProperty(property.id));

  async function saveUnitLabel(unitId: string) {
    const label = unitLabel.trim();
    if (!label) return;
    setBusyUnit(unitId);
    try {
      await updateUnit(unitId, { unitLabel: label });
      setEditUnit(null);
      await refreshProperty();
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not rename that unit.');
    } finally { setBusyUnit(null); }
  }

  async function removeUnit(unitId: string, label: string) {
    const occupied = occupiedUnitIds.has(unitId);
    const warning = occupied
      ? '\n\nThis unit has a lease on it. Deleting it deletes that lease and its payments, notices and rent history too.'
      : '';
    if (!confirm(`Delete unit "${label}"?${warning}\n\nThis cannot be undone.`)) return;
    setBusyUnit(unitId);
    try {
      await deleteUnit(unitId);
      await refreshProperty();
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not delete that unit.');
    } finally { setBusyUnit(null); }
  }

  const occupiedUnitIds = new Set(leases.map(l => l.unitId));
  const totalDebt = loans.reduce((s, l) => s + Number(l.currentBalance ?? 0), 0);
  const equity = Number(property.estimatedValue ?? 0) - totalDebt;
  const ltv = property.estimatedValue && totalDebt
    ? Math.round(totalDebt / Number(property.estimatedValue) * 100)
    : null;
  const appreciation = property.acquisitionPrice && property.estimatedValue
    ? ((Number(property.estimatedValue) - Number(property.acquisitionPrice)) / Number(property.acquisitionPrice) * 100)
    : null;
  const mortgages = loans.filter(l => ['MORTGAGE', 'HELOC', 'SELLER_FINANCING', 'DSCR', 'COMMERCIAL', 'HARD_MONEY'].includes(l.loanType));

  return (
    <div className="space-y-5">
      {/* P&L & key metrics */}
      {pnl && (
        <div>
          <p className="section-label">Performance (trailing 12 months)</p>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
            {[
              { label: 'Rental income', value: money(pnl.rentalIncome), color: 'text-white' },
              { label: 'Op. expenses',  value: money(pnl.operatingExpenses), color: 'text-gray-300' },
              { label: 'NOI',           value: money(pnl.noi), color: pnl.noi >= 0 ? 'text-emerald-400' : 'text-red-400' },
              { label: 'Debt service',  value: money(pnl.debtService), color: 'text-gray-300' },
              { label: 'Cash flow',     value: money(pnl.cashFlow), color: pnl.cashFlow >= 0 ? 'text-emerald-400' : 'text-red-400' },
            ].map(c => (
              <div key={c.label} className="card p-3.5">
                <p className="text-xs text-gray-500 mb-0.5">{c.label}</p>
                <p className={`text-lg font-semibold ${c.color}`}>{c.value}</p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Mortgage / upcoming payments */}
      {mortgages.length > 0 && (
        <div>
          <p className="section-label">Mortgage &amp; upcoming payments</p>
          <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
            {mortgages.map(loan => {
              const total = Number(loan.monthlyPayment ?? 0) + Number(loan.escrowAmount ?? 0);
              const due = loan.dueDay ? nextDueDate(loan.dueDay) : null;
              const daysUntil = due ? Math.round((due.getTime() - Date.now()) / 86400000) : null;
              const urgent = daysUntil !== null && daysUntil <= (loan.gracePeriodDays ?? 5);
              return (
                <Link key={loan.id} to={`/loans/${loan.id}`} className="card p-3.5 block hover:border-amber-500/30 transition-colors">
                  <div className="flex items-start justify-between mb-2">
                    <p className="text-sm font-medium text-white truncate">{loan.lender}</p>
                    {loan.currentBalance != null && <p className="text-xs text-gray-500 flex-shrink-0 ml-2">{money(Number(loan.currentBalance))} bal.</p>}
                  </div>
                  <p className="text-lg font-semibold text-white">{total > 0 ? money(total) : '—'}<span className="text-xs text-gray-500 font-normal">/mo</span></p>
                  {due ? (
                    <p className={`text-xs mt-1 ${urgent ? 'text-amber-400' : 'text-gray-500'}`}>
                      Due {format(due, 'MMM d')}{daysUntil !== null && ` · ${daysUntil <= 0 ? 'today' : `${daysUntil}d`}`}
                      {loan.gracePeriodDays ? ` (${loan.gracePeriodDays}d grace)` : ''}
                    </p>
                  ) : (
                    <p className="text-xs text-gray-600 mt-1">No due date on file</p>
                  )}
                </Link>
              );
            })}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
        {/* Property details */}
        <div>
          <p className="section-label">Property details</p>
          <div className="card p-4 space-y-2.5">
            {[
              ['Address', `${property.address}${property.addressLine2 ? `, ${property.addressLine2}` : ''}, ${property.city}, ${property.state} ${property.zip}`],
              ['County', property.county ?? '—'],
              ['Type', PROPERTY_TYPE_LABELS[property.type] ?? property.type],
              ['Status', property.status],
              ['Owner entity', property.ownerEntity ?? '—'],
              ['Lot size', property.lotSqft ? `${property.lotSqft.toLocaleString()} sqft` : '—'],
              ['Parcel group', property.parcelGroupName ?? '—'],
              ['Notes', property.notes ?? '—'],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-4 text-sm">
                <span className="text-gray-500 flex-shrink-0">{k}</span>
                <span className="text-gray-200 text-right">{v}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Financials */}
        <div>
          <p className="section-label">Purchase & valuation</p>
          <div className="card p-4 space-y-2.5">
            {[
              ['Acquisition date', property.acquisitionDate ? fmtDate(property.acquisitionDate) : '—'],
              ['Purchase price', property.acquisitionPrice ? money(Number(property.acquisitionPrice)) : '—'],
              ['Estimated value', property.estimatedValue ? money(Number(property.estimatedValue)) : '—'],
              ['Land value', property.landValue ? money(Number(property.landValue)) : '—'],
              ['Valuation date', property.valuationDate ? fmtDate(property.valuationDate) : '—'],
              ['Appreciation', appreciation !== null ? pct(appreciation) : '—'],
              ['Total debt', totalDebt > 0 ? money(totalDebt) : '—'],
              ['Equity', equity > 0 ? money(equity) : '—'],
              ['LTV', ltv !== null ? `${ltv}%` : '—'],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-4 text-sm">
                <span className="text-gray-500 flex-shrink-0">{k}</span>
                <span className="text-gray-200 text-right">{v}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Units */}
      {units.length > 0 && (
        <div>
          <p className="section-label">{units.length} units</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {units.map(u => {
              const occupied = occupiedUnitIds.has(u.id);
              return (
                <div key={u.id} className="card p-3 group">
                  <div className="flex items-center justify-between mb-1.5 gap-2">
                    {editUnit === u.id ? (
                      <input autoFocus value={unitLabel} onChange={e => setUnitLabel(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') saveUnitLabel(u.id); if (e.key === 'Escape') setEditUnit(null); }}
                        onBlur={() => saveUnitLabel(u.id)}
                        className="input-dark text-sm flex-1 min-w-0" />
                    ) : (
                      <p className="text-sm font-medium text-white truncate">{u.unitLabel}</p>
                    )}
                    <span className={`pill flex-shrink-0 ${occupied ? 'pill-green' : 'pill-gray'}`}>
                      {occupied ? 'Occupied' : 'Vacant'}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs text-gray-500 truncate">
                      {[u.bedrooms ? `${u.bedrooms}bd` : null, u.bathrooms ? `${u.bathrooms}ba` : null, u.sqft ? `${u.sqft} sqft` : null].filter(Boolean).join(' · ') || 'No details'}
                    </p>
                    {editUnit !== u.id && (
                      <div className="flex gap-2 flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity">
                        <button onClick={() => { setEditUnit(u.id); setUnitLabel(u.unitLabel); }} disabled={busyUnit === u.id}
                          className="text-xs text-gray-500 hover:text-amber-400 disabled:opacity-40">Rename</button>
                        <button onClick={() => removeUnit(u.id, u.unitLabel)} disabled={busyUnit === u.id}
                          className="text-xs text-gray-600 hover:text-red-400 disabled:opacity-40">Delete</button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Turnover ──────────────────────────────────────────────────────────────────
// Tenancy history per unit, the vacancy gap between consecutive tenants, and
// what that gap cost. All of it derives from the lease timeline, so it works
// over leases entered long before this view existed.

function TurnoverTab({ report }: { report: TurnoverReport | null }) {
  if (!report) return <div className="text-center py-12 text-gray-500 text-sm">Loading…</div>;

  const { summary, units } = report;
  if (units.length === 0) {
    return <div className="text-center py-12 text-gray-500 text-sm">No lease history for this property yet</div>;
  }

  const days = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <Stat label="Turnovers" value={String(summary.turnovers)}
          sub={summary.avgVacancyDays != null ? `${summary.avgVacancyDays} days avg vacant` : undefined} />
        <Stat label="Rent lost to vacancy" value={money(summary.totalRentLost)} tone={summary.totalRentLost > 0 ? 'red' : undefined}
          sub={summary.totalDaysVacant > 0 ? `over ${days(summary.totalDaysVacant)}` : summary.noAcquisitionDate ? 'add the Acquired date (Edit) to count the time empty after purchase' : 'no vacancy recorded'} />
        <Stat label="Avg tenancy" value={summary.avgTenancyMonths != null ? `${summary.avgTenancyMonths} mo` : '—'}
          sub={summary.unitsTracked > 1 ? `across ${summary.unitsTracked} units` : undefined} />
        <Stat label="Vacant now" value={String(summary.currentlyVacant)}
          tone={summary.currentlyVacant > 0 ? 'red' : undefined}
          sub={summary.currentlyVacant > 0 ? `${money(summary.ongoingRentLost)} lost so far` : 'fully occupied'} />
      </div>

      {units.map(u => <UnitTurnoverCard key={u.unitId} unit={u} />)}
    </div>
  );
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'red' | 'green' }) {
  const color = tone === 'red' ? 'text-red-400' : tone === 'green' ? 'text-emerald-400' : 'text-white';
  return (
    <div className="card px-4 py-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-lg font-semibold ${color}`}>{value}</p>
      {sub && <p className="text-xs text-gray-600">{sub}</p>}
    </div>
  );
}

function UnitTurnoverCard({ unit }: { unit: UnitTurnover }) {
  const names = (ns: string[]) => (ns.length ? ns.join(', ') : 'Unnamed tenant');
  // Newest first reads better as a history — the current tenant is on top.
  const tenancies = unit.tenancies.slice().reverse();
  const turnoverFor = (leaseId: string) => unit.turnovers.find(t => t.incomingLeaseId === leaseId);

  return (
    <div className="card overflow-hidden">
      <div className="px-4 py-3 flex items-center justify-between" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <p className="text-sm font-semibold text-white">Unit {unit.unitLabel}</p>
        <p className="text-xs text-gray-500">
          {unit.tenancies.length} tenanc{unit.tenancies.length === 1 ? 'y' : 'ies'}
          {unit.turnovers.length > 0 && ` · ${unit.turnovers.length} turnover${unit.turnovers.length === 1 ? '' : 's'}`}
        </p>
      </div>

      {unit.currentVacancy && (
        <div className="px-4 py-2.5 text-xs" style={{ background: 'rgba(239,68,68,0.08)', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
          {unit.currentVacancy.neverLet ? (<>
            <span className="text-red-400 font-medium">Vacant{unit.currentVacancy.daysVacant != null ? ` ${unit.currentVacancy.daysVacant} days` : ''}</span>
            <span className="text-gray-400"> — no tenant on record{unit.currentVacancy.vacatedOn ? ` since it was bought ${fmtDateSafe(unit.currentVacancy.vacatedOn)}` : ''}. Add a lease (or a past one under Occupancy history) to count the rent lost.</span>
          </>) : unit.currentVacancy.vacatedOn == null ? (<>
            <span className="text-red-400 font-medium">Vacant</span>
            <span className="text-gray-400"> — {names(unit.currentVacancy.lastTenants)}'s lease ended with no end date. Add the move-out date (Edit on the lease) to count the days and rent lost.</span>
          </>) : (<>
            <span className="text-red-400 font-medium">Vacant {unit.currentVacancy.daysVacant} days</span>
            <span className="text-gray-400">
              {' '}since {fmtDateSafe(unit.currentVacancy.vacatedOn)} — {names(unit.currentVacancy.lastTenants)} moved out.
              {' '}{money(unit.currentVacancy.lostSoFar ?? 0)} lost at {money(unit.currentVacancy.lastRent ?? 0)}/mo, and counting.
            </span>
          </>)}
        </div>
      )}

      {unit.earlierNotOnRecord && (
        <div className="px-4 py-2 text-xs text-gray-500" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
          The first tenant on record moved in over a year after the property was bought, so earlier tenants aren't entered. Add them (past leases) to count those turnovers.
        </div>
      )}
      {unit.sinceAcquisition && (
        <div className="px-4 py-2.5 text-xs" style={{ background: 'rgba(245,166,35,0.06)', borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
          <span className="text-amber-300 font-medium">Vacant {unit.sinceAcquisition.daysVacant} days after acquisition</span>
          <span className="text-gray-400">
            {' '}— bought {fmtDateSafe(unit.sinceAcquisition.acquiredOn)}, {names(unit.sinceAcquisition.tenants)} moved in {fmtDateSafe(unit.sinceAcquisition.firstMoveIn)}.
            {' '}{money(unit.sinceAcquisition.rentLost)} lost at {money(unit.sinceAcquisition.rent)}/mo.
          </span>
        </div>
      )}

      <div className="px-4 py-3 space-y-0">
        {tenancies.map((t, i) => {
          const gap = turnoverFor(t.leaseId);
          return (
            <div key={t.leaseId}>
              <div className="flex items-start gap-3 py-2">
                <span className={`mt-1.5 w-1.5 h-1.5 rounded-full flex-shrink-0 ${t.isCurrent ? 'bg-emerald-400' : 'bg-gray-600'}`} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-white">
                    {names(t.tenants)}
                    {t.businessName && <span className="text-gray-400"> · {t.businessName}</span>}
                    {t.isCurrent && <span className="pill pill-green text-xs ml-2">Current</span>}
                  </p>
                  <p className="text-xs text-gray-500">
                    {fmtDateSafe(t.startDate)} – {t.isCurrent ? 'present' : (t.endDate ? fmtDateSafe(t.endDate) : 'no end date')}
                    {t.months != null && ` · ${t.months} mo`}
                  </p>
                </div>
                <p className="text-sm text-white flex-shrink-0">{money(t.rentAmount)}/mo</p>
              </div>

              {/* The gap that preceded this tenancy, drawn between the two it separates. */}
              {gap && (
                <div className="ml-[0.6rem] pl-4 py-2 text-xs" style={{ borderLeft: '2px dashed rgba(255,255,255,0.12)' }}>
                  {gap.daysVacant > 0 ? (
                    <span className="text-gray-400">
                      <span className="text-amber-400 font-medium">{gap.daysVacant} days vacant</span>
                      {' '}· {money(gap.rentLost)} lost rent
                    </span>
                  ) : (
                    <span className="text-emerald-400">No vacancy — re-let immediately</span>
                  )}
                  {gap.rentChange !== 0 && (
                    <span className={gap.rentChange > 0 ? 'text-emerald-400' : 'text-red-400'}>
                      {' '}· rent {gap.rentChange > 0 ? 'up' : 'down'} {money(Math.abs(gap.rentChange))}
                      {gap.rentChangePct != null && ` (${pct(gap.rentChangePct)})`}
                    </span>
                  )}
                  {gap.daysVacant > 0 && gap.rentChange > 0 && (
                    <span className="text-gray-600">
                      {' '}· breaks even in {Math.ceil(gap.rentLost / gap.rentChange)} mo
                    </span>
                  )}
                </div>
              )}
              {i < tenancies.length - 1 && !gap && <div className="ml-[0.6rem] h-2" style={{ borderLeft: '2px solid rgba(255,255,255,0.06)' }} />}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Tenants ───────────────────────────────────────────────────────────────────

function TenantsTab({ propertyId, leases, setLeases, propertyType }: {
  propertyId: string; leases: Lease[]; setLeases: (l: Lease[]) => void; propertyType?: PropertyType;
}) {
  // A tenant opens as a panel here on a computer; a phone goes to the tenant's own screen.
  const onPhone = usePhone();
  const isCommercial = propertyType === 'COMMERCIAL';
  const [filterStatus, setFilterStatus] = useState('ACTIVE');
  const [showPayForm, setShowPayForm] = useState<string | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate]     = useState(() => todayISO());
  const [payForMonth, setPayForMonth] = useState(() => thisMonthISO());
  // The month follows the date paid until the owner picks one: a payment dated
  // Sep 1 but logged in October was filed under October, which then read paid.
  const [payMonthTouched, setPayMonthTouched] = useState(false);
  const [payMethod, setPayMethod] = useState('ZELLE');
  const [payNotes, setPayNotes]   = useState('');
  const [payBankAccountId, setPayBankAccountId] = useState('');
  const [payStatus, setPayStatus] = useState('RECEIVED');
  const [payExpectedDate, setPayExpectedDate] = useState('');
  const [payApplyTo, setPayApplyTo] = useState<PaymentApplyTo>('CURRENT');
  // Rent, or utilities the tenant is paying back (matched to the bills it covers).
  const [payFor, setPayFor] = useState<'RENT' | 'UTILITY'>('RENT');
  const [reimbItems, setReimbItems] = useState<Record<string, ReimbursableBills>>({});
  const [reimbAlloc, setReimbAlloc] = useState<Record<string, string>>({});
  const [reimbTouched, setReimbTouched] = useState(false);
  const [reimbPays, setReimbPays] = useState<Record<string, ReimbursementPaymentRow[]>>({});
  const [payError, setPayError] = useState<string | null>(null);
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [saving, setSaving]       = useState(false);
  // Security deposit received — its own form, its own table, never rent.
  const [showDepositForm, setShowDepositForm] = useState<string | null>(null);
  const [depForm, setDepForm] = useState({ amount: '', paidDate: todayISO(), method: 'ZELLE', bankAccountId: '', notes: '' });
  const [deletingDeposit, setDeletingDeposit] = useState<string | null>(null);
  const [expandLease, setExpandLease] = useState<string | null>(null);
  const [payments, setPayments] = useState<Record<string, any[]>>({});
  const [editLease, setEditLease] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    unitId: '', rentAmount: '', securityDeposit: '', startDate: '', endDate: '',
    leaseType: 'MONTH_TO_MONTH', status: 'ACTIVE', arrearsBalance: '', notes: '',
    rentEffectiveDate: '',
    lateFeeAmount: '', lateFeePercent: '', lateFeeGraceDays: '', businessName: '', rentDueDay: '',
    autoLateFee: false, paymentsApplyTo: 'CURRENT', firstMonthRent: '', proratedNextMonth: false,
  });
  // Inline "add scheduled increase" form (date + amount OR percent/range + note)
  const [siForm, setSiForm] = useState({ effectiveDate: '', newAmount: '', percent: '', percentMax: '', note: '' });
  // Inline "add utility contribution" form (which utility + how much of the payment)
  const [ucForm, setUcForm] = useState({ category: 'WATER', amount: '', note: '' });
  const [aliasForm, setAliasForm] = useState({ name: '', note: '' });
  const [editTenantIds, setEditTenantIds] = useState<string[]>([]);
  const [newTenantName, setNewTenantName] = useState('');
  const [deletingTenant, setDeletingTenant] = useState<string | null>(null);
  const [deletingLease, setDeletingLease] = useState<string | null>(null);
  const [deletingPayment, setDeletingPayment] = useState<string | null>(null);
  const [editPayment, setEditPayment] = useState<string | null>(null);
  const [savingPayment, setSavingPayment] = useState(false);
  const [payEdit, setPayEdit] = useState({ month: '', paidDate: '', amount: '', method: 'ZELLE', status: 'RECEIVED', expectedDate: '', notes: '', applyTo: 'CURRENT' as PaymentApplyTo });
  const [savingEdit, setSavingEdit] = useState(false);
  const [uploadingDoc, setUploadingDoc] = useState(false);
  const [docCategory, setDocCategory] = useState<string>('LEASE');
  const [leaseDocs, setLeaseDocs] = useState<Record<string, DocType[]>>({});
  // AI-suggested lease terms from an uploaded lease agreement (user confirms)
  const [suggested, setSuggested] = useState<{ leaseId: string; terms: ExtractedLeaseTerms; file: string } | null>(null);
  const [applyingTerms, setApplyingTerms] = useState(false);
  const [extracting, setExtracting] = useState(false);
  // ?newLease=1 (from the Rent Roll) opens the form straight away.
  const [leaseParams, setLeaseParams] = useSearchParams();
  const [showNewLease, setShowNewLease] = useState(() => leaseParams.get('newLease') === '1');
  useEffect(() => {
    if (leaseParams.get('newLease') !== '1') return;
    const next = new URLSearchParams(leaseParams); next.delete('newLease');
    setLeaseParams(next, { replace: true });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [units, setUnits] = useState<Unit[]>([]);
  const [allTenants, setAllTenants] = useState<Tenant[]>([]);
  const [rentChanges, setRentChanges] = useState<Record<string, RentChange[]>>({});
  // Inline "add past rent change" mini-form state, keyed by lease id
  const [rcForm, setRcForm] = useState<{ leaseId: string; effectiveDate: string; newAmount: string; note: string } | null>(null);

  useEffect(() => {
    getUnits({ propertyId }).then(setUnits);
    getTenants().then(setAllTenants);
    // Only the accounts actually available to attribute a deposit to.
    getBankAccounts().then(bs => setBankAccounts(bs.filter(b => b.isActive)));
  }, [propertyId]);

  // ?editLease=<id> (from a tenant's page): open that lease in this editor once the leases are in.
  useEffect(() => {
    const id = leaseParams.get('editLease');
    if (!id) return;
    const lease = leases.find(l => l.id === id);
    if (!lease) return;
    // A terminated or ended lease is hidden by the default Active filter: show its status so the editor is seen.
    if (filterStatus && lease.status !== filterStatus) setFilterStatus(lease.status);
    openEditLease(lease);
    const next = new URLSearchParams(leaseParams); next.delete('editLease');
    setLeaseParams(next, { replace: true });
    setTimeout(() => document.getElementById(`lease-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leases, leaseParams]);

  function openEditLease(lease: Lease) {
    setEditForm({
      unitId: lease.unitId,
      rentAmount: String(rentBreakdown(lease).baseRent),
      securityDeposit: String(lease.securityDeposit ?? ''),
      startDate: lease.startDate?.slice(0, 10) ?? '',
      endDate: lease.endDate?.slice(0, 10) ?? '',
      leaseType: lease.leaseType,
      status: lease.status,
      arrearsBalance: String(lease.arrearsBalance ?? ''),
      notes: lease.notes ?? '',
      rentEffectiveDate: '',
      lateFeeAmount: lease.lateFeeAmount != null ? String(lease.lateFeeAmount) : '',
      lateFeePercent: lease.lateFeePercent != null ? String(lease.lateFeePercent) : '',
      lateFeeGraceDays: lease.lateFeeGraceDays != null ? String(lease.lateFeeGraceDays) : '',
      businessName: lease.businessName ?? '',
      rentDueDay: lease.rentDueDay != null ? String(lease.rentDueDay) : '',
      autoLateFee: !!lease.autoLateFee,
      paymentsApplyTo: lease.paymentsApplyTo ?? 'CURRENT',
      firstMonthRent: lease.firstMonthRent != null ? String(lease.firstMonthRent) : '',
      proratedNextMonth: !!lease.proratedNextMonth,
    });
    setSiForm({ effectiveDate: '', newAmount: '', percent: '', percentMax: '', note: '' });
    setUcForm({ category: 'WATER', amount: '', note: '' });
    setEditTenantIds((lease.leaseTenants ?? []).map(lt => lt.tenantId));
    setNewTenantName('');
    setDocCategory('LEASE');
    setEditLease(lease.id);
    if (!leaseDocs[lease.id]) getLeaseDocuments(lease.id).then(d => setLeaseDocs(prev => ({ ...prev, [lease.id]: d })));
  }

  async function addCoTenant() {
    const name = newTenantName.trim();
    if (!name) return;
    const created = await createTenant({ fullName: name });
    setAllTenants(prev => [...prev, created]);
    setEditTenantIds(prev => [...prev, created.id]);
    setNewTenantName('');
  }

  // Permanently delete the tenant record itself — not the same as taking them
  // off this lease. The LeaseTenant links cascade, so the tenant disappears
  // from every lease they were on (here and on other properties), which is why
  // we re-fetch leases afterwards rather than just patching local state.
  async function deleteTenantRecord(tenantId: string) {
    const fromLease = leases.flatMap(l => l.leaseTenants ?? []).find(lt => lt.tenantId === tenantId)?.tenant;
    const name = (fromLease ?? allTenants.find(x => x.id === tenantId))?.fullName ?? 'this tenant';
    const onLeases = leases.filter(l => (l.leaseTenants ?? []).some(lt => lt.tenantId === tenantId)).length;
    const warning = onLeases > 0
      ? `\n\nThey are on ${onLeases} lease${onLeases === 1 ? '' : 's'} at this property and will be removed from ${onLeases === 1 ? 'it' : 'them'}. The lease${onLeases === 1 ? '' : 's'}, rent history, and payments are kept.`
      : '';
    if (!confirm(`Permanently delete ${name}?${warning}\n\nThis cannot be undone. To just take them off this lease instead, use the ✕ on their name.`)) return;
    setDeletingTenant(tenantId);
    try {
      await deleteTenant(tenantId);
      setAllTenants(prev => prev.filter(x => x.id !== tenantId));
      setEditTenantIds(prev => prev.filter(x => x !== tenantId));
      setLeases(await getLeases({ propertyId }));
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not delete that tenant.');
    } finally {
      setDeletingTenant(null);
    }
  }

  // Deleting a lease cascades hard — payments, notices, rent history, scheduled
  // increases and utility splits all go with it, and the payments feed Budget
  // and the P&L. So spell out what is about to be lost, with real counts.
  async function deleteLeaseRecord(lease: Lease) {
    setDeletingLease(lease.id);
    try {
      // The list endpoint caps rentPayments at 6, so it can't tell us how much
      // history this would take. Fetch the full lease for accurate counts.
      const full = await getLease(lease.id);
      const payments = full.rentPayments?.length ?? 0;
      const notices  = full.rentNotices?.length ?? 0;
      const changes  = full.rentChanges?.length ?? 0;
      const names = (lease.leaseTenants ?? []).map(lt => lt.tenant.fullName).join(', ') || 'no tenants';
      const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;

      const lost = [
        payments && plural(payments, 'logged rent payment'),
        notices  && plural(notices,  'notice'),
        changes  && plural(changes,  'rent history entry', 'rent history entries'),
      ].filter(Boolean) as string[];

      const message = [
        `Delete the lease for ${names} — Unit ${lease.unit?.unitLabel ?? '—'}, ${money(Number(lease.rentAmount))}/mo?`,
        lost.length ? `\nThis also permanently deletes ${lost.join(', ')}.` : '',
        payments ? 'Those payments will no longer count toward Budget or the P&L.' : '',
        '\nThe tenants themselves are kept. This cannot be undone.',
      ].filter(Boolean).join('\n');

      if (!confirm(message)) return;

      await deleteLease(lease.id);
      if (editLease === lease.id) setEditLease(null);
      if (expandLease === lease.id) setExpandLease(null);
      setLeases(await getLeases({ propertyId }));
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not delete that lease.');
    } finally {
      setDeletingLease(null);
    }
  }

  async function addAlias(leaseId: string) {
    const name = aliasForm.name.trim();
    if (!name) return;
    await addPaymentAlias(leaseId, { name, note: aliasForm.note.trim() || undefined });
    setAliasForm({ name: '', note: '' });
    setLeases(await getLeases({ propertyId }));
  }

  async function removeAlias(leaseId: string, aliasId: string) {
    await deletePaymentAlias(leaseId, aliasId);
    setLeases(await getLeases({ propertyId }));
  }

  function openPaymentEdit(p: any) {
    setPayEdit({
      // The month it pays (YYYY-MM): a payment logged in a later month for an earlier one is moved here.
      month: (p.periodDate ?? '').slice(0, 7),
      paidDate: (p.paidDate ?? '').slice(0, 10),
      amount: String(p.amount ?? ''),
      method: p.method ?? 'OTHER',
      status: p.status ?? 'RECEIVED',
      expectedDate: (p.expectedDate ?? '').slice(0, 10),
      notes: p.notes ?? '',
      // What it did, so saving without touching it keeps it.
      applyTo: p.applyTo ?? (Number(p.appliedToArrears ?? 0) > 0 && Number(p.appliedToArrears) >= Number(p.amount) ? 'ARREARS' : (leases.find(l => l.id === p.leaseId)?.paymentsApplyTo ?? 'CURRENT')),
    });
    setEditPayment(p.id);
  }

  // Editing an amount, date or status changes how much of the payment pays down
  // arrears and whether the month reads as covered, and both are derived on the
  // server — so reload the lease rather than patching local state.
  async function refreshAfterPayment(leaseId: string) {
    const [fresh, updated] = await Promise.all([
      getRentPayments({ leaseId }),
      getLeases({ propertyId }),
    ]);
    setPayments(prev => ({ ...prev, [leaseId]: fresh }));
    setLeases(updated);
  }

  async function savePaymentEdit(leaseId: string, p: any) {
    const amount = parseFloat(payEdit.amount);
    if (!payEdit.amount || Number.isNaN(amount) || amount <= 0) {
      alert('Enter an amount greater than zero.');
      return;
    }
    setSavingPayment(true);
    try {
      if (!/^\d{4}-\d{2}$/.test(payEdit.month)) { alert('Pick the month this payment is for.'); setSavingPayment(false); return; }
      await updateRentPayment(p.id, {
        periodDate: `${payEdit.month}-01`,
        amount,
        paidDate: payEdit.paidDate || undefined,
        method: payEdit.method,
        status: payEdit.status,
        expectedDate: payEdit.status === 'PENDING' ? (payEdit.expectedDate || null) : null,
        notes: payEdit.notes || null,
        applyTo: payEdit.applyTo,
      });
      setEditPayment(null);
      await refreshAfterPayment(leaseId);
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not save that payment.');
    } finally { setSavingPayment(false); }
  }

  // Pending money arriving: the server stamps today as the paid date and runs
  // the arrears split that was skipped while it was only committed.
  async function markReceived(leaseId: string, p: any) {
    setSavingPayment(true);
    try {
      await updateRentPayment(p.id, { status: 'RECEIVED' });
      await refreshAfterPayment(leaseId);
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not update that payment.');
    } finally { setSavingPayment(false); }
  }

  // Deleting a payment moves money: whatever it applied to arrears goes back on
  // the balance, and the month it covered may fall overdue again. Both are
  // server-side, so reload the lease rather than patching local state.
  async function removePayment(leaseId: string, p: any) {
    const applied = Number(p.appliedToArrears ?? 0);
    const message = [
      `Delete the ${money(Number(p.amount))} payment from ${fmtDateSafe(p.paidDate)}?`,
      applied > 0 ? `\n${money(applied)} of it paid down the balance and will be added back.` : '',
      '\nThis cannot be undone.',
    ].filter(Boolean).join('\n');
    if (!confirm(message)) return;

    setDeletingPayment(p.id);
    try {
      await deleteRentPayment(p.id);
      const [fresh, updatedLeases] = await Promise.all([
        getRentPayments({ leaseId }),
        getLeases({ propertyId }),
      ]);
      setPayments(prev => ({ ...prev, [leaseId]: fresh }));
      setLeases(updatedLeases);
    } catch (err: any) {
      alert(err?.response?.data?.error ?? 'Could not delete that payment.');
    } finally {
      setDeletingPayment(null);
    }
  }

  async function saveEditLease(leaseId: string) {
    // The field is the rent; the total saved is rent plus the utilities billed on top.
    const current = leases.find(l => l.id === leaseId);
    const utilities = current ? rentBreakdown(current).utilities : 0;
    const rentChanged = current ? parseFloat(editForm.rentAmount || '0') !== rentBreakdown(current).baseRent : false;
    setSavingEdit(true);
    try {
      await updateLease(leaseId, {
        unitId: editForm.unitId || undefined,
        rentAmount: parseFloat(editForm.rentAmount) ? round2(parseFloat(editForm.rentAmount) + utilities) : undefined,
        securityDeposit: editForm.securityDeposit ? parseFloat(editForm.securityDeposit) : null,
        startDate: editForm.startDate || null,
        endDate: editForm.endDate || null,
        leaseType: editForm.leaseType,
        status: editForm.status,
        arrearsBalance: editForm.arrearsBalance !== '' ? parseFloat(editForm.arrearsBalance) : undefined,
        notes: editForm.notes || undefined,
        tenantIds: editTenantIds,
        rentEffectiveDate: rentChanged && editForm.rentEffectiveDate ? editForm.rentEffectiveDate : undefined,
        lateFeeAmount: editForm.lateFeeAmount ? parseFloat(editForm.lateFeeAmount) : null,
        lateFeePercent: editForm.lateFeePercent ? parseFloat(editForm.lateFeePercent) : null,
        lateFeeGraceDays: editForm.lateFeeGraceDays ? parseInt(editForm.lateFeeGraceDays) : null,
        businessName: editForm.businessName || null,
        rentDueDay: editForm.rentDueDay ? parseInt(editForm.rentDueDay) : null,
        autoLateFee: editForm.autoLateFee && !!(editForm.lateFeeAmount || editForm.lateFeePercent),
        paymentsApplyTo: editForm.paymentsApplyTo,
        firstMonthRent: editForm.firstMonthRent !== '' ? parseFloat(editForm.firstMonthRent) : null,
        proratedNextMonth: editForm.proratedNextMonth,
      });
      const updated = await getLeases({ propertyId });
      setLeases(updated);
      // A lease made active again (or ended) leaves the list it was in: follow it, so the change shows.
      if (filterStatus && editForm.status !== filterStatus) setFilterStatus(editForm.status);
      // Refresh rent-change history if this lease's history is open
      if (rentChanges[leaseId]) getRentChanges(leaseId).then(rc => setRentChanges(prev => ({ ...prev, [leaseId]: rc })));
      setEditLease(null);
    } catch (err: any) {
      // A failed save said nothing before, and read as the change not taking.
      alert(err?.response?.data?.error ?? 'Could not save the lease. Check the fields and try again.');
    } finally { setSavingEdit(false); }
  }

  // Several files: one after another, the lease's terms read from the first agreement only.
  async function handleLeaseDocUploads(leaseId: string, files: File[]) {
    for (const [n, f] of files.entries()) await handleLeaseDocUpload(leaseId, f, n === 0);
  }
  async function handleLeaseDocUpload(leaseId: string, file: File, readTerms = true) {
    setUploadingDoc(true);
    try {
      const reader = new FileReader();
      const base64: string = await new Promise((resolve, reject) => {
        reader.onload = () => resolve((reader.result as string).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      // Categorized attachment (application / ID / screening / lease / other)
      await addLeaseDocument(leaseId, { fileData: base64, filename: file.name, category: docCategory });
      // Keep the lease's primary documentUrl in sync when it's the lease agreement,
      // so existing lease-agreement views still resolve. Best-effort — a hiccup
      // here must not fail the upload the user just made.
      if (docCategory === 'LEASE') {
        try {
          await uploadLeaseDocument(leaseId, base64, file.name);
          setLeases(await getLeases({ propertyId }));
        } catch { /* legacy sync is optional; the categorized doc is saved */ }
      }
      const docs = await getLeaseDocuments(leaseId);
      setLeaseDocs(prev => ({ ...prev, [leaseId]: docs }));

      // For a lease agreement, offer to read the term dates out of the PDF.
      if (docCategory === 'LEASE' && readTerms) {
        setExtracting(true);
        try {
          const terms = await extractLeaseTerms(leaseId, base64, file.name);
          if (terms.startDate || terms.endDate || terms.rentAmount) {
            setSuggested({ leaseId, terms, file: file.name });
          }
        } catch { /* extraction is a convenience; the upload already succeeded */ }
        finally { setExtracting(false); }
      }
    } catch (err: any) {
      const msg = err?.response?.status === 413
        ? 'That file is too large to upload. Try a smaller PDF or compress it.'
        : (err?.response?.data?.error || 'Upload failed. Please try again.');
      alert(msg);
    } finally { setUploadingDoc(false); }
  }

  // Copy AI-read lease terms into the edit form. Only fills fields the
  // document actually stated; nothing is saved until "Save changes".
  //
  // The rest is added to the lease straight away, skipping anything it
  // already has: rent steps still to come (by date), utilities billed with
  // rent (by utility), guarantors as expected payer names, tenants' missing
  // email and phone, and the summary of the agreement.
  async function applySuggestedTerms() {
    if (!suggested) return;
    const t = suggested.terms;
    const plan = rentPlan(t);
    const lease = leases.find(l => l.id === suggested.leaseId);
    if (lease) {
      setApplyingTerms(true);
      try {
        const haveDates = new Set((lease.scheduledIncreases ?? []).map(si => String(si.effectiveDate).slice(0, 10)));
        for (const st of plan.futureSteps.filter(x => !haveDates.has(x.effectiveDate))) {
          await addScheduledIncrease(lease.id, { effectiveDate: st.effectiveDate, newAmount: st.newAmount, percent: st.newAmount == null ? st.percent : null, note: st.note });
        }
        const haveUtil = new Set((lease.utilityCharges ?? []).map(u => u.category));
        for (const u of t.utilityCharges.filter(x => !haveUtil.has(x.category))) {
          await addLeaseUtilityCharge(lease.id, { category: u.category, amount: u.amount, note: u.note });
        }
        const havePayers = new Set([...(lease.paymentAliases ?? []).map(a => a.name.toLowerCase()), ...(lease.leaseTenants ?? []).map(lt => lt.tenant.fullName.toLowerCase())]);
        for (const g of t.details.guarantors.filter(g => !havePayers.has(g.fullName.toLowerCase()))) {
          await addPaymentAlias(lease.id, { name: g.fullName, note: 'Guarantor' });
        }
        for (const p of t.tenants) {
          const words = p.fullName.toLowerCase().split(/\s+/).filter(w => w.length > 1);
          const lt = (lease.leaseTenants ?? []).find(x => { const n = x.tenant.fullName.toLowerCase(); return words.filter(w => n.includes(w)).length >= Math.min(2, words.length); });
          if (!lt) continue;
          const patch: { email?: string; phone?: string } = {};
          if (p.email && !lt.tenant.email) patch.email = p.email;
          if (p.phone && !lt.tenant.phone) patch.phone = p.phone;
          if (Object.keys(patch).length) await updateTenant(lt.tenant.id, patch);
        }
        await updateLease(lease.id, { termsJson: summaryOf(t, suggested.file) });
        setLeases(await getLeases({ propertyId }));
      } catch (err: any) {
        alert(err?.response?.data?.error ?? 'Some of the lease terms could not be added.');
      } finally { setApplyingTerms(false); }
    }
    setEditForm(f => ({
      ...f,
      startDate: t.startDate || f.startDate,
      endDate: t.endDate ?? f.endDate,
      rentAmount: plan.currentRent != null ? String(plan.currentRent) : f.rentAmount,
      firstMonthRent: t.firstMonthRent != null ? String(t.firstMonthRent) : f.firstMonthRent,
      securityDeposit: t.securityDeposit != null ? String(t.securityDeposit) : f.securityDeposit,
      leaseType: t.leaseType || f.leaseType,
      rentDueDay: t.rentDueDay != null ? String(t.rentDueDay) : f.rentDueDay,
      lateFeeAmount: t.lateFeeAmount != null ? String(t.lateFeeAmount) : f.lateFeeAmount,
      lateFeePercent: t.lateFeePercent != null ? String(t.lateFeePercent) : f.lateFeePercent,
      lateFeeGraceDays: t.lateFeeGraceDays != null ? String(t.lateFeeGraceDays) : f.lateFeeGraceDays,
      businessName: t.businessName || f.businessName,
    }));
    setSuggested(null);
  }

  async function viewLeaseDoc(leaseId: string, docId: string) {
    try {
      await openFetched(async () => (await getLeaseDocumentViewUrl(leaseId, docId)).url);
    } catch { alert('Could not open document.'); }
  }

  async function removeLeaseDoc(leaseId: string, docId: string) {
    if (!confirm('Remove this document?')) return;
    await deleteLeaseDocument(leaseId, docId);
    setLeaseDocs(prev => ({ ...prev, [leaseId]: (prev[leaseId] ?? []).filter(d => d.id !== docId) }));
  }

  async function addSchedIncrease(leaseId: string) {
    if (!siForm.effectiveDate || (!siForm.newAmount && !siForm.percent)) return;
    await addScheduledIncrease(leaseId, {
      effectiveDate: siForm.effectiveDate,
      newAmount: siForm.newAmount ? parseFloat(siForm.newAmount) : null,
      percent: siForm.percent ? parseFloat(siForm.percent) : null,
      percentMax: siForm.percentMax ? parseFloat(siForm.percentMax) : null,
      note: siForm.note || null,
    });
    setLeases(await getLeases({ propertyId }));
    setSiForm({ effectiveDate: '', newAmount: '', percent: '', percentMax: '', note: '' });
  }

  async function applySchedIncrease(leaseId: string, si: ScheduledRentIncrease) {
    let override: { percent?: number; amount?: number } | undefined;
    // For a range, ask which percent within it is actually being applied.
    if (si.percentMax != null && si.percent != null) {
      const ans = prompt(`This is a range (${si.percent}%–${si.percentMax}%). What percent are you applying?`, String(si.percent));
      if (ans == null) return;
      const p = parseFloat(ans);
      if (Number.isNaN(p)) return;
      override = { percent: p };
    } else {
      if (!confirm('Apply this increase now? It becomes the current rent and is logged to rent history.')) return;
    }
    await applyScheduledIncrease(leaseId, si.id, override);
    const updated = await getLeases({ propertyId });
    setLeases(updated);
    // The Apply button lives inside the edit form, whose rentAmount field still
    // holds the pre-apply value. Without syncing it, a later "Save changes"
    // would submit the stale rent and silently undo the increase.
    const fresh = updated.find(l => l.id === leaseId);
    if (fresh && editLease === leaseId) {
      setEditForm(f => ({ ...f, rentAmount: String(rentBreakdown(fresh).baseRent), rentEffectiveDate: '' }));
    }
    if (rentChanges[leaseId]) getRentChanges(leaseId).then(rc => setRentChanges(prev => ({ ...prev, [leaseId]: rc })));
  }

  async function removeSchedIncrease(leaseId: string, sid: string) {
    await deleteScheduledIncrease(leaseId, sid);
    setLeases(await getLeases({ propertyId }));
  }

  async function addUtilCharge(leaseId: string) {
    if (!ucForm.amount) return;
    await addLeaseUtilityCharge(leaseId, {
      category: ucForm.category,
      amount: parseFloat(ucForm.amount),
      note: ucForm.note || null,
    });
    setLeases(await getLeases({ propertyId }));
    setUcForm({ category: 'WATER', amount: '', note: '' });
  }

  async function removeUtilCharge(leaseId: string, chargeId: string) {
    await deleteLeaseUtilityCharge(leaseId, chargeId);
    setLeases(await getLeases({ propertyId }));
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  // Resulting amount off a given base: explicit amount wins, else base + percent.
  function targetFrom(base: number, amount?: number | null, percent?: number | null): number | null {
    if (amount != null && !Number.isNaN(amount)) return amount;
    if (percent != null && !Number.isNaN(percent)) return round2(base * (1 + percent / 100));
    return null;
  }
  // Chain scheduled increases in date order so each compounds off the prior
  // one's result, starting from the lease's current rent. Returns, per
  // increase, the base it applies to and the resulting low/high amounts
  // (high differs from low only for a percent range).
  function chainProjections(currentRent: number, incs: ScheduledRentIncrease[]) {
    const sorted = [...incs].sort((a, b) => new Date(a.effectiveDate).getTime() - new Date(b.effectiveDate).getTime());
    let running = currentRent;
    return sorted.map(si => {
      const base = running;
      const low = targetFrom(base, si.newAmount != null ? Number(si.newAmount) : null, si.percent != null ? Number(si.percent) : null) ?? base;
      const high = si.percentMax != null ? round2(base * (1 + Number(si.percentMax) / 100)) : low;
      running = low; // subsequent increases compound off the low/primary result
      return { si, base, low, high };
    });
  }
  // Base rent a NEW increase (in the add form) would apply to: current rent
  // compounded through all existing increases dated on/before the new date.
  function baseForNew(currentRent: number, incs: ScheduledRentIncrease[], newDate: string): number {
    const chain = chainProjections(currentRent, incs);
    if (!newDate) return chain.length ? chain[chain.length - 1].low : currentRent;
    let base = currentRent;
    for (const row of chain) {
      if (new Date(row.si.effectiveDate).getTime() <= new Date(newDate).getTime()) base = row.low;
    }
    return base;
  }

  async function addManualRentChange() {
    if (!rcForm || !rcForm.newAmount || !rcForm.effectiveDate) return;
    await addRentChange(rcForm.leaseId, {
      effectiveDate: rcForm.effectiveDate,
      newAmount: parseFloat(rcForm.newAmount),
      note: rcForm.note || undefined,
    });
    const rc = await getRentChanges(rcForm.leaseId);
    setRentChanges(prev => ({ ...prev, [rcForm.leaseId]: rc }));
    setRcForm(null);
  }

  async function removeRentChange(leaseId: string, changeId: string) {
    await deleteRentChange(leaseId, changeId);
    setRentChanges(prev => ({ ...prev, [leaseId]: (prev[leaseId] ?? []).filter(c => c.id !== changeId) }));
  }

  const filtered = leases
    .filter(l => !filterStatus || l.status === filterStatus)
    .slice()
    .sort((a, b) => (a.unit?.unitLabel ?? '').localeCompare(b.unit?.unitLabel ?? ''));

  async function loadReimbItems(leaseId: string) {
    const items = await getReimbursableItems(leaseId);
    setReimbItems(prev => ({ ...prev, [leaseId]: items }));
    return items;
  }

  // Invoices first (oldest invoice first), then bills on no invoice, oldest
  // first, until the amount runs out.
  function autoAllocate(bills: ReimbursableBills | undefined, amount: number) {
    const out: Record<string, string> = {};
    if (!bills) return out;
    let left = Math.round(amount * 100) / 100;
    const invOrder = new Map([...bills.invoices].reverse().map((inv, i) => [inv.id, i]));
    const ordered = bills.items.filter(i => i.outstanding > 0).sort((a, b) =>
      (a.invoiceId ? invOrder.get(a.invoiceId)! : 1e6) - (b.invoiceId ? invOrder.get(b.invoiceId)! : 1e6) || a.periodDate.localeCompare(b.periodDate));
    for (const it of ordered) {
      if (left <= 0) break;
      const take = Math.min(left, it.outstanding);
      out[it.key] = take.toFixed(2);
      left = Math.round((left - take) * 100) / 100;
    }
    return out;
  }

  async function logReimbursement(leaseId: string) {
    const amount = parseFloat(payAmount);
    const allocations = Object.entries(reimbAlloc)
      .map(([key, v]) => ({ key, amount: parseFloat(v) || 0 }))
      .filter(a => a.amount > 0);
    // All of it toward one invoice: the invoice counts the whole payment (an overpayment banks as credit).
    const byKey = new Map((reimbItems[leaseId]?.items ?? []).map(i => [i.key, i]));
    const invs = new Set(allocations.map(a => byKey.get(a.key)?.invoiceId ?? null));
    const invoiceId = invs.size === 1 ? [...invs][0] : null;
    await createReimbursementPayment(leaseId, {
      amount, paidDate: payDate, method: payMethod,
      bankAccountId: payBankAccountId || null, notes: payNotes || null, allocations, invoiceId,
    });
    const [items, pays] = await Promise.all([loadReimbItems(leaseId), getReimbursementPayments(leaseId)]);
    void items;
    setReimbPays(prev => ({ ...prev, [leaseId]: pays }));
  }

  async function logPayment(leaseId: string) {
    if (!payAmount || !payDate) return;
    setSaving(true);
    setPayError(null);
    try {
      if (payFor === 'UTILITY') {
        await logReimbursement(leaseId);
        setShowPayForm(null);
        setPayAmount(''); setPayNotes(''); setPayBankAccountId(''); setReimbAlloc({}); setReimbTouched(false); setPayFor('RENT');
        return;
      }
      await createRentPayment({
        leaseId,
        periodDate: `${payForMonth}-01T00:00:00.000Z`,
        amount: parseFloat(payAmount),
        paidDate: payDate,
        method: payMethod,
        status: payStatus,
        expectedDate: payStatus === 'PENDING' ? (payExpectedDate || null) : null,
        bankAccountId: payBankAccountId || undefined,
        notes: payNotes || undefined,
        // Only kept on the payment when it differs from the tenant's setting.
        applyTo: payApplyTo !== (leases.find(l => l.id === leaseId)?.paymentsApplyTo ?? 'CURRENT') ? payApplyTo : null,
      });
      const updated = await getLeases({ propertyId });
      setLeases(updated);
      setShowPayForm(null);
      setPayAmount(''); setPayNotes(''); setPayBankAccountId('');
      setPayStatus('RECEIVED'); setPayExpectedDate('');
      // Refresh payment history for this lease if expanded
      if (payments[leaseId]) {
        getRentPayments({ leaseId }).then(p => setPayments(prev => ({ ...prev, [leaseId]: p })));
      }
    } catch (err: any) {
      setPayError(err?.response?.data?.error ?? 'Could not log that payment.');
    } finally { setSaving(false); }
  }

  const depositReceived = (lease: Lease) => (lease.deposits ?? []).reduce((s, d) => s + Number(d.amount), 0);

  function openDepositForm(lease: Lease) {
    if (showDepositForm === lease.id) { setShowDepositForm(null); return; }
    // Default to whatever is still outstanding on the deposit the lease calls for.
    const remaining = Math.max(0, Number(lease.securityDeposit ?? 0) - depositReceived(lease));
    setDepForm({ amount: remaining > 0 ? String(remaining) : '', paidDate: todayISO(), method: 'ZELLE', bankAccountId: '', notes: '' });
    setShowPayForm(null);
    setShowDepositForm(lease.id);
  }

  async function logDeposit(leaseId: string) {
    if (!depForm.amount || !depForm.paidDate) return;
    setSaving(true);
    try {
      await addLeaseDeposit(leaseId, {
        amount: parseFloat(depForm.amount),
        paidDate: depForm.paidDate,
        method: depForm.method,
        bankAccountId: depForm.bankAccountId || null,
        notes: depForm.notes || null,
      });
      setLeases(await getLeases({ propertyId }));
      setShowDepositForm(null);
    } finally { setSaving(false); }
  }

  async function removeDeposit(leaseId: string, depositId: string) {
    if (!window.confirm('Remove this deposit entry?')) return;
    setDeletingDeposit(depositId);
    try {
      await deleteLeaseDeposit(leaseId, depositId);
      setLeases(await getLeases({ propertyId }));
    } finally { setDeletingDeposit(null); }
  }

  async function toggleHistory(leaseId: string) {
    if (expandLease === leaseId) { setExpandLease(null); return; }
    setExpandLease(leaseId);
    if (!payments[leaseId]) {
      const p = await getRentPayments({ leaseId });
      setPayments(prev => ({ ...prev, [leaseId]: p }));
    }
    if (!reimbPays[leaseId]) {
      const [rp] = await Promise.all([getReimbursementPayments(leaseId), reimbItems[leaseId] ? null : loadReimbItems(leaseId)]);
      setReimbPays(prev => ({ ...prev, [leaseId]: rp }));
    }
    if (!rentChanges[leaseId]) {
      const rc = await getRentChanges(leaseId);
      setRentChanges(prev => ({ ...prev, [leaseId]: rc }));
    }
  }

  const totalRent    = filtered.filter(l => l.status === 'ACTIVE').reduce((s, l) => s + Number(l.rentAmount), 0);
  const totalArrears = filtered.filter(l => l.status === 'ACTIVE').reduce((s, l) => s + Number(l.arrearsBalance), 0);
  const totalDeposits = filtered.filter(l => l.status === 'ACTIVE').reduce((s, l) => s + Number(l.securityDeposit ?? 0), 0);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex flex-wrap gap-2 items-center">
          <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="input-dark text-sm">
            <option value="">All statuses</option>
            <option value="ACTIVE">Active</option>
            <option value="ENDED">Ended</option>
            <option value="PENDING">Pending</option>
            <option value="TERMINATED">Terminated</option>
          </select>
          <span className="text-xs text-gray-500">
            {money(totalRent)}/mo · {totalArrears > 0 ? <span className="text-red-400">{money(totalArrears)} arrears</span> : 'no arrears'}
            {totalDeposits > 0 && ` · ${money(totalDeposits)} in deposits`}
          </span>
        </div>
        <button onClick={() => setShowNewLease(true)} className="btn text-xs">+ New lease</button>
      </div>

      {showNewLease && (
        <NewLeaseModal
          propertyId={propertyId}
          isCommercial={isCommercial}
          onClose={() => setShowNewLease(false)}
          onCreated={async () => {
            // The modal can create units and tenants of its own, so refresh
            // those lists too — otherwise the edit form can't resolve the new
            // unit or tenant names and renders a blank select / "…" chips.
            const [freshLeases, freshUnits, freshTenants] = await Promise.all([
              getLeases({ propertyId }), getUnits({ propertyId }), getTenants(),
            ]);
            setLeases(freshLeases);
            setUnits(freshUnits);
            setAllTenants(freshTenants);
            setShowNewLease(false);
          }}
        />
      )}

      {filtered.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">No leases for this property</div>
      ) : (
        <div className="space-y-2">
          {filtered.map(lease => {
            const leaseTenants = lease.leaseTenants ?? [];
            const arrears = Number(lease.arrearsBalance);
            const isExpanded = expandLease === lease.id;
            return (
              <div key={lease.id} id={`lease-${lease.id}`} className="card overflow-hidden">
                <div className="px-4 py-3">
                  {/* Side by side on a desktop; on a phone the rent column drops below the names. */}
                  <div className="flex flex-col md:flex-row items-stretch md:items-start gap-1.5 md:gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-0.5">
                        <p className="text-sm font-semibold text-white">
                          {leaseTenants.length === 0 ? '—' : leaseTenants.map((lt, i) => (
                            <span key={lt.tenant.id}>
                              {i > 0 && ', '}
                              <Link to={onPhone ? `/tenants/${lt.tenant.id}` : `?tab=Tenants&tenant=${lt.tenant.id}`} replace={!onPhone} className="hover:text-amber-400 transition-colors" onClick={e => e.stopPropagation()}>
                                {lt.tenant.fullName}
                              </Link>
                            </span>
                          ))}
                        </p>
                        <span className={`pill text-xs whitespace-nowrap ${lease.status === 'ACTIVE' ? 'pill-green' : lease.status === 'PENDING' ? 'pill-amber' : 'pill-gray'}`}>
                          {lease.status}
                        </span>
                        {(() => {
                          const term = leaseTermStatus(lease);
                          if (!term || term.pill === 'green') return null;
                          return <span className={`pill text-xs whitespace-nowrap pill-${term.pill}`} title={term.detail}>{term.label}</span>;
                        })()}
                      </div>
                      {lease.businessName && (
                        <p className="text-xs text-gray-400">{lease.businessName}</p>
                      )}
                      <p className="text-xs text-gray-500">
                        Unit {lease.unit?.unitLabel} · {lease.leaseType === 'FIXED_TERM' ? `${fmtDate(lease.startDate)} – ${fmtDate(lease.endDate)}` : (lease.startDate ? `Month-to-month from ${fmtDate(lease.startDate)}` : 'Month-to-month')}
                        {lease.leaseType === 'MONTH_TO_MONTH' && lease.endDate && new Date(lease.endDate) < new Date() && (
                          <span className="text-gray-600"> · holdover since {fmtDate(lease.endDate)}</span>
                        )}
                      </p>
                    </div>
                    <div className="md:text-right flex-shrink-0">
                      <p className="text-sm font-semibold text-white">{money(Number(lease.rentAmount))}/mo</p>
                      {(() => {
                        const { utilities, baseRent } = rentBreakdown(lease);
                        if (utilities <= 0) return null;
                        const labels = (lease.utilityCharges ?? [])
                          .map(uc => CATEGORY_LABELS[uc.category as keyof typeof CATEGORY_LABELS] ?? uc.category)
                          .join(', ');
                        return (
                          <p className="text-xs text-gray-500" title={labels}>
                            {money(baseRent)} rent + {money(utilities)} {labels.toLowerCase()}
                          </p>
                        );
                      })()}
                      {arrears > 0 && <p className="text-xs text-red-400">{money(arrears)} arrears</p>}
                      {(() => {
                        // Current month's rent is due-but-not-arrears until the
                        // due day passes; after that the worker rolls it in.
                        if (lease.status !== 'ACTIVE') return null;
                        const now = new Date();
                        // Compare period dates by their calendar month, not by
                        // reading a midnight-UTC instant with local getters —
                        // west of UTC that lands "2026-08-01" in July, so this
                        // month's payment never matched and rent stayed overdue.
                        const thisMonth = localMonthKey(now);
                        const thisMonthPayments = (lease.rentPayments ?? [])
                          .filter(p => monthKey(p.periodDate) === thisMonth);
                        // Pending assistance is committed, not collected — it
                        // must not make a month look covered.
                        // What went to this month: a payment sent to arrears
                        // paid down the balance, not the month.
                        const paidThisPeriod = thisMonthPayments
                          .filter(p => p.status !== 'PENDING')
                          .reduce((s, p) => s + Number(p.amount) - Number(p.appliedToArrears ?? 0), 0);
                        const pendingThisPeriod = thisMonthPayments
                          .filter(p => p.status === 'PENDING')
                          .reduce((s, p) => s + Number(p.amount), 0);
                        // Late fees charged on this month are owed with it.
                        const charges = (lease.rentCharges ?? []).filter(c => monthKey(c.periodDate) === thisMonth);
                        const feeTotal = charges.reduce((s, c) => s + Number(c.amount), 0);
                        // A lease starting partway through this month owes only part of it.
                        const rentThisMonth = monthRentDue(lease, thisMonth);
                        const firstMonth = !!lease.startDate && lease.startDate.slice(0, 7) === thisMonth && rentThisMonth !== Number(lease.rentAmount);
                        if (lease.startDate && lease.startDate.slice(0, 7) > thisMonth) {
                          return <p className="text-xs text-gray-500">Starts {fmtDateSafe(lease.startDate, 'MMM d')}</p>;
                        }
                        const dueThisMonth = rentThisMonth + feeTotal;
                        const owed = Math.max(0, Math.round((dueThisMonth - paidThisPeriod) * 100) / 100);
                        const toArrears = thisMonthPayments
                          .filter(p => p.status !== 'PENDING')
                          .reduce((s, p) => s + Number(p.appliedToArrears ?? 0), 0);
                        const monthName = format(now, 'MMMM');
                        const feeNote = charges.map(c => (
                          <span key={c.id} className="text-gray-500"> · incl. {money(Number(c.amount))} {chargeLabel(c.kind, c.note).toLowerCase()}{' '}
                            <button className="text-gray-600 hover:text-amber-400 underline-offset-2 hover:underline"
                              title={c.kind === 'LATE_FEE' ? 'Remove this late fee' : 'Remove this charge (what was paid for it then counts toward rent)'}
                              onClick={async () => {
                                if (!confirm(`Waive the ${money(Number(c.amount))} ${chargeLabel(c.kind, c.note).toLowerCase()} for ${monthName}?`)) return;
                                await waiveRentCharge(lease.id, c.id);
                                setLeases(await getLeases({ propertyId }));
                              }}>waive</button>
                          </span>
                        ));

                        // Always say where the month stands. Hiding the line
                        // once rent was covered made a paid tenant and a broken
                        // calculation look identical — there was no way to tell
                        // "collected" from "not working".
                        if (owed <= 0) {
                          return (
                            <p className="text-xs text-emerald-400">
                              {monthName} paid
                              {toArrears > 0 && <span className="text-gray-500"> · {money(toArrears)} toward balance</span>}
                              {pendingThisPeriod > 0 && <span className="text-sky-400"> · {money(pendingThisPeriod)} pending</span>}
                            </p>
                          );
                        }

                        const dueDay = lease.rentDueDay ?? 1;
                        const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
                        // The start month is due on the start date.
                        const dueDate = firstMonth && lease.startDate
                          ? new Date(Number(lease.startDate.slice(0, 4)), Number(lease.startDate.slice(5, 7)) - 1, Number(lease.startDate.slice(8, 10)))
                          : new Date(now.getFullYear(), now.getMonth(), Math.min(dueDay, daysInMonth));
                        // Due on the due day, late only after the grace days (lib/rentDueState.ts).
                        const dueIso = `${dueDate.getFullYear()}-${String(dueDate.getMonth() + 1).padStart(2, '0')}-${String(dueDate.getDate()).padStart(2, '0')}`;
                        const lateAfter = addDaysIso(dueIso, lease.lateFeeGraceDays ?? 0);
                        const today = todayISO();
                        const overdue = today > lateAfter;
                        const inGrace = !overdue && today >= dueIso;
                        const partial = paidThisPeriod > 0;
                        return (
                          <p className={`text-xs ${overdue ? 'text-red-400' : inGrace ? 'text-amber-400' : 'text-gray-500'}`}>
                            {money(owed)} {overdue ? `overdue for ${monthName}` : inGrace ? (lateAfter === dueIso ? 'due today' : `due · late after ${fmtDateSafe(lateAfter, 'MMM d')}`) : `due ${fmtDateSafe(dueIso, 'MMM d')}`}
                            {firstMonth && <span className="text-gray-500"> · first month, from the {fmtDateSafe(lease.startDate, 'do')}</span>}
                            {feeNote}
                            {partial && <span className="text-gray-500"> · {money(paidThisPeriod)} paid</span>}
                            {toArrears > 0 && <span className="text-gray-500"> · {money(toArrears)} to arrears</span>}
                            {pendingThisPeriod > 0 && <span className="text-sky-400"> · {money(pendingThisPeriod)} pending</span>}
                          </p>
                        );
                      })()}
                      {(() => {
                        const required = Number(lease.securityDeposit ?? 0);
                        const received = depositReceived(lease);
                        if (required <= 0 && received <= 0) return null;
                        // The amount only; what was received is under Log deposit.
                        return (
                          <p className="text-xs text-gray-500">{money(required > 0 ? required : received)} dep.</p>
                        );
                      })()}
                      {lease.rentChanges && lease.rentChanges.length > 0 && (
                        <p className="text-xs text-gray-500">Last raised {fmtDate(lease.rentChanges[0].effectiveDate)}</p>
                      )}
                      {(() => {
                        // Increases are to the rent; the utilities on top are added back for the total.
                        const util = rentBreakdown(lease).utilities;
                        const chain = chainProjections(rentBreakdown(lease).baseRent, lease.scheduledIncreases ?? [])
                          .map(c => ({ ...c, low: round2(c.low + util), high: round2(c.high + util) }));
                        if (chain.length === 0) return null;
                        const { si, low, high } = chain[0];
                        const detail = `→ ${money(low)}${high !== low ? `–${money(high)}` : ''}`;
                        const more = chain.length - 1;
                        return (
                          <p className="text-xs text-amber-400" title={si.note || ''}>
                            ↑ Next {fmtDate(si.effectiveDate)} {detail}{more > 0 ? ` +${more} more` : ''}
                          </p>
                        );
                      })()}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2.5 [&>button]:py-1.5 md:[&>button]:py-0 [&>button]:text-sm md:[&>button]:text-xs">
                    {lease.status === 'ACTIVE' && (
                      <button onClick={() => { setPayApplyTo(lease.paymentsApplyTo ?? 'CURRENT'); setPayMonthTouched(false); setPayForMonth(payDate.slice(0, 7)); setPayFor('RENT'); setReimbAlloc({}); setReimbTouched(false); setPayError(null); setShowPayForm(showPayForm === lease.id ? null : lease.id); }}
                        className="text-xs text-amber-400 hover:text-amber-300">
                        Log payment
                      </button>
                    )}
                    {lease.status !== 'ENDED' && lease.status !== 'TERMINATED' && (
                      <button onClick={() => openDepositForm(lease)}
                        className="text-xs text-amber-400 hover:text-amber-300" title="Record security deposit money received">
                        Log deposit
                      </button>
                    )}
                    <button onClick={() => toggleHistory(lease.id)}
                      className="text-xs text-gray-500 hover:text-gray-300">
                      {isExpanded ? 'Hide history' : 'View history'}
                    </button>
                    <button onClick={() => editLease === lease.id ? setEditLease(null) : openEditLease(lease)}
                      className="text-xs text-gray-500 hover:text-gray-300">
                      {editLease === lease.id ? 'Cancel edit' : 'Edit'}
                    </button>
                  </div>
                </div>

                {editLease === lease.id && (
                  <div className="px-4 py-4 space-y-4" style={{ background: 'rgba(255,255,255,0.03)', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                    {/* Laid out the way a lease reads: the agreement, who is on it, the
                        term, the rent, the balance and late fees, then notes. Sections
                        marked "saved as you go" save on their own; the rest waits for
                        Save changes at the bottom. */}
                    <EditSection title="Lease agreement" hint="Attach the signed lease and Sollux reads it: terms, tenants, rent steps, utilities and a summary.">
                      <div className="flex items-center gap-2 flex-wrap mb-2">
                        <select value={docCategory} onChange={e => setDocCategory(e.target.value)} className="input-dark text-xs">
                          {LEASE_DOC_CATEGORIES.map(c => <option key={c} value={c}>{DOCUMENT_CATEGORY_LABELS[c]}</option>)}
                        </select>
                        <label className="text-xs text-amber-400 hover:text-amber-300 cursor-pointer">
                          {uploadingDoc ? 'Uploading…' : extracting ? 'Reading lease…' : '+ Import files'}
                          <input type="file" multiple accept="application/pdf,image/*" className="hidden" disabled={uploadingDoc || extracting}
                            onChange={e => { const fs = Array.from(e.target.files ?? []); e.target.value = ''; if (fs.length) void handleLeaseDocUploads(lease.id, fs); }} />
                        </label>
                        <DriveButton multiple disabled={uploadingDoc || extracting} onFiles={fs => void handleLeaseDocUploads(lease.id, fs)} />
                        {docCategory === 'LEASE' && <span className="text-xs text-gray-600">read automatically when attached</span>}
                      </div>

                      {/* AI-read lease terms — review before applying */}
                      {suggested?.leaseId === lease.id && (
                        <div className="rounded-lg p-3 mb-2" style={{ background: 'rgba(245,166,35,0.06)', border: '1px solid rgba(245,166,35,0.25)' }}>
                          <p className="text-xs font-medium text-amber-400 mb-1.5">Found these terms in the lease agreement</p>
                          <div className="grid grid-cols-2 gap-x-6 gap-y-0.5 mb-2">
                            {[
                              ['Start', suggested.terms.startDate ? fmtDate(suggested.terms.startDate) : null],
                              ['End', suggested.terms.endDate ? fmtDate(suggested.terms.endDate) : null],
                              ['Rent', suggested.terms.rentAmount != null ? money(suggested.terms.rentAmount) : null],
                              ['Deposit', suggested.terms.securityDeposit != null ? money(suggested.terms.securityDeposit) : null],
                              ['Type', suggested.terms.leaseType === 'FIXED_TERM' ? 'Fixed term' : suggested.terms.leaseType === 'MONTH_TO_MONTH' ? 'Month-to-month' : null],
                              ['Rent due day', suggested.terms.rentDueDay != null ? String(suggested.terms.rentDueDay) : null],
                              ['Late fee', suggested.terms.lateFeePercent != null ? `${suggested.terms.lateFeePercent}%` : suggested.terms.lateFeeAmount != null ? money(suggested.terms.lateFeeAmount) : null],
                              ['Grace days', suggested.terms.lateFeeGraceDays != null ? String(suggested.terms.lateFeeGraceDays) : null],
                              ['Business', suggested.terms.businessName],
                              ['Rent today', (() => { const c = rentPlan(suggested.terms).currentRent; return c != null && c !== suggested.terms.rentAmount ? money(c) : null; })()],
                            ].filter(([, v]) => v).map(([label, v]) => (
                              <div key={String(label)} className="flex justify-between text-xs">
                                <span className="text-gray-500">{label}</span>
                                <span className="text-gray-200">{v}</span>
                              </div>
                            ))}
                          </div>
                          {(() => {
                            const t = suggested.terms;
                            const steps = rentPlan(t).futureSteps;
                            const extra: [string, string][] = [
                              ['Tenants', t.tenants.map(p => [p.fullName, p.phone, p.email].filter(Boolean).join(' · ')).join('; ')],
                              ['Rent steps to come', steps.map(st => `${fmtDate(st.effectiveDate)} ${st.newAmount != null ? money(st.newAmount) : `+${st.percent}%`}`).join(' · ')],
                              ['Utilities billed with rent', t.utilityCharges.map(u => `${u.category.toLowerCase()} ${money(u.amount)}`).join(' · ')],
                              ['Guarantor', t.details.guarantors.map(g => g.fullName).join(', ')],
                            ];
                            return extra.filter(([, v]) => v).map(([label, v]) => (
                              <div key={label} className="grid grid-cols-[150px_1fr] gap-3 text-xs mb-0.5">
                                <span className="text-gray-500">{label}</span><span className="text-gray-200">{v}</span>
                              </div>
                            ));
                          })()}
                          {suggested.terms.notes && <p className="text-xs text-gray-500 my-2">{suggested.terms.notes}</p>}
                          <LeaseSummary details={summaryOf(suggested.terms, suggested.file)} />
                          <div className="flex gap-2 mt-2">
                            <button onClick={applySuggestedTerms} disabled={applyingTerms} className="btn btn-primary text-xs disabled:opacity-50">{applyingTerms ? 'Adding…' : 'Fill these in'}</button>
                            <button onClick={() => setSuggested(null)} className="text-xs text-gray-500 hover:text-gray-300">Ignore</button>
                            <span className="text-xs text-gray-600 self-center">Rent steps, utilities, payer names, contacts and the summary are added now; terms and rent wait for Save changes</span>
                          </div>
                        </div>
                      )}
                      <div className="space-y-1">
                        {(leaseDocs[lease.id] ?? []).length === 0 ? (
                          lease.documentUrl ? (
                            // An agreement uploaded before attachments were
                            // categorised: still linked, so still removable here.
                            <div className="flex items-center gap-2 text-xs group">
                              <span className="px-1.5 py-0.5 rounded" style={{ background: 'rgba(255,255,255,0.08)' }}>Lease agreement</span>
                              <span className="text-gray-400">attached earlier</span>
                              <button onClick={async () => { await deleteLeaseAgreement(lease.id); setLeases(await getLeases({ propertyId })); }}
                                className="text-gray-600 hover:text-red-400 ml-auto">✕</button>
                            </div>
                          ) : (
                            <span className="text-xs text-gray-600">No documents attached</span>
                          )
                        ) : (
                          (leaseDocs[lease.id] ?? []).map(d => (
                            <div key={d.id} className="flex items-center gap-2 text-xs group">
                              <span className="px-1.5 py-0.5 rounded" style={{ background: 'rgba(255,255,255,0.08)' }}>{DOCUMENT_CATEGORY_LABELS[d.category]}</span>
                              <button onClick={() => viewLeaseDoc(lease.id, d.id)} className="text-gray-300 hover:text-amber-400 truncate max-w-[200px]">{d.title}</button>
                              <span className="text-gray-600">{fmtDate(d.createdAt)}</span>
                              <button onClick={() => removeLeaseDoc(lease.id, d.id)} className="opacity-0 group-hover:opacity-100 text-gray-600 hover:text-red-400 ml-auto">✕</button>
                            </div>
                          ))
                        )}
                      </div>
                      {/* What the agreement says beyond the fields above */}
                      <LeaseSummary details={lease.termsJson} />
                    </EditSection>

                    <EditSection title="Tenants">
                      <Field label="On this lease" hint="✕ takes them off this lease · Delete removes the tenant everywhere · ★ primary">
                        <div className="flex flex-wrap gap-1.5 mb-1">
                        {editTenantIds.length === 0 && <span className="text-xs text-gray-600">No tenants</span>}
                        {editTenantIds.map((tid, i) => {
                          // Prefer the tenant record the lease already carries —
                          // allTenants is fetched on mount and may not include
                          // someone created since, which rendered a bare "…".
                          const t = (lease.leaseTenants ?? []).find(lt => lt.tenantId === tid)?.tenant
                            ?? allTenants.find(x => x.id === tid);
                          return (
                            <span key={tid} className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded" style={{ background: 'rgba(255,255,255,0.08)' }}>
                              {i === 0 && <span className="text-amber-400" title="Primary">★</span>}
                              {t?.fullName ?? '…'}
                              <button onClick={() => setEditTenantIds(prev => prev.filter(x => x !== tid))}
                                title="Remove from this lease (saved with Save changes)"
                                className="text-gray-500 hover:text-red-400">✕</button>
                              <button onClick={() => deleteTenantRecord(tid)} disabled={deletingTenant === tid}
                                title="Delete this tenant permanently"
                                className="text-gray-600 hover:text-red-500 disabled:opacity-40">
                                {deletingTenant === tid ? '…' : 'Delete'}
                              </button>
                            </span>
                          );
                        })}
                      </div>
                      <div className="flex gap-2 flex-wrap items-center">
                        <select value="" onChange={e => { if (e.target.value) setEditTenantIds(prev => prev.includes(e.target.value) ? prev : [...prev, e.target.value]); }} className="input-dark text-xs">
                          <option value="">+ Add existing tenant…</option>
                          {allTenants.filter(t => !editTenantIds.includes(t.id)).map(t => <option key={t.id} value={t.id}>{t.fullName}</option>)}
                        </select>
                        <input value={newTenantName} onChange={e => setNewTenantName(e.target.value)} placeholder="…or new tenant name" className="input-dark text-xs" />
                        <button onClick={addCoTenant} disabled={!newTenantName.trim()} className="btn text-xs disabled:opacity-40">Add</button>
                      </div>
                      </Field>
                      {isCommercial && (
                        <Field label="Business name">
                          <input placeholder="e.g. Acme Coffee LLC" value={editForm.businessName}
                            onChange={e => setEditForm(f => ({ ...f, businessName: e.target.value }))}
                            className="input-dark text-xs w-full" />
                        </Field>
                      )}
                      <Field label="Also pays rent (expected payer names)" saved>
                        <div className="flex flex-wrap gap-1.5 mb-2">
                        {(lease.paymentAliases ?? []).length === 0 && (
                          <span className="text-xs text-gray-600">None — only the tenants' own names are recognised</span>
                        )}
                        {(lease.paymentAliases ?? []).map(a => (
                          <span key={a.id} className="inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded" style={{ background: 'rgba(255,255,255,0.08)' }}>
                            {a.name}
                            {a.note && <span className="text-gray-500">({a.note})</span>}
                            <button onClick={() => removeAlias(lease.id, a.id)} className="text-gray-500 hover:text-red-400">✕</button>
                          </span>
                        ))}
                      </div>
                      <div className="flex gap-2 flex-wrap items-center">
                        <input value={aliasForm.name} onChange={e => setAliasForm(f => ({ ...f, name: e.target.value }))}
                          placeholder="Name on the transfer, e.g. Jose Contreras" className="input-dark text-xs w-56" />
                        <input value={aliasForm.note} onChange={e => setAliasForm(f => ({ ...f, note: e.target.value }))}
                          placeholder="Who they are (optional)" className="input-dark text-xs w-44" />
                        <button onClick={() => addAlias(lease.id)} disabled={!aliasForm.name.trim()} className="btn text-xs disabled:opacity-40">Add name</button>
                      </div>
                      <p className="text-xs text-gray-600 mt-1">
                        Rent often arrives from a spouse, a relative or an employer. A bank transfer naming
                        someone listed here is matched to this lease and logged without asking; anything else
                        waits for you in <Link to="/finances?tab=income&view=incoming" className="text-amber-400 hover:text-amber-300">Finances → Income</Link>.
                      </p>
                      </Field>
                    </EditSection>

                    <EditSection title="Term">
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        <Field label="Unit">
                          <select value={editForm.unitId} onChange={e => setEditForm(f => ({ ...f, unitId: e.target.value }))} className="input-dark text-xs w-full">
                        {/* The lease carries its own unit, so offer it even when
                            the units list hasn't caught up — a select with no
                            matching option renders blank. */}
                        {!units.some(u => u.id === lease.unitId) && lease.unit && (
                          <option value={lease.unitId}>{lease.unit.unitLabel}</option>
                        )}
                        {units.map(u => <option key={u.id} value={u.id}>{u.unitLabel}</option>)}
                      </select>
                        </Field>
                        <Field label="Status">
                          <select value={editForm.status} onChange={e => setEditForm(f => ({ ...f, status: e.target.value }))} className="input-dark text-xs w-full">
                            {['ACTIVE', 'ENDED', 'PENDING', 'TERMINATED'].map(s => <option key={s} value={s}>{s.charAt(0) + s.slice(1).toLowerCase()}</option>)}
                          </select>
                        </Field>
                        <Field label="Type">
                          <select value={editForm.leaseType} onChange={e => setEditForm(f => ({ ...f, leaseType: e.target.value }))} className="input-dark text-xs w-full">
                            <option value="MONTH_TO_MONTH">Month-to-month</option>
                            <option value="FIXED_TERM">Fixed term</option>
                          </select>
                        </Field>
                        <Field label="Start">
                          <input type="date" value={editForm.startDate} onChange={e => setEditForm(f => ({ ...f, startDate: e.target.value }))} className="input-dark text-xs w-full" />
                        </Field>
                        <Field label="End" hint={editForm.leaseType === 'MONTH_TO_MONTH' ? 'Blank for month-to-month' : undefined}>
                          <input type="date" value={editForm.endDate} onChange={e => setEditForm(f => ({ ...f, endDate: e.target.value }))} className="input-dark text-xs w-full" />
                        </Field>
                      </div>
                    </EditSection>

                    <EditSection title="Rent">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <Field label="Rent / month" hint="Before utilities billed on top">
                          <input type="number" placeholder="0" value={editForm.rentAmount} onChange={e => setEditForm(f => ({ ...f, rentAmount: e.target.value }))} className="input-dark text-xs w-full" />
                        </Field>
                        <Field label="Due on day" hint="Of each month">
                          <input type="number" min={1} max={31} placeholder="1" value={editForm.rentDueDay}
                            onChange={e => setEditForm(f => ({ ...f, rentDueDay: e.target.value }))}
                            className="input-dark text-xs w-full" />
                        </Field>
                        <Field label="Security deposit">
                          <input type="number" placeholder="0" value={editForm.securityDeposit} onChange={e => setEditForm(f => ({ ...f, securityDeposit: e.target.value }))} className="input-dark text-xs w-full" />
                        </Field>
                      </div>
                      {parseFloat(editForm.rentAmount || '0') !== rentBreakdown(lease).baseRent && (
                      <div className="flex items-center gap-2 flex-wrap">
                        <label className="text-xs text-gray-400">This rent change took effect on</label>
                        <input type="date" value={editForm.rentEffectiveDate} onChange={e => setEditForm(f => ({ ...f, rentEffectiveDate: e.target.value }))} className="input-dark text-xs" />
                        <span className="text-xs text-gray-500">→ logged to rent history (defaults to today)</span>
                      </div>
                    )}
                      {(() => {
                        // A lease that starts partway through a month owes only part of a month: the move-in month, or
                        // the month after it when the move-in month was charged in full.
                        if (!editForm.startDate) return null;
                        const midMonth = editForm.startDate.slice(8, 10) !== '01';
                        if (!midMonth && editForm.firstMonthRent === '' && !editForm.proratedNextMonth) return null;
                        const total = (parseFloat(editForm.rentAmount || '0') || rentBreakdown(lease).baseRent) + rentBreakdown(lease).utilities;
                        const auto = autoProrated(total, editForm.startDate);
                        const moveIn = fmtDateSafe(editForm.startDate, 'MMM');
                        const after = fmtDateSafe(addMonthsIso(editForm.startDate, 1), 'MMM');
                        return (
                          <Field label="Part month at move-in"
                            hint={`The lease starts ${fmtDateSafe(editForm.startDate, 'MMM d')}. Blank = by days (${auto != null ? money(auto) : 'none on the 1st'}); type the amount if it was different. Months already in back rent are worked out again.`}>
                            <div className="flex flex-wrap items-center gap-2">
                              <select value={editForm.proratedNextMonth ? 'next' : 'start'} onChange={e => setEditForm(f => ({ ...f, proratedNextMonth: e.target.value === 'next' }))} className="input-dark text-xs">
                                <option value="start">In {moveIn}, the move-in month</option>
                                <option value="next">In {after} — {moveIn} charged in full</option>
                              </select>
                              <input type="number" placeholder={auto != null ? String(auto) : 'amount'} value={editForm.firstMonthRent}
                                onChange={e => setEditForm(f => ({ ...f, firstMonthRent: e.target.value }))} className="input-dark text-xs w-32" />
                            </div>
                          </Field>
                        );
                      })()}
                      <Field label="Utilities billed on top of rent" hint="Leave empty if utilities are included in the rent" saved>
                        <div className="space-y-1 mb-2">
                        {(lease.utilityCharges ?? []).length === 0 && <span className="text-xs text-gray-600">None — full amount is rent</span>}
                        {(lease.utilityCharges ?? []).map(uc => (
                          <div key={uc.id} className="flex items-center gap-2 text-xs group">
                            <span className="px-1.5 py-0.5 rounded" style={{ background: 'rgba(255,255,255,0.08)' }}>
                              {CATEGORY_LABELS[uc.category as keyof typeof CATEGORY_LABELS] ?? uc.category}
                            </span>
                            <span className="font-medium text-white">{money(Number(uc.amount))}/mo</span>
                            {uc.note && <span className="text-gray-600">· {uc.note}</span>}
                            <button onClick={() => removeUtilCharge(lease.id, uc.id)} className="opacity-0 group-hover:opacity-100 text-gray-600 hover:text-red-400 ml-auto">✕</button>
                          </div>
                        ))}
                      </div>
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
                        <select value={ucForm.category} onChange={e => setUcForm(f => ({ ...f, category: e.target.value }))} className="input-dark text-xs">
                          {UTILITY_CHARGE_CATEGORIES.map(c => (
                            <option key={c} value={c}>{CATEGORY_LABELS[c as keyof typeof CATEGORY_LABELS] ?? c}</option>
                          ))}
                        </select>
                        <input type="number" placeholder="Amount $/mo" value={ucForm.amount} onChange={e => setUcForm(f => ({ ...f, amount: e.target.value }))} className="input-dark text-xs" />
                        <input placeholder="Note" value={ucForm.note} onChange={e => setUcForm(f => ({ ...f, note: e.target.value }))} className="input-dark text-xs" />
                        <button onClick={() => addUtilCharge(lease.id)} disabled={!ucForm.amount} className="btn text-xs disabled:opacity-40">Add utility</button>
                      </div>
                      {(() => {
                        const { utilities, baseRent } = rentBreakdown(lease);
                        const rentNow = parseFloat(editForm.rentAmount || '') || baseRent;
                        const pendingAmt = ucForm.amount ? parseFloat(ucForm.amount) : 0;
                        const projUtil = utilities + (Number.isNaN(pendingAmt) ? 0 : pendingAmt);
                        return (
                          <p className="text-xs text-gray-400 mt-1.5">
                            Rent <span className="font-medium text-white">{money(rentNow)}</span>
                            {projUtil > 0 && <> + utilities <span className="font-medium text-white">{money(projUtil)}</span></>}
                            {' = total '}<span className="font-medium text-amber-400">{money(round2(rentNow + projUtil))}</span>
                            {projUtil !== utilities && <span className="text-gray-600"> (incl. the amount you're adding)</span>}
                          </p>
                        );
                      })()}
                      </Field>
                      <Field label="Planned rent increases" hint="Each builds on the one before" saved>
                        <div className="space-y-1 mb-2">
                        {(lease.scheduledIncreases ?? []).length === 0 && <span className="text-xs text-gray-600">None scheduled</span>}
                        {chainProjections(rentBreakdown(lease).baseRent, lease.scheduledIncreases ?? []).map(({ si, base, low, high }) => (
                          <div key={si.id} className="flex items-center gap-2 text-xs group flex-wrap">
                            <span className="text-gray-500 w-24">{fmtDate(si.effectiveDate)}</span>
                            <span className="text-gray-300">
                              {si.percent != null && (
                                <span className="text-amber-400">+{si.percent}{si.percentMax != null ? `–${si.percentMax}` : ''}%</span>
                              )}
                              {' → '}
                              <span className="font-medium text-white">{money(low)}{high !== low ? `–${money(high)}` : ''}</span>
                              <span className="text-gray-600"> (from {money(base)})</span>
                            </span>
                            {si.note && <span className="text-gray-600">· {si.note}</span>}
                            <button onClick={() => applySchedIncrease(lease.id, si)} className="text-emerald-400 hover:text-emerald-300 ml-auto">Apply now</button>
                            <button onClick={() => removeSchedIncrease(lease.id, si.id)} className="opacity-0 group-hover:opacity-100 text-gray-600 hover:text-red-400">✕</button>
                          </div>
                        ))}
                      </div>
                      {/* Add a scheduled increase with live, chained calculator */}
                      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-2">
                        <input type="date" value={siForm.effectiveDate} onChange={e => setSiForm(f => ({ ...f, effectiveDate: e.target.value }))} className="input-dark text-xs" title="Effective date" />
                        <input type="number" placeholder="New amount $" value={siForm.newAmount} onChange={e => setSiForm(f => ({ ...f, newAmount: e.target.value, percent: e.target.value ? '' : f.percent, percentMax: e.target.value ? '' : f.percentMax }))} className="input-dark text-xs" />
                        <input type="number" placeholder="% (or range min)" value={siForm.percent} onChange={e => setSiForm(f => ({ ...f, percent: e.target.value, newAmount: e.target.value ? '' : f.newAmount }))} className="input-dark text-xs" />
                        <input type="number" placeholder="% max (range)" value={siForm.percentMax} onChange={e => setSiForm(f => ({ ...f, percentMax: e.target.value, newAmount: e.target.value ? '' : f.newAmount }))} className="input-dark text-xs" title="Optional — set for a range like 6%–10%" />
                        <input placeholder="Note" value={siForm.note} onChange={e => setSiForm(f => ({ ...f, note: e.target.value }))} className="input-dark text-xs" />
                      </div>
                      <div className="flex items-center gap-3 mt-1.5">
                        {(() => {
                          const base = baseForNew(rentBreakdown(lease).baseRent, lease.scheduledIncreases ?? [], siForm.effectiveDate);
                          const low = targetFrom(base, siForm.newAmount ? parseFloat(siForm.newAmount) : null, siForm.percent ? parseFloat(siForm.percent) : null);
                          const high = siForm.percentMax ? round2(base * (1 + parseFloat(siForm.percentMax) / 100)) : low;
                          return low != null ? (
                            <span className="text-xs text-gray-400">
                              New rent: <span className="font-medium text-white">{money(low)}{high != null && high !== low ? `–${money(high)}` : ''}</span>
                              <span className="text-gray-600"> (from {money(base)}{siForm.percent ? ` + ${siForm.percent}${siForm.percentMax ? `–${siForm.percentMax}` : ''}%` : ''})</span>
                            </span>
                          ) : <span className="text-xs text-gray-600">Enter an amount, a %, or a % range</span>;
                        })()}
                        <button onClick={() => addSchedIncrease(lease.id)} disabled={!siForm.effectiveDate || (!siForm.newAmount && !siForm.percent)} className="btn text-xs disabled:opacity-40 ml-auto">Add increase</button>
                      </div>
                      </Field>
                    </EditSection>

                    <EditSection title="Balance & late fees">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <Field label="Arrears balance" hint="Owed from months before this one">
                          <input type="number" placeholder="0" value={editForm.arrearsBalance} onChange={e => setEditForm(f => ({ ...f, arrearsBalance: e.target.value }))} className="input-dark text-xs w-full" />
                        </Field>
                        <Field label="Payments go to" hint="Each payment can still be sent the other way when you log it">
                          <select value={editForm.paymentsApplyTo} onChange={e => setEditForm(f => ({ ...f, paymentsApplyTo: e.target.value }))}
                            className="input-dark text-xs w-full">
                            <option value="CURRENT">This month's rent first, then arrears</option>
                            <option value="ARREARS">Arrears first, then this month</option>
                          </select>
                        </Field>
                      </div>
                      <Field label="Late fee" hint="A flat amount or a percent of rent, after the grace days. Leave blank if none.">
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                        <input type="number" placeholder="Flat amount $" value={editForm.lateFeeAmount}
                          onChange={e => setEditForm(f => ({ ...f, lateFeeAmount: e.target.value, lateFeePercent: e.target.value ? '' : f.lateFeePercent }))}
                          className="input-dark text-xs" />
                        <input type="number" placeholder="% of rent" value={editForm.lateFeePercent}
                          onChange={e => setEditForm(f => ({ ...f, lateFeePercent: e.target.value, lateFeeAmount: e.target.value ? '' : f.lateFeeAmount }))}
                          className="input-dark text-xs" />
                        <input type="number" placeholder="Grace days" value={editForm.lateFeeGraceDays}
                          onChange={e => setEditForm(f => ({ ...f, lateFeeGraceDays: e.target.value }))}
                          className="input-dark text-xs" title="Days after the due date before the fee applies" />
                      </div>
                        {(() => {
                        const rentNow = (parseFloat(editForm.rentAmount || '0') || rentBreakdown(lease).baseRent) + rentBreakdown(lease).utilities;
                        const fee = editForm.lateFeePercent
                          ? round2(rentNow * parseFloat(editForm.lateFeePercent) / 100)
                          : editForm.lateFeeAmount ? parseFloat(editForm.lateFeeAmount) : null;
                        if (fee == null || Number.isNaN(fee)) return null;
                        return (
                          <p className="text-xs text-gray-400 mt-1.5">
                            Late fee: <span className="font-medium text-white">{money(fee)}</span>
                            {editForm.lateFeePercent && <span className="text-gray-600"> ({editForm.lateFeePercent}% of {money(rentNow)})</span>}
                            {editForm.lateFeeGraceDays && <span className="text-gray-600"> · after {editForm.lateFeeGraceDays} day grace</span>}
                          </p>
                        );
                      })()}
                      {(editForm.lateFeeAmount || editForm.lateFeePercent) && (
                        <label className="flex items-start gap-2 text-xs text-gray-300 mt-2 cursor-pointer">
                          <input type="checkbox" className="mt-0.5" checked={editForm.autoLateFee}
                            onChange={e => setEditForm(f => ({ ...f, autoLateFee: e.target.checked }))} />
                          <span>
                            Charge it automatically
                            <span className="block text-gray-500">
                              When the month isn't paid in full by the due day{editForm.lateFeeGraceDays ? ` plus ${editForm.lateFeeGraceDays} grace days` : ''}, the fee is added to that month's overdue amount, and rolls into arrears with it if still unpaid at month end.
                            </span>
                          </span>
                        </label>
                      )}
                      </Field>
                    </EditSection>

                    <EditSection title="Notes">
                      <textarea rows={2} placeholder="Anything else about this lease" value={editForm.notes} onChange={e => setEditForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-xs w-full" />
                    </EditSection>

                    <div className="flex items-center justify-between pt-3 sticky bottom-0" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                      <button onClick={() => deleteLeaseRecord(lease)} disabled={deletingLease === lease.id}
                        className="text-xs text-red-400 hover:text-red-300 disabled:opacity-40">
                        {deletingLease === lease.id ? 'Deleting…' : 'Delete lease'}
                      </button>
                      <div className="flex items-center gap-3">
                        <span className="text-xs text-gray-600 hidden sm:inline">Term, rent, balance, late fee, tenants and notes save here</span>
                        <button onClick={() => saveEditLease(lease.id)} disabled={savingEdit} className="btn btn-primary text-xs">{savingEdit ? '…' : 'Save changes'}</button>
                      </div>
                    </div>
                  </div>
                )}

                {showPayForm === lease.id && (
                  <div className="px-4 py-3 flex gap-2 flex-wrap" style={{ background: 'rgba(255,255,255,0.03)', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                    <select value={payFor} title="What the payment is for" className="input-dark text-xs"
                      onChange={async e => {
                        const v = e.target.value as 'RENT' | 'UTILITY';
                        setPayFor(v);
                        if (v === 'UTILITY') {
                          const bills = reimbItems[lease.id] ?? await loadReimbItems(lease.id);
                          if (!reimbTouched && parseFloat(payAmount) > 0) setReimbAlloc(autoAllocate(bills, parseFloat(payAmount)));
                        }
                      }}>
                      <option value="RENT">Rent</option>
                      <option value="UTILITY">Utility reimbursement</option>
                    </select>
                    <input type="number" placeholder="Amount" value={payAmount} onChange={e => {
                      setPayAmount(e.target.value);
                      if (payFor === 'UTILITY' && !reimbTouched) setReimbAlloc(autoAllocate(reimbItems[lease.id], parseFloat(e.target.value) || 0));
                    }} className="input-dark text-xs w-28" />
                    {payFor === 'RENT' && (
                      <label className="flex items-center gap-1 text-[11px] text-gray-500">For
                        <input type="month"  title="Month this payment applies to" value={payForMonth} onChange={e => { setPayForMonth(e.target.value); setPayMonthTouched(true); }} className="input-dark text-xs w-36" />
                      </label>
                    )}
                    <input type="date"   title="Date the money arrived" value={payDate}   onChange={e => { setPayDate(e.target.value); if (!payMonthTouched && /^\d{4}-\d{2}/.test(e.target.value)) setPayForMonth(e.target.value.slice(0, 7)); }}   className="input-dark text-xs w-36" />
                    <select value={payMethod} onChange={e => {
                      setPayMethod(e.target.value);
                      // Drop a stale account if the new method isn't one that
                      // lands in a bank — the field is hidden, so it would be
                      // submitted invisibly.
                      if (!BANK_LINKED_METHODS.includes(e.target.value as RentPaymentMethod)) setPayBankAccountId('');
                      // Assistance is usually recorded on approval, before the
                      // money moves — default it to pending, but leave it editable.
                      if (['RENTAL_ASSISTANCE', 'SECTION_8'].includes(e.target.value)) setPayStatus('PENDING');
                    }} className="input-dark text-xs">
                      {RENT_PAYMENT_METHODS.map(m => <option key={m} value={m}>{RENT_PAYMENT_METHOD_LABELS[m]}</option>)}
                    </select>
                    {/* Which account received it — only meaningful once the
                        money landed somewhere of the owner's, so this stays out
                        of the way for cash and P2P apps. */}
                    {BANK_LINKED_METHODS.includes(payMethod as RentPaymentMethod) && (
                      bankAccounts.length === 0 ? (
                        <span className="text-xs text-gray-500 self-center">
                          No bank accounts yet — <Link to="/settings" className="text-amber-400 hover:text-amber-300">link one</Link>
                        </span>
                      ) : (
                        <select value={payBankAccountId} onChange={e => setPayBankAccountId(e.target.value)} className="input-dark text-xs">
                          <option value="">{payMethod === 'BANK_DEPOSIT' ? '— Which account? —' : '— Into which account? (optional) —'}</option>
                          {bankAccounts.map(b => (
                            <option key={b.id} value={b.id}>{bankLabel(b)}</option>
                          ))}
                        </select>
                      )
                    )}
                    {/* Assistance is often approved well before it disburses,
                        so it can be logged as pending and marked received later. */}
                    <select value={payStatus} onChange={e => setPayStatus(e.target.value)} className="input-dark text-xs">
                      <option value="RECEIVED">Received</option>
                      <option value="PENDING">Pending</option>
                    </select>
                    {payStatus === 'PENDING' && (
                      <input type="date" value={payExpectedDate} title="Expected to disburse"
                        onChange={e => setPayExpectedDate(e.target.value)} className="input-dark text-xs w-36" />
                    )}
                    {/* Where the money goes first: some tenants pay down the old balance, others this month. */}
                    {payFor === 'RENT' && (Number(lease.arrearsBalance ?? 0) > 0 || payApplyTo !== 'CURRENT') && (
                      <select value={payApplyTo} onChange={e => setPayApplyTo(e.target.value as PaymentApplyTo)} className="input-dark text-xs"
                        title="Where this payment goes first — or, for a past payment you are only recording, leave back rent as it is">
                        <option value="CURRENT">To this month first</option>
                        <option value="ARREARS">To arrears first</option>
                        <option value="HISTORY">Record only — back rent stays</option>
                      </select>
                    )}
                    <input placeholder="Notes (optional)" value={payNotes} onChange={e => setPayNotes(e.target.value)} className="input-dark text-xs flex-1 min-w-32" />
                    <button onClick={() => logPayment(lease.id)} disabled={saving} className="btn btn-primary text-xs">{saving ? '…' : 'Log'}</button>
                    <button onClick={() => setShowPayForm(null)} className="text-xs text-gray-500 hover:text-gray-300">✕</button>
                    {payError && <p className="w-full text-xs text-red-400">{payError}</p>}
                    {payFor === 'UTILITY' && (
                      <ReimbursementPicker
                        bills={reimbItems[lease.id]}
                        amount={parseFloat(payAmount) || 0}
                        alloc={reimbAlloc}
                        onChange={next => { setReimbAlloc(next); setReimbTouched(true); }}
                        onAuto={() => { setReimbAlloc(autoAllocate(reimbItems[lease.id], parseFloat(payAmount) || 0)); setReimbTouched(false); }}
                      />
                    )}
                  </div>
                )}

                {showDepositForm === lease.id && (
                  <div className="px-4 py-3" style={{ background: 'rgba(255,255,255,0.03)', borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                    <p className="text-xs text-gray-500 mb-2">
                      Security deposit received. Held apart from rent: it never counts toward the month's rent or your income.
                    </p>
                    <div className="flex gap-2 flex-wrap">
                      <input type="number" placeholder="Amount" value={depForm.amount} onChange={e => setDepForm(f => ({ ...f, amount: e.target.value }))} className="input-dark text-xs w-28" />
                      <input type="date" title="Date received" value={depForm.paidDate} onChange={e => setDepForm(f => ({ ...f, paidDate: e.target.value }))} className="input-dark text-xs w-36" />
                      <select value={depForm.method} onChange={e => {
                        const m = e.target.value;
                        setDepForm(f => ({ ...f, method: m, bankAccountId: BANK_LINKED_METHODS.includes(m as RentPaymentMethod) ? f.bankAccountId : '' }));
                      }} className="input-dark text-xs">
                        {RENT_PAYMENT_METHODS.filter(m => m !== 'SECTION_8' && m !== 'RENTAL_ASSISTANCE').map(m => <option key={m} value={m}>{RENT_PAYMENT_METHOD_LABELS[m]}</option>)}
                      </select>
                      {BANK_LINKED_METHODS.includes(depForm.method as RentPaymentMethod) && bankAccounts.length > 0 && (
                        <select value={depForm.bankAccountId} onChange={e => setDepForm(f => ({ ...f, bankAccountId: e.target.value }))} className="input-dark text-xs">
                          <option value="">— Into which account? (optional) —</option>
                          {bankAccounts.map(b => <option key={b.id} value={b.id}>{bankLabel(b)}</option>)}
                        </select>
                      )}
                      <input placeholder="Notes (optional)" value={depForm.notes} onChange={e => setDepForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-xs flex-1 min-w-32" />
                      <button onClick={() => logDeposit(lease.id)} disabled={saving || !depForm.amount} className="btn btn-primary text-xs">{saving ? '…' : 'Log deposit'}</button>
                      <button onClick={() => setShowDepositForm(null)} className="text-xs text-gray-500 hover:text-gray-300">✕</button>
                    </div>
                  </div>
                )}

                {isExpanded && (
                  <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                    {/* Rent change history */}
                    <div className="px-4 py-3">
                      <div className="flex items-center justify-between mb-1.5">
                        <p className="text-xs font-medium text-gray-300">Rent history</p>
                        <button
                          onClick={() => setRcForm({ leaseId: lease.id, effectiveDate: todayISO(), newAmount: String(lease.rentAmount ?? ''), note: '' })}
                          className="text-xs text-amber-400 hover:text-amber-300">+ Add past change</button>
                      </div>
                      {(rentChanges[lease.id]?.length ?? 0) === 0 ? (
                        <p className="text-xs text-gray-500">Current rent {money(Number(lease.rentAmount))}/mo · no recorded increases yet</p>
                      ) : (
                        <div className="space-y-1">
                          {rentChanges[lease.id].map(rc => {
                            const prev = rc.previousAmount != null ? Number(rc.previousAmount) : null;
                            const pctChange = prev && prev > 0 ? ((Number(rc.newAmount) - prev) / prev) * 100 : null;
                            return (
                              <div key={rc.id} className="flex items-center gap-2 text-xs group">
                                <span className="text-gray-500 w-24">{fmtDate(rc.effectiveDate)}</span>
                                <span className="text-gray-300">
                                  {prev != null ? `${money(prev)} → ` : ''}<span className="font-medium text-white">{money(Number(rc.newAmount))}</span>
                                </span>
                                {/* Rent is income: an increase is good (green), a decrease is not. */}
                                {pctChange != null && (
                                  <span className={pctChange >= 0 ? 'text-emerald-400' : 'text-red-400'}>{pct(pctChange)}</span>
                                )}
                                {rc.note && <span className="text-gray-600">· {rc.note}</span>}
                                <button onClick={() => removeRentChange(lease.id, rc.id)} className="opacity-0 group-hover:opacity-100 text-gray-600 hover:text-red-400 ml-auto">✕</button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {rcForm?.leaseId === lease.id && (
                        <div className="flex gap-2 flex-wrap items-center mt-2">
                          <input type="date" value={rcForm.effectiveDate} onChange={e => setRcForm(f => f && ({ ...f, effectiveDate: e.target.value }))} className="input-dark text-xs" />
                          <input type="number" placeholder="New rent $" value={rcForm.newAmount} onChange={e => setRcForm(f => f && ({ ...f, newAmount: e.target.value }))} className="input-dark text-xs w-28" />
                          <input placeholder="Note (optional)" value={rcForm.note} onChange={e => setRcForm(f => f && ({ ...f, note: e.target.value }))} className="input-dark text-xs flex-1 min-w-32" />
                          <button onClick={addManualRentChange} className="btn btn-primary text-xs">Add</button>
                          <button onClick={() => setRcForm(null)} className="text-xs text-gray-500 hover:text-gray-300">✕</button>
                        </div>
                      )}
                    </div>

                    {/* Security deposit */}
                    {(lease.deposits?.length ?? 0) > 0 && (
                      <div className="px-4 py-3" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                        <p className="text-xs font-medium text-gray-300 mb-1.5">
                          Security deposit
                          <span className="text-gray-500 font-normal"> · {money(depositReceived(lease))} held{Number(lease.securityDeposit ?? 0) > 0 ? ` of ${money(Number(lease.securityDeposit))}` : ''}</span>
                        </p>
                        <div className="space-y-1">
                          {lease.deposits!.map(d => (
                            <div key={d.id} className="flex items-center gap-2 text-xs group">
                              <span className="text-gray-500 w-24">{fmtDate(d.paidDate)}</span>
                              <span className="font-medium text-white">{money(Number(d.amount))}</span>
                              <span className="text-gray-500">{RENT_PAYMENT_METHOD_LABELS[d.method] ?? d.method}{d.bankAccount ? ` → ${bankLabel(d.bankAccount as BankAccount)}` : ''}</span>
                              {d.notes && <span className="text-gray-600">· {d.notes}</span>}
                              <button onClick={() => removeDeposit(lease.id, d.id)} disabled={deletingDeposit === d.id}
                                className="opacity-0 group-hover:opacity-100 text-gray-600 hover:text-red-400 ml-auto disabled:opacity-40">
                                {deletingDeposit === d.id ? '…' : '✕'}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Payment history */}
                    <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                      <p className="px-4 pt-3 pb-1 text-xs font-medium text-gray-300">Payment history</p>
                      {!payments[lease.id] ? (
                        <p className="px-4 py-3 text-xs text-gray-500">Loading…</p>
                      ) : payments[lease.id].length === 0 ? (
                        <p className="px-4 py-3 text-xs text-gray-500">No payments recorded yet</p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs">
                            <thead style={{ background: 'rgba(255,255,255,0.03)' }}>
                              <tr className="text-left text-gray-500">
                                <th className="px-4 py-2">For month</th>
                                <th className="px-4 py-2">Date</th>
                                <th className="px-4 py-2">Amount</th>
                                <th className="px-4 py-2">Method</th>
                                <th className="px-4 py-2">Notes</th>
                                <th className="px-4 py-2 w-8"></th>
                              </tr>
                            </thead>
                            <tbody>
                              {payments[lease.id].map((p: any) => editPayment === p.id ? (
                                <tr key={p.id} className="border-t border-white/5" style={{ background: 'rgba(255,255,255,0.03)' }}>
                                  <td className="px-4 py-2">
                                    <input type="month" value={payEdit.month} title="The month this payment is for"
                                      onChange={e => setPayEdit(f => ({ ...f, month: e.target.value }))}
                                      className="input-dark text-xs w-36" />
                                  </td>
                                  <td className="px-4 py-2">
                                    <input type="date" value={payEdit.paidDate}
                                      onChange={e => setPayEdit(f => ({ ...f, paidDate: e.target.value }))}
                                      className="input-dark text-xs w-32" />
                                  </td>
                                  <td className="px-4 py-2">
                                    <input type="number" value={payEdit.amount}
                                      onChange={e => setPayEdit(f => ({ ...f, amount: e.target.value }))}
                                      className="input-dark text-xs w-24" />
                                  </td>
                                  <td className="px-4 py-2">
                                    <div className="flex flex-wrap gap-1">
                                      <select value={payEdit.method} onChange={e => setPayEdit(f => ({ ...f, method: e.target.value }))}
                                        className="input-dark text-xs">
                                        {RENT_PAYMENT_METHODS.map(m => <option key={m} value={m}>{RENT_PAYMENT_METHOD_LABELS[m]}</option>)}
                                      </select>
                                      <select value={payEdit.status} onChange={e => setPayEdit(f => ({ ...f, status: e.target.value }))}
                                        className="input-dark text-xs">
                                        <option value="RECEIVED">Received</option>
                                        <option value="PENDING">Pending</option>
                                      </select>
                                      {payEdit.status === 'PENDING' && (
                                        <input type="date" value={payEdit.expectedDate} title="Expected to disburse"
                                          onChange={e => setPayEdit(f => ({ ...f, expectedDate: e.target.value }))}
                                          className="input-dark text-xs w-32" />
                                      )}
                                      <select value={payEdit.applyTo} onChange={e => setPayEdit(f => ({ ...f, applyTo: e.target.value as PaymentApplyTo }))}
                                        className="input-dark text-xs" title="Where this payment goes first">
                                        <option value="CURRENT">To its month first</option>
                                        <option value="ARREARS">To arrears first</option>
                                        <option value="HISTORY">Record only — back rent stays</option>
                                      </select>
                                    </div>
                                  </td>
                                  <td className="px-4 py-2">
                                    <input value={payEdit.notes} onChange={e => setPayEdit(f => ({ ...f, notes: e.target.value }))}
                                      placeholder="Notes" className="input-dark text-xs w-full min-w-32" />
                                  </td>
                                  <td className="px-4 py-2 text-right whitespace-nowrap">
                                    <button onClick={() => savePaymentEdit(lease.id, p)} disabled={savingPayment}
                                      className="text-amber-400 hover:text-amber-300 disabled:opacity-40">{savingPayment ? '…' : 'Save'}</button>
                                    <button onClick={() => setEditPayment(null)} className="text-gray-500 hover:text-gray-300 ml-2">Cancel</button>
                                  </td>
                                </tr>
                              ) : (
                                <tr key={p.id} className="border-t border-white/5 group">
                                  <td className="px-4 py-2 text-gray-200 whitespace-nowrap">{p.periodDate ? fmtDateSafe(p.periodDate, 'MMM yyyy') : '—'}</td>
                                  <td className="px-4 py-2 text-gray-300 whitespace-nowrap">
                                    {p.status === 'PENDING'
                                      ? <span className="text-sky-400">Expected {p.expectedDate ? fmtDate(p.expectedDate) : '—'}</span>
                                      : fmtDate(p.paidDate)}
                                  </td>
                                  <td className={`px-4 py-2 font-medium ${p.status === 'PENDING' ? 'text-sky-400' : 'text-white'}`}>
                                    {money(Number(p.amount))}
                                    {Number(p.appliedToArrears ?? 0) > 0 && (
                                      <span className="block text-[11px] font-normal text-gray-500">
                                        {Number(p.appliedToArrears) >= Number(p.amount) ? 'to arrears' : `${money(Number(p.appliedToArrears))} to arrears`}
                                      </span>
                                    )}
                                    {(() => {
                                      const sp = rentUtilitySplit(lease, payments[lease.id] ?? []).get(p.id);
                                      return sp && sp.utilities > 0 ? (
                                        <span className="block text-[11px] font-normal text-gray-500">{money(sp.rent)} rent · {money(sp.utilities)} utilities</span>
                                      ) : null;
                                    })()}
                                  </td>
                                  <td className="px-4 py-2 text-gray-400">
                                    {RENT_PAYMENT_METHOD_LABELS[p.method as RentPaymentMethod] ?? p.method}
                                    {p.status === 'PENDING' && <span className="text-sky-400"> · pending</span>}
                                    {p.bankAccount && <span className="text-gray-600"> → {bankLabel(p.bankAccount as BankAccount)}</span>}
                                  </td>
                                  <td className="px-4 py-2 text-gray-500">{p.notes || '—'}</td>
                                  <td className="px-4 py-2 text-right whitespace-nowrap">
                                    {p.status === 'PENDING' && (
                                      <button onClick={() => markReceived(lease.id, p)} disabled={savingPayment}
                                        title="Mark this money as arrived"
                                        className="text-emerald-400 hover:text-emerald-300 mr-2 disabled:opacity-40">Received</button>
                                    )}
                                    <span className="opacity-0 group-hover:opacity-100 transition-opacity">
                                      <button onClick={() => openPaymentEdit(p)} className="text-gray-500 hover:text-amber-400">Edit</button>
                                      <button onClick={() => removePayment(lease.id, p)} disabled={deletingPayment === p.id}
                                        title="Delete this payment"
                                        className="text-gray-600 hover:text-red-400 disabled:opacity-40 ml-2">
                                        {deletingPayment === p.id ? '…' : '✕'}
                                      </button>
                                    </span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    {/* Utility reimbursements the tenant paid, and the bills each covered */}
                    {(() => {
                      // The utilities paid with rent count as reimbursed too.
                      const split = rentUtilitySplit(lease, payments[lease.id] ?? []);
                      const withRent = (payments[lease.id] ?? []).filter((p: any) => (split.get(p.id)?.utilities ?? 0) > 0);
                      if ((reimbPays[lease.id]?.length ?? 0) === 0 && withRent.length === 0) return null;
                      const charges = lease.utilityCharges ?? [];
                      const spread = (u: number) => {
                        let left = u;
                        return charges.map(c => {
                          const take = Math.min(left, Number(c.amount)); left = Math.round((left - take) * 100) / 100;
                          return take > 0 ? `${CATEGORY_LABELS[c.category as keyof typeof CATEGORY_LABELS] ?? c.category} ${money(take)}` : null;
                        }).filter(Boolean).join(' · ');
                      };
                      return (
                      <div style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                        <p className="px-4 pt-3 pb-1 text-xs font-medium text-gray-300">Utility reimbursements</p>
                        <div className="px-4 pb-3 space-y-1.5">
                          {withRent.map((p: any) => (
                            <div key={`rent-${p.id}`} className="text-xs flex gap-3">
                              <span className="text-gray-300 w-24 shrink-0">{fmtDate(p.paidDate)}</span>
                              <span className="text-white font-medium w-20 shrink-0">{money(split.get(p.id)!.utilities)}</span>
                              <span className="text-gray-400 w-20 shrink-0">{RENT_PAYMENT_METHOD_LABELS[p.method as RentPaymentMethod] ?? p.method}</span>
                              <span className="text-gray-500 min-w-0">{spread(split.get(p.id)!.utilities)} · {fmtDateSafe(p.periodDate, 'MMM yyyy')} <span className="text-gray-600">(paid with rent)</span></span>
                            </div>
                          ))}
                          {(reimbPays[lease.id] ?? []).map(rp => {
                            const items = new Map((reimbItems[lease.id]?.items ?? []).map(i => [i.statementId ?? i.key, i]));
                            const allocated = rp.allocations.reduce((s2, a) => s2 + Number(a.amount), 0);
                            return (
                              <div key={rp.id} className="text-xs flex gap-3 group">
                                <span className="text-gray-300 w-24 shrink-0">{fmtDate(rp.paidDate)}</span>
                                <span className="text-white font-medium w-20 shrink-0">{money(Number(rp.amount))}</span>
                                <span className="text-gray-400 w-20 shrink-0">{RENT_PAYMENT_METHOD_LABELS[rp.method as RentPaymentMethod] ?? rp.method}</span>
                                <span className="text-gray-500 min-w-0">
                                  {rp.allocations.length === 0 ? 'not matched to a bill' : rp.allocations.map(a => {
                                    const it = items.get(a.statementId ?? `flat:${a.category}:${a.periodDate.slice(0, 7)}`);
                                    return `${it?.label ?? a.category} ${fmtDateSafe(a.periodDate, 'MMM yyyy')} ${money(Number(a.amount))}`;
                                  }).join(' · ')}
                                  {rp.allocations.length > 0 && Number(rp.amount) - allocated > 0.005 && ` · ${money(Number(rp.amount) - allocated)} not matched`}
                                  {rp.notes && <span className="text-gray-600"> · {rp.notes}</span>}
                                </span>
                                <button className="ml-auto opacity-0 group-hover:opacity-100 text-gray-600 hover:text-red-400"
                                  title="Delete this reimbursement"
                                  onClick={async () => {
                                    if (!confirm(`Delete the ${money(Number(rp.amount))} reimbursement from ${fmtDateSafe(rp.paidDate)}?`)) return;
                                    await deleteReimbursementPayment(rp.id);
                                    const [pays] = await Promise.all([getReimbursementPayments(lease.id), loadReimbItems(lease.id)]);
                                    setReimbPays(prev => ({ ...prev, [lease.id]: pays }));
                                  }}>✕</button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                      );
                    })()}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Lease edit form building blocks ────────────────────────────────────────
function EditSection({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl p-3 space-y-3" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
      <div>
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-300">{title}</h4>
        {hint && <p className="text-xs text-gray-600 mt-0.5">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

/** A labelled field. `saved` marks parts that save as they are added, not with Save changes. */
function Field({ label, hint, saved, children }: { label: string; hint?: string; saved?: boolean; children: React.ReactNode }) {
  return (
    <div>
      <div className="flex items-baseline gap-2 mb-1">
        <label className="text-xs text-gray-400">{label}</label>
        {saved && <span className="text-[10px] text-gray-600">saved as you go</span>}
      </div>
      {children}
      {hint && <p className="text-[11px] text-gray-600 mt-1">{hint}</p>}
    </div>
  );
}

// ─── New lease modal ─────────────────────────────────────────────────────────

interface TenantRow { mode: 'existing' | 'new'; tenantId: string; fullName: string; email: string; phone: string; }
const EMPTY_TENANT_ROW: TenantRow = { mode: 'new', tenantId: '', fullName: '', email: '', phone: '' };

// A rent step written into the lease: "$3,000 from 3/1/27, then $3,200 from
// year two". Saved as scheduled increases once the lease exists.
interface IncreaseRow { effectiveDate: string; newAmount: string; percent: string; percentMax: string; note: string; }
const EMPTY_INCREASE_ROW: IncreaseRow = { effectiveDate: '', newAmount: '', percent: '', percentMax: '', note: '' };
interface AliasRow { name: string; note: string; }
interface ChargeRow { category: string; amount: string; note: string; }
interface DocRow { file: File; category: string; }

function NewLeaseModal({ propertyId, isCommercial, onClose, onCreated }: {
  propertyId: string; isCommercial?: boolean; onClose: () => void; onCreated: () => void;
}) {
  const [units, setUnits] = useState<Unit[]>([]);
  const [allTenants, setAllTenants] = useState<Tenant[]>([]);
  const [unitId, setUnitId] = useState('');
  const [newUnitLabel, setNewUnitLabel] = useState('');
  const [creatingUnit, setCreatingUnit] = useState(false);
  const [tenantRows, setTenantRows] = useState<TenantRow[]>([{ ...EMPTY_TENANT_ROW }]);
  const [form, setForm] = useState({
    rentAmount: '', securityDeposit: '', startDate: todayISO(),
    endDate: '', leaseType: 'MONTH_TO_MONTH', status: 'ACTIVE', notes: '',
    rentDueDay: '', lateFeeAmount: '', lateFeePercent: '', lateFeeGraceDays: '', businessName: '', arrearsBalance: '',
    firstMonthRent: '', proratedNextMonth: false,
  });
  const [increases, setIncreases] = useState<IncreaseRow[]>([]);
  // Everything the edit form knows, so a lease is complete the day it is
  // created rather than after a second pass through Edit.
  const [aliases, setAliases] = useState<AliasRow[]>([]);
  const [charges, setCharges] = useState<ChargeRow[]>([]);
  const [docs, setDocs] = useState<DocRow[]>([]);
  const [docCategory, setDocCategory] = useState<string>('LEASE');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  // The lease agreement, read when it is attached: the form fills itself in
  // and the rest of what it says is saved as the lease's summary.
  const [reading, setReading] = useState<string | null>(null);
  const [readFrom, setReadFrom] = useState<{ file: string; summary: LeaseDetails; filled: string[] } | null>(null);

  async function readAgreement(file: File) {
    setReading(file.name); setError(null);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const t = await extractLeaseTermsFromFile(base64, file.name);
      const plan = rentPlan(t);
      const filled: string[] = [];
      const str = (v: number | string | null | undefined) => (v == null ? '' : String(v));
      setForm(f => ({
        ...f,
        startDate: t.startDate || f.startDate,
        endDate: t.endDate || f.endDate,
        leaseType: t.leaseType || (t.endDate ? 'FIXED_TERM' : f.leaseType),
        rentAmount: plan.currentRent != null ? str(plan.currentRent) : f.rentAmount,
        securityDeposit: t.securityDeposit != null ? str(t.securityDeposit) : f.securityDeposit,
        rentDueDay: t.rentDueDay != null ? str(t.rentDueDay) : f.rentDueDay,
        lateFeeAmount: t.lateFeePercent == null && t.lateFeeAmount != null ? str(t.lateFeeAmount) : f.lateFeeAmount,
        lateFeePercent: t.lateFeePercent != null ? str(t.lateFeePercent) : f.lateFeePercent,
        lateFeeGraceDays: t.lateFeeGraceDays != null ? str(t.lateFeeGraceDays) : f.lateFeeGraceDays,
        businessName: t.businessName || f.businessName,
        notes: t.notes || f.notes,
        firstMonthRent: t.firstMonthRent != null ? str(t.firstMonthRent) : f.firstMonthRent,
      }));
      filled.push('dates', 'rent', 'deposit', 'late fee');
      // Tenants: an existing tenant by the same name is linked, anyone else is added with their contact details.
      if (t.tenants.length) {
        setTenantRows(t.tenants.map(p => {
          const existing = allTenants.find(x => x.fullName.trim().toLowerCase() === p.fullName.trim().toLowerCase());
          return existing
            ? { mode: 'existing' as const, tenantId: existing.id, fullName: existing.fullName, email: '', phone: '' }
            : { mode: 'new' as const, tenantId: '', fullName: p.fullName, email: p.email ?? '', phone: p.phone ?? '' };
        }));
        filled.push(`${t.tenants.length} tenant${t.tenants.length === 1 ? '' : 's'}`);
      }
      if (plan.futureSteps.length) {
        setIncreases(plan.futureSteps.map(st => ({
          effectiveDate: st.effectiveDate, newAmount: st.newAmount != null ? String(st.newAmount) : '',
          percent: st.newAmount == null && st.percent != null ? String(st.percent) : '', percentMax: '', note: st.note ?? '',
        })));
        filled.push(`${plan.futureSteps.length} rent step${plan.futureSteps.length === 1 ? '' : 's'}`);
      }
      if (t.utilityCharges.length) {
        setCharges(t.utilityCharges.map(u => ({ category: u.category, amount: String(u.amount), note: u.note ?? '' })));
        filled.push('utilities billed with rent');
      }
      // Guarantors who are not tenants pay rent too sometimes: expected payer names.
      const tenantNames = new Set(t.tenants.map(p => p.fullName.toLowerCase()));
      const payers = t.details.guarantors.filter(g => !tenantNames.has(g.fullName.toLowerCase()));
      if (payers.length) {
        setAliases(a => [...a, ...payers.filter(g => !a.some(x => x.name.toLowerCase() === g.fullName.toLowerCase())).map(g => ({ name: g.fullName, note: 'Guarantor' }))]);
        filled.push('guarantor as a payer name');
      }
      // The unit the lease names, when the property has one by that name.
      const label = (t.details.unitLabel ?? '').toLowerCase();
      if (label && !unitId) {
        const match = units.find(u => u.unitLabel.toLowerCase().includes(label) || label.includes(u.unitLabel.toLowerCase()));
        if (match) setUnitId(match.id); else if (!units.length) setNewUnitLabel(t.details.unitLabel!);
      }
      setReadFrom({ file: file.name, summary: summaryOf(t, file.name), filled });
    } catch (err: any) {
      setError(err?.response?.data?.error ?? 'Could not read that lease. Fill the form in by hand, or try the PDF again.');
    } finally { setReading(null); }
  }

  function attachDoc(f: File, category: string, read = true) {
    setDocs(d => [...d, { file: f, category }]);
    if (category === 'LEASE' && read) readAgreement(f);
  }

  const rentNum = parseFloat(form.rentAmount || '0') || 0;
  const chargesTotal = charges.reduce((s, c) => s + (parseFloat(c.amount) || 0), 0);

  function updateIncrease(i: number, patch: Partial<IncreaseRow>) {
    setIncreases(rows => rows.map((r, idx) => idx === i ? { ...r, ...patch } : r));
  }
  function addIncrease() {
    // Default each new step to a year after the previous one (or the lease start).
    const prev = increases[increases.length - 1]?.effectiveDate || form.startDate;
    let next = '';
    if (prev) {
      const d = new Date(`${prev}T00:00:00`);
      d.setFullYear(d.getFullYear() + 1);
      next = format(d, 'yyyy-MM-dd');
    }
    setIncreases(rows => [...rows, { ...EMPTY_INCREASE_ROW, effectiveDate: next }]);
  }
  function removeIncrease(i: number) {
    setIncreases(rows => rows.filter((_, idx) => idx !== i));
  }

  // The rent each step lands on, so the user can see the ladder as they type it.
  const increasePreview = (() => {
    let rent = parseFloat(form.rentAmount || '0') || 0;
    return increases.map(r => {
      const amt = parseFloat(r.newAmount);
      const pct = parseFloat(r.percent);
      if (!Number.isNaN(amt) && amt > 0) rent = amt;
      else if (!Number.isNaN(pct) && pct !== 0) rent = Math.round(rent * (1 + pct / 100) * 100) / 100;
      return rent;
    });
  })();

  useEffect(() => {
    getUnits({ propertyId }).then(u => { setUnits(u); if (u.length === 1) setUnitId(u[0].id); });
    getTenants().then(setAllTenants);
  }, [propertyId]);

  function updateRow(i: number, patch: Partial<TenantRow>) {
    setTenantRows(rows => rows.map((r, idx) => idx === i ? { ...r, ...patch } : r));
  }
  function addRow() {
    setTenantRows(rows => [...rows, { ...EMPTY_TENANT_ROW }]);
  }
  function removeRow(i: number) {
    setTenantRows(rows => rows.filter((_, idx) => idx !== i));
  }

  async function handleSave() {
    setError(null);
    let finalUnitId = unitId;
    if (!finalUnitId) {
      if (!newUnitLabel.trim()) { setError('Select a unit or enter a new unit label.'); return; }
      setCreatingUnit(true);
      try {
        const unit = await createUnit({ propertyId, unitLabel: newUnitLabel.trim() });
        finalUnitId = unit.id;
      } finally { setCreatingUnit(false); }
    }

    const validRows = tenantRows.filter(r => r.mode === 'existing' ? r.tenantId : r.fullName.trim());
    if (validRows.length === 0) { setError('Add at least one tenant.'); return; }
    if (!form.rentAmount) { setError('Rent amount is required.'); return; }
    const steps = increases.filter(r => r.effectiveDate && (r.newAmount || r.percent));
    if (increases.some(r => !r.effectiveDate || !(r.newAmount || r.percent))) {
      setError('Each rent step needs a date and either a new amount or a percent.'); return;
    }

    setSaving(true);
    try {
      const tenantIds: string[] = [];
      for (const row of validRows) {
        if (row.mode === 'existing') {
          tenantIds.push(row.tenantId);
        } else {
          const created = await createTenant({ fullName: row.fullName.trim(), email: row.email || undefined, phone: row.phone || undefined });
          tenantIds.push(created.id);
        }
      }
      const lease = await createLease({
        unitId: finalUnitId,
        startDate: form.startDate || null,
        endDate: form.endDate || undefined,
        rentAmount: parseFloat(form.rentAmount),
        securityDeposit: form.securityDeposit ? parseFloat(form.securityDeposit) : undefined,
        leaseType: form.leaseType,
        status: form.status,
        notes: form.notes || undefined,
        rentDueDay: form.rentDueDay ? parseInt(form.rentDueDay, 10) : undefined,
        lateFeeAmount: form.lateFeeAmount ? parseFloat(form.lateFeeAmount) : undefined,
        lateFeePercent: form.lateFeePercent ? parseFloat(form.lateFeePercent) : undefined,
        lateFeeGraceDays: form.lateFeeGraceDays ? parseInt(form.lateFeeGraceDays, 10) : undefined,
        businessName: form.businessName.trim() || undefined,
        arrearsBalance: form.arrearsBalance ? parseFloat(form.arrearsBalance) : undefined,
        firstMonthRent: form.firstMonthRent !== '' ? parseFloat(form.firstMonthRent) : undefined,
        proratedNextMonth: form.proratedNextMonth || undefined,
        tenantIds,
        ...(readFrom ? { termsJson: readFrom.summary } : {}),
      });
      // Rent steps are stored as scheduled increases; the worker applies each
      // on its date and the card shows the ladder in the meantime.
      for (const step of steps) {
        await addScheduledIncrease(lease.id, {
          effectiveDate: step.effectiveDate,
          newAmount: step.newAmount ? parseFloat(step.newAmount) : null,
          percent: !step.newAmount && step.percent ? parseFloat(step.percent) : null,
          percentMax: !step.newAmount && step.percentMax ? parseFloat(step.percentMax) : null,
          note: step.note || null,
        });
      }
      for (const a of aliases.filter(a => a.name.trim())) {
        await addPaymentAlias(lease.id, { name: a.name.trim(), note: a.note.trim() || undefined });
      }
      for (const c of charges.filter(c => parseFloat(c.amount) > 0)) {
        await addLeaseUtilityCharge(lease.id, { category: c.category, amount: parseFloat(c.amount), note: c.note.trim() || null });
      }
      for (const d of docs) {
        setProgress(`Uploading ${d.file.name}…`);
        const base64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          // The file alone, without the "data:…;base64," label: sent whole, it was stored as part of the PDF.
          reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
          reader.onerror = reject;
          reader.readAsDataURL(d.file);
        });
        await addLeaseDocument(lease.id, { fileData: base64, filename: d.file.name, category: d.category });
        if (d.category === 'LEASE') {
          try { await uploadLeaseDocument(lease.id, base64, d.file.name); } catch { /* the categorized copy is saved */ }
        }
      }
      onCreated();
    } catch {
      setError('Failed to create lease. Please check the fields and try again.');
    } finally { setSaving(false); setProgress(null); }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="rounded-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto" style={{ background: '#1a1a1a', border: '1px solid rgba(255,255,255,0.1)' }}>
        <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 border-b border-white/8" style={{ background: '#1a1a1a' }}>
          <h2 className="text-base font-semibold text-white">New lease</h2>
          <button onClick={onClose} className="text-gray-500 hover:text-white text-lg leading-none">×</button>
        </div>

        <div className="px-6 py-5 space-y-5">
          {error && <div className="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">{error}</div>}

          {/* Start from the agreement: it fills the form in. */}
          <div className="rounded-lg p-3" style={{ background: 'rgba(245,166,35,0.06)', border: '1px solid rgba(245,166,35,0.25)' }}>
            {reading ? (
              <p className="text-xs text-amber-400">Reading {reading}… this takes up to a minute.</p>
            ) : readFrom ? (
              <>
                <p className="text-xs text-amber-400 font-medium">Filled in from {readFrom.file}</p>
                <p className="text-xs text-gray-400 mt-0.5">{readFrom.filled.join(' · ')}. Check each section, then Create lease. The rest of the agreement is saved as the lease summary:</p>
                <LeaseSummary details={readFrom.summary} />
              </>
            ) : (
              <div className="flex items-center justify-between gap-3">
                <p className="text-xs text-gray-400">Have the signed lease? Attach it and the form fills itself in: tenants and contacts, term, rent and rent steps, deposit, late fee, utilities, and a summary of the rest.</p>
                <label className="btn btn-primary text-xs cursor-pointer flex-shrink-0">
                  Attach lease
                  <input type="file" className="hidden" accept=".pdf,.jpg,.jpeg,.png"
                    onChange={e => { const f = e.target.files?.[0]; if (f) attachDoc(f, 'LEASE'); e.target.value = ''; }} />
                </label>
              </div>
            )}
          </div>

          <div>
            <p className="text-xs text-gray-500 mb-2 font-medium uppercase tracking-wide">Unit</p>
            {units.length > 0 && (
              <select value={unitId} onChange={e => setUnitId(e.target.value)} className="input-dark w-full text-sm mb-2">
                <option value="">— Select existing unit —</option>
                {units.map(u => <option key={u.id} value={u.id}>{u.unitLabel}</option>)}
              </select>
            )}
            {!unitId && (
              <input placeholder={units.length > 0 ? 'Or enter a new unit label' : 'Unit label (e.g. Main House, Unit A)'}
                value={newUnitLabel} onChange={e => setNewUnitLabel(e.target.value)} className="input-dark w-full text-sm" />
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Tenant(s)</p>
              <button onClick={addRow} className="text-xs text-amber-400 hover:text-amber-300">+ Add another tenant</button>
            </div>
            <div className="space-y-2">
              {tenantRows.map((row, i) => (
                <div key={i} className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex gap-2 text-xs">
                      <button onClick={() => updateRow(i, { mode: 'existing' })} className={row.mode === 'existing' ? 'text-amber-400 font-medium' : 'text-gray-500 hover:text-gray-300'}>Existing tenant</button>
                      <span className="text-gray-700">·</span>
                      <button onClick={() => updateRow(i, { mode: 'new' })} className={row.mode === 'new' ? 'text-amber-400 font-medium' : 'text-gray-500 hover:text-gray-300'}>New tenant</button>
                    </div>
                    {tenantRows.length > 1 && <button onClick={() => removeRow(i)} className="text-xs text-gray-600 hover:text-red-400">✕</button>}
                  </div>
                  {row.mode === 'existing' ? (
                    <select value={row.tenantId} onChange={e => updateRow(i, { tenantId: e.target.value })} className="input-dark w-full text-sm">
                      <option value="">— Select tenant —</option>
                      {allTenants.map(t => <option key={t.id} value={t.id}>{t.fullName}</option>)}
                    </select>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      <input placeholder="Full name *" value={row.fullName} onChange={e => updateRow(i, { fullName: e.target.value })} className="input-dark text-sm col-span-2" />
                      <input placeholder="Email" value={row.email} onChange={e => updateRow(i, { email: e.target.value })} className="input-dark text-sm" />
                      <input placeholder="Phone" value={row.phone} onChange={e => updateRow(i, { phone: e.target.value })} className="input-dark text-sm" />
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div>
            <p className="text-xs text-gray-500 mb-2 font-medium uppercase tracking-wide">Lease terms</p>
            <div className="grid grid-cols-2 gap-3">
              <input type="number" placeholder="Rent/mo *" value={form.rentAmount} onChange={e => setForm(f => ({ ...f, rentAmount: e.target.value }))} className="input-dark text-sm" />
              <input type="number" placeholder="Security deposit" value={form.securityDeposit} onChange={e => setForm(f => ({ ...f, securityDeposit: e.target.value }))} className="input-dark text-sm" />
              <select value={form.leaseType} onChange={e => setForm(f => ({ ...f, leaseType: e.target.value }))} className="input-dark text-sm">
                <option value="MONTH_TO_MONTH">Month-to-month</option>
                <option value="FIXED_TERM">Fixed term</option>
              </select>
              <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} className="input-dark text-sm">
                {['ACTIVE', 'PENDING', 'ENDED', 'TERMINATED'].map(s => <option key={s} value={s}>{s}</option>)}
              </select>
              <div>
                <label className="block text-[11px] text-gray-600 mb-0.5">Move-in / start</label>
                <input type="date" value={form.startDate} onChange={e => setForm(f => ({ ...f, startDate: e.target.value }))} className="input-dark text-sm w-full" />
              </div>
              <div>
                <label className="block text-[11px] text-gray-600 mb-0.5">End date{form.leaseType === 'MONTH_TO_MONTH' ? ' (optional)' : ''}</label>
                <input type="date" value={form.endDate} onChange={e => setForm(f => ({ ...f, endDate: e.target.value }))} className="input-dark text-sm w-full" />
              </div>
              <input type="number" min={1} max={31} placeholder="Rent due day (default 1st)" value={form.rentDueDay}
                onChange={e => setForm(f => ({ ...f, rentDueDay: e.target.value }))} className="input-dark text-sm"
                title="Day of the month rent is due" />
              {form.startDate && form.startDate.slice(8, 10) !== '01' && (() => {
                // Starting partway through a month: only part of that month is owed.
                const auto = autoProrated(rentNum + chargesTotal, form.startDate);
                return (
                  <div className="col-span-2">
                    <label className="block text-[11px] text-gray-600 mb-0.5">Part month ({fmtDateSafe(form.startDate, 'MMM d')} to month end)</label>
                    <div className="flex gap-2">
                      <select value={form.proratedNextMonth ? 'next' : 'start'} onChange={e => setForm(f => ({ ...f, proratedNextMonth: e.target.value === 'next' }))} className="input-dark text-sm">
                        <option value="start">Charged in {fmtDateSafe(form.startDate, 'MMM')}</option>
                        <option value="next">Charged in {fmtDateSafe(addMonthsIso(form.startDate, 1), 'MMM')} — {fmtDateSafe(form.startDate, 'MMM')} in full</option>
                      </select>
                      <input type="number" placeholder={auto != null ? `${auto} (by days)` : ''} value={form.firstMonthRent}
                        onChange={e => setForm(f => ({ ...f, firstMonthRent: e.target.value }))} className="input-dark text-sm w-full" />
                    </div>
                    <p className="text-[11px] text-gray-600 mt-0.5">Blank = by days{auto != null ? ` (${money(auto)})` : ''}. Type the amount if the lease says otherwise, e.g. half a month. Some owners take the full month at move-in and the part month the month after.</p>
                  </div>
                );
              })()}
              <input type="number" placeholder="Arrears balance already owed" value={form.arrearsBalance}
                onChange={e => setForm(f => ({ ...f, arrearsBalance: e.target.value }))} className="input-dark text-sm"
                title="Unpaid rent the tenant already owes when this lease is entered" />
              {isCommercial && (
                <input placeholder="Business name on the lease" value={form.businessName}
                  onChange={e => setForm(f => ({ ...f, businessName: e.target.value }))} className="input-dark text-sm col-span-2" />
              )}
              <input placeholder="Notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-sm col-span-2" />
            </div>
          </div>

          <div>
            <p className="text-xs text-gray-500 mb-2 font-medium uppercase tracking-wide">Late fee <span className="normal-case font-normal text-gray-600">(leave blank if none)</span></p>
            <div className="grid grid-cols-3 gap-3">
              <input type="number" placeholder="Flat amount $" value={form.lateFeeAmount}
                onChange={e => setForm(f => ({ ...f, lateFeeAmount: e.target.value, lateFeePercent: e.target.value ? '' : f.lateFeePercent }))}
                className="input-dark text-sm" />
              <input type="number" placeholder="% of rent" value={form.lateFeePercent}
                onChange={e => setForm(f => ({ ...f, lateFeePercent: e.target.value, lateFeeAmount: e.target.value ? '' : f.lateFeeAmount }))}
                className="input-dark text-sm" />
              <input type="number" placeholder="Grace days" value={form.lateFeeGraceDays}
                onChange={e => setForm(f => ({ ...f, lateFeeGraceDays: e.target.value }))}
                className="input-dark text-sm" title="Days after the due date before the fee applies" />
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">
                Expected payer names <span className="normal-case font-normal text-gray-600">(rent from these names is logged automatically)</span>
              </p>
              <button onClick={() => setAliases(a => [...a, { name: '', note: '' }])} className="text-xs text-amber-400 hover:text-amber-300">+ Add name</button>
            </div>
            {aliases.length === 0 ? (
              <p className="text-xs text-gray-600">None — only the tenants' own names are recognised. Add a spouse, relative or employer whose transfers pay this rent.</p>
            ) : (
              <div className="space-y-2">
                {aliases.map((a, i) => (
                  <div key={i} className="flex gap-2">
                    <input placeholder="Name on the transfer" value={a.name} onChange={e => setAliases(rows => rows.map((r, j) => j === i ? { ...r, name: e.target.value } : r))} className="input-dark text-sm flex-1" />
                    <input placeholder="Who they are (optional)" value={a.note} onChange={e => setAliases(rows => rows.map((r, j) => j === i ? { ...r, note: e.target.value } : r))} className="input-dark text-sm flex-1" />
                    <button onClick={() => setAliases(rows => rows.filter((_, j) => j !== i))} className="text-xs text-gray-600 hover:text-red-400">✕</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">
                Utilities billed with rent <span className="normal-case font-normal text-gray-600">(added on top of the rent — leave empty if utilities are included)</span>
              </p>
              <button onClick={() => setCharges(c => [...c, { category: 'WATER', amount: '', note: '' }])} className="text-xs text-amber-400 hover:text-amber-300">+ Add utility</button>
            </div>
            {charges.length === 0 ? (
              <p className="text-xs text-gray-600">None — the full amount is rent.</p>
            ) : (
              <div className="space-y-2">
                {charges.map((c, i) => (
                  <div key={i} className="flex gap-2">
                    <select value={c.category} onChange={e => setCharges(rows => rows.map((r, j) => j === i ? { ...r, category: e.target.value } : r))} className="input-dark text-sm">
                      {UTILITY_CHARGE_CATEGORIES.map(cat => <option key={cat} value={cat}>{(CATEGORY_LABELS as Record<string, string>)[cat] ?? cat}</option>)}
                    </select>
                    <input type="number" placeholder="Amount $/mo" value={c.amount} onChange={e => setCharges(rows => rows.map((r, j) => j === i ? { ...r, amount: e.target.value } : r))} className="input-dark text-sm w-32" />
                    <input placeholder="Note" value={c.note} onChange={e => setCharges(rows => rows.map((r, j) => j === i ? { ...r, note: e.target.value } : r))} className="input-dark text-sm flex-1" />
                    <button onClick={() => setCharges(rows => rows.filter((_, j) => j !== i))} className="text-xs text-gray-600 hover:text-red-400">✕</button>
                  </div>
                ))}
                {rentNum > 0 && (
                  <p className="text-xs text-gray-500">Rent {money(rentNum)} + utilities {money(chargesTotal)} = total <span className="text-amber-400">{money(rentNum + chargesTotal)}</span></p>
                )}
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">Documents</p>
              <div className="flex items-center gap-2">
                <select value={docCategory} onChange={e => setDocCategory(e.target.value)} className="input-dark text-xs">
                  {LEASE_DOC_CATEGORIES.map(c => <option key={c} value={c}>{DOCUMENT_CATEGORY_LABELS[c]}</option>)}
                </select>
                <label className="text-xs text-amber-400 hover:text-amber-300 cursor-pointer">
                  + Attach files
                  <input type="file" multiple className="hidden" accept=".pdf,.jpg,.jpeg,.png"
                    onChange={e => {
                      // Several at once, all under the chosen category; an agreement is read from the first.
                      Array.from(e.target.files ?? []).forEach((f, n) => attachDoc(f, docCategory, n === 0));
                      e.target.value = '';
                    }} />
                </label>
              </div>
            </div>
            {docs.length === 0 ? (
              <p className="text-xs text-gray-600">None yet. Attach the lease agreement, applications or IDs; they upload when the lease is created.</p>
            ) : (
              <div className="space-y-1">
                {docs.map((d, i) => (
                  <div key={i} className="flex items-center gap-2 text-xs">
                    <span className="px-1.5 py-0.5 rounded text-gray-300" style={{ background: 'rgba(255,255,255,0.08)' }}>{DOCUMENT_CATEGORY_LABELS[d.category as DocumentCategory] ?? d.category}</span>
                    <span className="text-gray-300 truncate flex-1">{d.file.name}</span>
                    <button onClick={() => setDocs(rows => rows.filter((_, j) => j !== i))} className="text-gray-600 hover:text-red-400">✕</button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs text-gray-500 font-medium uppercase tracking-wide">
                Rent steps <span className="normal-case font-normal text-gray-600">(increases written into the lease)</span>
              </p>
              <button onClick={addIncrease} className="text-xs text-amber-400 hover:text-amber-300">+ Add step</button>
            </div>
            {increases.length === 0 ? (
              <p className="text-xs text-gray-600">
                None. Add a step for each scheduled bump, e.g. $3,000 from Mar 1 2027, then $3,200 at the start of year two.
              </p>
            ) : (
              <div className="space-y-2">
                {increases.map((row, i) => (
                  <div key={i} className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                      <input type="date" value={row.effectiveDate} onChange={e => updateIncrease(i, { effectiveDate: e.target.value })} className="input-dark text-sm" title="Takes effect on" />
                      <input type="number" placeholder="New rent $" value={row.newAmount}
                        onChange={e => updateIncrease(i, { newAmount: e.target.value, percent: e.target.value ? '' : row.percent, percentMax: e.target.value ? '' : row.percentMax })} className="input-dark text-sm" />
                      <input type="number" placeholder="or +% (min)" value={row.percent}
                        onChange={e => updateIncrease(i, { percent: e.target.value, newAmount: e.target.value ? '' : row.newAmount })} className="input-dark text-sm" />
                      <input type="number" placeholder="% max (range)" value={row.percentMax}
                        onChange={e => updateIncrease(i, { percentMax: e.target.value, newAmount: e.target.value ? '' : row.newAmount })} className="input-dark text-sm" title="Optional — for a range like 6%–10%" />
                      <div className="flex gap-2">
                        <input placeholder="Note" value={row.note} onChange={e => updateIncrease(i, { note: e.target.value })} className="input-dark text-sm flex-1 min-w-0" />
                        <button onClick={() => removeIncrease(i)} className="text-xs text-gray-600 hover:text-red-400" title="Remove step">✕</button>
                      </div>
                    </div>
                    {increasePreview[i] > 0 && (row.newAmount || row.percent) && (
                      <p className="text-[11px] text-gray-500 mt-1.5">
                        Step {i + 1}: rent becomes <span className="text-white font-medium">{money(increasePreview[i])}/mo</span>
                        {row.effectiveDate ? ` from ${fmtDate(row.effectiveDate)}` : ''}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="sticky bottom-0 flex justify-end gap-2 px-6 py-4 border-t border-white/8" style={{ background: '#1a1a1a' }}>
          {progress && <span className="text-xs text-gray-500 self-center mr-auto">{progress}</span>}
          <button onClick={onClose} className="btn text-sm">Cancel</button>
          <button onClick={handleSave} disabled={saving || creatingUnit} className="btn btn-primary text-sm">{saving || creatingUnit ? '…' : 'Create lease'}</button>
        </div>
      </div>
    </div>
  );
}

// ─── Loans ─────────────────────────────────────────────────────────────────────

function LoansTab({ propertyId, loans, setLoans }: {
  propertyId: string; loans: Loan[]; setLoans: (l: Loan[]) => void;
}) {
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({ loanType: 'MORTGAGE', lender: '', originalAmount: '', interestRate: '', monthlyPayment: '', currentBalance: '', originationDate: '', maturityDate: '', notes: '' });
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'' | 'active' | 'paid'>('');

  const typesPresent = [...new Set(loans.map(l => l.loanType))].sort();
  const sorted = [...loans]
    .filter(l => !typeFilter || l.loanType === typeFilter)
    .filter(l => !statusFilter || (statusFilter === 'active' ? l.isActive : !l.isActive))
    .sort((a, b) => (b.currentBalance ?? 0) - (a.currentBalance ?? 0));
  const totalDebt = loans.filter(l => l.isActive).reduce((s, l) => s + Number(l.currentBalance ?? 0), 0);
  const totalService = loans.filter(l => l.isActive).reduce((s, l) => s + Number(l.monthlyPayment ?? 0) + Number(l.escrowAmount ?? 0), 0);

  async function remove(loan: Loan) {
    const label = `${loan.lender}${loan.currentBalance ? ` (${money(Number(loan.currentBalance))})` : ''}`;
    if (!window.confirm(`Delete the loan from ${label}? Its logged payments go with it. This cannot be undone.`)) return;
    setDeletingId(loan.id);
    try {
      await deleteLoan(loan.id);
      setLoans(loans.filter(l => l.id !== loan.id));
    } catch {
      window.alert('Could not delete this loan. Please try again.');
    } finally { setDeletingId(null); }
  }

  async function save() {
    if (!form.lender) return;
    setSaving(true);
    try {
      await createLoan({
        propertyId,
        loanType: form.loanType as any,
        lender: form.lender,
        originalAmount: form.originalAmount ? parseFloat(form.originalAmount) : undefined,
        interestRate: form.interestRate ? parseFloat(form.interestRate) : undefined,
        monthlyPayment: form.monthlyPayment ? parseFloat(form.monthlyPayment) : undefined,
        currentBalance: form.currentBalance ? parseFloat(form.currentBalance) : undefined,
        originationDate: form.originationDate || undefined,
        maturityDate: form.maturityDate || undefined,
        notes: form.notes || undefined,
        isPersonal: false,
        isActive: true,
      });
      const updated = await getLoans({ propertyId });
      setLoans(updated);
      setShowForm(false);
      setForm({ loanType: 'MORTGAGE', lender: '', originalAmount: '', interestRate: '', monthlyPayment: '', currentBalance: '', originationDate: '', maturityDate: '', notes: '' });
    } finally { setSaving(false); }
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <p className="text-xs text-gray-500">
          Total debt: <span className="text-white font-medium">{money(totalDebt)}</span>
          {totalService > 0 && <> · Payments: <span className="text-white font-medium">{money(totalService)}/mo</span></>}
        </p>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          {loans.length > 1 && (
            <>
              <select value={typeFilter} onChange={e => setTypeFilter(e.target.value)} className="input-dark text-xs" title="Filter by loan type">
                <option value="">All types</option>
                {typesPresent.map(t => <option key={t} value={t}>{t.replace(/_/g, ' ')}</option>)}
              </select>
              <select value={statusFilter} onChange={e => setStatusFilter(e.target.value as any)} className="input-dark text-xs" title="Filter by status">
                <option value="">Active + paid off</option>
                <option value="active">Active only</option>
                <option value="paid">Paid off only</option>
              </select>
            </>
          )}
          <button onClick={() => setShowForm(!showForm)} className="btn text-xs">+ Add loan</button>
        </div>
      </div>

      {showForm && (
        <div className="card p-4 mb-4 grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="col-span-4 text-xs font-medium text-gray-400 mb-1">New loan</div>
          <select value={form.loanType} onChange={e => setForm(f => ({ ...f, loanType: e.target.value }))} className="input-dark text-sm">
            {['MORTGAGE','HELOC','INSTALLMENT_PLAN','CREDIT_LINE','SELLER_FINANCING','DSCR','COMMERCIAL','HARD_MONEY','OTHER'].map(t => <option key={t} value={t}>{t.replace('_', ' ')}</option>)}
          </select>
          <input placeholder="Lender *" value={form.lender} onChange={e => setForm(f => ({ ...f, lender: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Current balance" type="number" value={form.currentBalance} onChange={e => setForm(f => ({ ...f, currentBalance: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Monthly payment" type="number" value={form.monthlyPayment} onChange={e => setForm(f => ({ ...f, monthlyPayment: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Original amount" type="number" value={form.originalAmount} onChange={e => setForm(f => ({ ...f, originalAmount: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Interest rate %" type="number" step="0.01" value={form.interestRate} onChange={e => setForm(f => ({ ...f, interestRate: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Origination date" type="date" value={form.originationDate} onChange={e => setForm(f => ({ ...f, originationDate: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Maturity date" type="date" value={form.maturityDate} onChange={e => setForm(f => ({ ...f, maturityDate: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-sm col-span-2" />
          <div className="col-span-2 flex gap-2 justify-end">
            <button onClick={() => setShowForm(false)} className="btn text-xs">Cancel</button>
            <button onClick={save} disabled={saving || !form.lender} className="btn btn-primary text-xs">{saving ? '…' : 'Save'}</button>
          </div>
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">{loans.length === 0 ? 'No loans recorded' : 'No loans match this filter'}</div>
      ) : (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead style={{ background: 'rgba(255,255,255,0.04)' }}>
                <tr className="text-left text-gray-400 text-xs">
                  <th className="px-4 py-3">Lender</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Balance</th>
                  <th className="px-4 py-3">Payment/mo</th>
                  <th className="px-4 py-3">Rate</th>
                  <th className="px-4 py-3">Maturity</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {sorted.map(loan => (
                  <tr key={loan.id} className="hover:bg-white/[0.02] group">
                    <td className="px-4 py-3">
                      <Link to={`/loans/${loan.id}`} className="text-white font-medium hover:text-amber-400 transition-colors">{loan.lender}</Link>
                      {loan.accountLast4 && <p className="text-xs text-gray-500">····{loan.accountLast4}</p>}
                    </td>
                    <td className="px-4 py-3 text-gray-400">{loan.loanType}</td>
                    <td className="px-4 py-3 font-medium text-white">{loan.currentBalance ? money(Number(loan.currentBalance)) : '—'}</td>
                    <td className="px-4 py-3 text-gray-300">{loan.monthlyPayment ? money(Number(loan.monthlyPayment)) : '—'}</td>
                    <td className="px-4 py-3 text-gray-400">{loan.interestRate ? `${loan.interestRate}%` : '—'}</td>
                    <td className="px-4 py-3 text-gray-400 text-xs">{loan.maturityDate ? fmtDate(loan.maturityDate) : '—'}</td>
                    <td className="px-4 py-3">
                      <span className={`pill ${loan.isActive ? 'pill-green' : 'pill-gray'}`}>{loan.isActive ? 'Active' : 'Paid off'}</span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <Link to={`/loans/${loan.id}`} className="text-xs text-gray-500 hover:text-gray-300 mr-3">Edit</Link>
                      <button onClick={() => remove(loan)} disabled={deletingId === loan.id}
                        className="text-xs text-gray-600 hover:text-red-400 disabled:opacity-40" title="Delete this loan">
                        {deletingId === loan.id ? 'Deleting…' : 'Delete'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Expenses ──────────────────────────────────────────────────────────────────

const EMPTY_EXPENSE_FORM = { category: 'REPAIRS_MAINTENANCE', amount: '', date: todayISO(), vendor: '', description: '', isCapEx: false, isPersonal: false };

function ExpensesTab({ propertyId, expenses, setExpenses }: {
  propertyId: string; expenses: Expense[]; setExpenses: (e: Expense[]) => void;
}) {
  const phone = usePhone();
  const navigate = useNavigate();
  const [formMode, setFormMode] = useState<'closed' | 'new' | Expense>('closed');
  const [form, setForm] = useState(EMPTY_EXPENSE_FORM);
  const [saving, setSaving] = useState(false);
  const [filterCat, setFilterCat] = useState('');
  const [view, setView] = useState<'list' | 'vendor' | 'month'>('list');

  const filtered = [...expenses]
    .filter(e => !filterCat || e.category === filterCat)
    .sort((a, b) => b.date.localeCompare(a.date));

  const byVendor = useMemo(() => {
    const map = new Map<string, { vendor: string; count: number; total: number; isUtility: boolean }>();
    for (const e of filtered) {
      const key = e.vendor || '—';
      const cur = map.get(key) ?? { vendor: key, count: 0, total: 0, isUtility: e.source === 'utility' };
      cur.count += 1;
      cur.total += Number(e.amount);
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.total - a.total);
  }, [filtered]);

  const byMonth = useMemo(() => {
    const map = new Map<string, { month: string; utilityTotal: number; otherTotal: number }>();
    for (const e of filtered) {
      const key = e.date.slice(0, 7); // YYYY-MM
      const cur = map.get(key) ?? { month: key, utilityTotal: 0, otherTotal: 0 };
      if (e.source === 'utility') cur.utilityTotal += Number(e.amount);
      else cur.otherTotal += Number(e.amount);
      map.set(key, cur);
    }
    return [...map.values()].sort((a, b) => b.month.localeCompare(a.month));
  }, [filtered]);

  function openNew() {
    setForm(EMPTY_EXPENSE_FORM);
    setFormMode('new');
  }

  function openEdit(e: Expense) {
    setForm({
      category: e.category, amount: String(e.amount), date: e.date.slice(0, 10),
      vendor: e.vendor ?? '', description: e.description ?? '', isCapEx: e.isCapEx, isPersonal: e.isPersonal,
    });
    setFormMode(e);
  }

  async function save() {
    if (!form.amount) return;
    setSaving(true);
    try {
      const payload = {
        propertyId,
        category: form.category as any,
        amount: parseFloat(form.amount),
        date: form.date,
        vendor: form.vendor || undefined,
        description: form.description || undefined,
        isCapEx: form.isCapEx,
        isPersonal: form.isPersonal,
      };
      if (formMode !== 'new' && formMode !== 'closed') {
        await updateExpense(formMode.id, payload);
      } else {
        await createExpense(payload);
      }
      const updated = await getExpenses({ propertyId });
      setExpenses(updated);
      setFormMode('closed');
    } finally { setSaving(false); }
  }

  async function remove() {
    if (formMode === 'new' || formMode === 'closed') return;
    if (!confirm('Delete this expense?')) return;
    await deleteExpense(formMode.id);
    setExpenses(expenses.filter(e => e.id !== formMode.id));
    setFormMode('closed');
  }

  const total = filtered.reduce((s, e) => s + Number(e.amount), 0);
  const isEditing = formMode !== 'new' && formMode !== 'closed';

  return (
    <div>
      <div className="flex items-center justify-between mb-4 flex-wrap gap-3">
        <div className="flex gap-2 items-center flex-wrap">
          <select value={filterCat} onChange={e => setFilterCat(e.target.value)} className="input-dark text-sm">
            <option value="">All categories</option>
            {Object.entries(EXPENSE_CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <div className="flex gap-1">
            {([['list', 'List'], ['vendor', 'By Vendor'], ['month', 'By Month']] as const).map(([key, label]) => (
              <button key={key} onClick={() => setView(key)}
                className={`text-xs px-2.5 py-1.5 rounded-lg border ${view === key ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>
                {label}
              </button>
            ))}
          </div>
          <span className="text-xs text-gray-500">Total: <span className="text-white font-medium">{money(total)}</span></span>
        </div>
        <button onClick={() => formMode === 'closed' ? openNew() : setFormMode('closed')} className="btn text-xs">+ Add expense</button>
      </div>

      {formMode !== 'closed' && (
        <div className="card p-4 mb-4 grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="col-span-4 text-xs font-medium text-gray-400 mb-1">{isEditing ? 'Edit expense' : 'New expense'}</div>
          <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value }))} className="input-dark text-sm col-span-2">
            {Object.entries(EXPENSE_CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <input type="number" placeholder="Amount *" value={form.amount} onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} className="input-dark text-sm" />
          <input type="date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Vendor / payee" value={form.vendor} onChange={e => setForm(f => ({ ...f, vendor: e.target.value }))} className="input-dark text-sm col-span-2" />
          <input placeholder="Description" value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} className="input-dark text-sm col-span-2" />
          <label className="col-span-2 flex items-center gap-2 text-xs text-gray-400 cursor-pointer">
            <input type="checkbox" checked={form.isCapEx} onChange={e => setForm(f => ({ ...f, isCapEx: e.target.checked }))} />
            Capital expenditure (CapEx)
          </label>
          <label className="col-span-2 flex items-center gap-2 text-xs text-gray-400 cursor-pointer">
            <input type="checkbox" checked={form.isPersonal} onChange={e => setForm(f => ({ ...f, isPersonal: e.target.checked }))} />
            Personal expense (excluded from P&L)
          </label>
          <div className="col-span-4 flex gap-2 items-center justify-between">
            {form.isPersonal && <span className="text-xs text-amber-400">This expense will be excluded from P&L and budget</span>}
            <div className="flex gap-2 ml-auto">
              {isEditing && <button onClick={remove} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}
              <button onClick={() => setFormMode('closed')} className="btn text-xs">Cancel</button>
              <button onClick={save} disabled={saving || !form.amount} className="btn btn-primary text-xs">{saving ? '…' : 'Save'}</button>
            </div>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">No expenses recorded</div>
      ) : view === 'vendor' ? (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead style={{ background: 'rgba(255,255,255,0.04)' }}>
                <tr className="text-left text-gray-400 text-xs">
                  <th className="px-4 py-3">Vendor / Provider</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Bills</th>
                  <th className="px-4 py-3">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {byVendor.map(v => (
                  <tr key={v.vendor} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3 text-gray-200">{v.vendor}</td>
                    <td className="px-4 py-3">{v.isUtility && <span className="text-xs bg-blue-900/40 text-blue-300 px-1.5 py-0.5 rounded">Utility</span>}</td>
                    <td className="px-4 py-3 text-gray-400">{v.count}</td>
                    <td className="px-4 py-3 font-medium text-white">{money(v.total)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-white/10 font-semibold text-white">
                  <td className="px-4 py-3" colSpan={3}>Total</td>
                  <td className="px-4 py-3">{money(total)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : view === 'month' ? (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead style={{ background: 'rgba(255,255,255,0.04)' }}>
                <tr className="text-left text-gray-400 text-xs">
                  <th className="px-4 py-3">Month</th>
                  <th className="px-4 py-3">Utilities</th>
                  <th className="px-4 py-3">Other OpEx</th>
                  <th className="px-4 py-3">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {byMonth.map(m => (
                  <tr key={m.month} className="hover:bg-white/[0.02]">
                    <td className="px-4 py-3 text-gray-200">{format(new Date(`${m.month}-01T00:00:00`), 'MMM yyyy')}</td>
                    <td className="px-4 py-3 text-gray-400">{m.utilityTotal > 0 ? money(m.utilityTotal) : '—'}</td>
                    <td className="px-4 py-3 text-gray-400">{m.otherTotal > 0 ? money(m.otherTotal) : '—'}</td>
                    <td className="px-4 py-3 font-medium text-white">{money(m.utilityTotal + m.otherTotal)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-white/10 font-semibold text-white">
                  <td className="px-4 py-3" colSpan={3}>Total</td>
                  <td className="px-4 py-3">{money(total)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      ) : phone ? (
        // A phone gets a list: vendor and what it was, the date and category, the amount.
        <Section>
          {filtered.map(e => {
            const isUtility = e.source === 'utility';
            const go = () => isUtility ? navigate(`/properties/${e.propertyId}/utilities/${e.utilityAccountId}`) : openEdit(e);
            return (
              <Row key={e.id} onClick={go}
                title={e.vendor || e.description || (EXPENSE_CATEGORY_LABELS[e.category] ?? e.category)}
                subtitle={[fmtDate(e.date), EXPENSE_CATEGORY_LABELS[e.category] ?? e.category, isUtility ? 'Utility bill' : null, e.isCapEx ? 'CapEx' : null, e.isPersonal ? 'Personal' : null].filter(Boolean).join(' · ')}
                value={<span className="strong">{money(Number(e.amount))}</span>} />
            );
          })}
        </Section>
      ) : (
        <div className="rounded-xl overflow-hidden" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead style={{ background: 'rgba(255,255,255,0.04)' }}>
                <tr className="text-left text-gray-400 text-xs">
                  <th className="px-4 py-3">Date</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3">Vendor</th>
                  <th className="px-4 py-3">Description</th>
                  <th className="px-4 py-3">Amount</th>
                  <th className="px-4 py-3">Type</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {filtered.map(e => {
                  const isUtility = e.source === 'utility';
                  return (
                  <tr key={e.id}
                    onClick={() => isUtility
                      ? navigate(`/properties/${e.propertyId}/utilities/${e.utilityAccountId}`)
                      : openEdit(e)}
                    className="hover:bg-white/[0.02] cursor-pointer">
                    <td className="px-4 py-3 text-gray-400 text-xs">{fmtDate(e.date)}</td>
                    <td className="px-4 py-3 text-gray-300">{EXPENSE_CATEGORY_LABELS[e.category] ?? e.category}</td>
                    <td className="px-4 py-3 text-gray-400">{e.vendor || '—'}</td>
                    <td className="px-4 py-3 text-gray-400">{e.description || '—'}</td>
                    <td className="px-4 py-3 font-medium text-white">{money(Number(e.amount))}</td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1 flex-wrap">
                        {isUtility && <span className="pill pill-blue" title="Synced from utility bills, not a manual entry — click to view the account">Utility</span>}
                        <span className={`pill ${e.isCapEx ? 'pill-purple' : 'pill-gray'}`}>{e.isCapEx ? 'CapEx' : 'OpEx'}</span>
                        {e.isPersonal && <span className="pill pill-amber">Personal</span>}
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <ScannedDocuments propertyId={propertyId} category="EXPENSE_RECEIPT" />
    </div>
  );
}

// ─── Insurance ─────────────────────────────────────────────────────────────────

const EMPTY_INSURANCE_FORM = { carrier: '', policyNumber: '', policyType: 'PROPERTY', premiumAmount: '', premiumFrequency: 'ANNUAL', effectiveDate: '', expirationDate: '', notes: '', isActive: true };

function InsuranceTab({ propertyId, policies, setPolicies }: {
  propertyId: string; policies: InsurancePolicy[]; setPolicies: (p: InsurancePolicy[]) => void;
}) {
  const [formMode, setFormMode] = useState<'closed' | 'new' | InsurancePolicy>('closed');
  const [form, setForm] = useState(EMPTY_INSURANCE_FORM);
  const [saving, setSaving] = useState(false);

  const active = policies.filter(p => p.isActive);
  const totalAnnual = active.reduce((s, p) => {
    const m = p.premiumFrequency === 'ANNUAL' ? 1 : p.premiumFrequency === 'SEMI_ANNUAL' ? 2 : 12;
    return s + Number(p.premiumAmount) * m;
  }, 0);

  function openNew() {
    setForm(EMPTY_INSURANCE_FORM);
    setFormMode('new');
  }

  function openEdit(p: InsurancePolicy) {
    setForm({
      carrier: p.carrier, policyNumber: p.policyNumber ?? '', policyType: p.policyType,
      premiumAmount: String(p.premiumAmount), premiumFrequency: p.premiumFrequency,
      effectiveDate: p.effectiveDate?.slice(0, 10) ?? '', expirationDate: p.expirationDate?.slice(0, 10) ?? '',
      notes: p.notes ?? '', isActive: p.isActive,
    });
    setFormMode(p);
  }

  async function save() {
    if (!form.carrier || !form.premiumAmount) return;
    setSaving(true);
    try {
      const payload = {
        propertyId,
        carrier: form.carrier,
        policyNumber: form.policyNumber || undefined,
        policyType: form.policyType as any,
        premiumAmount: parseFloat(form.premiumAmount),
        premiumFrequency: form.premiumFrequency as any,
        effectiveDate: form.effectiveDate || undefined,
        expirationDate: form.expirationDate || undefined,
        notes: form.notes || undefined,
        isPersonal: false,
        isActive: form.isActive,
      };
      if (formMode !== 'new' && formMode !== 'closed') {
        await updateInsurancePolicy(formMode.id, payload);
      } else {
        await createInsurancePolicy(payload);
      }
      const updated = await getInsurancePolicies({ propertyId });
      setPolicies(updated);
      setFormMode('closed');
    } finally { setSaving(false); }
  }

  async function remove() {
    if (formMode === 'new' || formMode === 'closed') return;
    if (!confirm('Delete this policy?')) return;
    await deleteInsurancePolicy(formMode.id);
    setPolicies(policies.filter(p => p.id !== formMode.id));
    setFormMode('closed');
  }

  const daysUntilExpiry = (d?: string) => {
    if (!d) return null;
    return Math.ceil((new Date(d).getTime() - Date.now()) / 86400000);
  };

  const isEditing = formMode !== 'new' && formMode !== 'closed';
  const isLinked = isEditing && !!(formMode as InsurancePolicy).utilityAccountId;

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <p className="text-xs text-gray-500">Total annual premium: <span className="text-white font-medium">{money(totalAnnual)}</span></p>
        <button onClick={() => formMode === 'closed' ? openNew() : setFormMode('closed')} className="btn text-xs">+ Add policy</button>
      </div>

      {formMode !== 'closed' && (
        <div className="card p-4 mb-4 grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="col-span-4 text-xs font-medium text-gray-400 mb-1">{isEditing ? 'Edit policy' : 'New policy'}</div>
          {isLinked && (
            <p className="col-span-4 text-xs text-amber-400/80 bg-amber-500/5 border border-amber-500/20 rounded-lg px-3 py-2 -mt-1 mb-1">
              This policy is linked to a utility account. Carrier name and active status are controlled from Utilities — edit them there. Premium, dates, and notes are still yours to manage here.
            </p>
          )}
          <input
            placeholder="Carrier *" value={form.carrier} disabled={isLinked}
            onChange={e => setForm(f => ({ ...f, carrier: e.target.value }))}
            className="input-dark text-sm col-span-2 disabled:opacity-50 disabled:cursor-not-allowed"
          />
          <input placeholder="Policy number" value={form.policyNumber} onChange={e => setForm(f => ({ ...f, policyNumber: e.target.value }))} className="input-dark text-sm" />
          <select value={form.policyType} onChange={e => setForm(f => ({ ...f, policyType: e.target.value }))} className="input-dark text-sm">
            {['PROPERTY','LIABILITY','FLOOD','UMBRELLA','OTHER'].map(t => <option key={t} value={t}>{t}</option>)}
          </select>
          <input type="number" placeholder="Premium amount *" value={form.premiumAmount} onChange={e => setForm(f => ({ ...f, premiumAmount: e.target.value }))} className="input-dark text-sm" />
          <select value={form.premiumFrequency} onChange={e => setForm(f => ({ ...f, premiumFrequency: e.target.value }))} className="input-dark text-sm">
            <option value="ANNUAL">Annual</option>
            <option value="SEMI_ANNUAL">Semi-annual</option>
            <option value="MONTHLY">Monthly</option>
          </select>
          <input type="date" placeholder="Effective" value={form.effectiveDate} onChange={e => setForm(f => ({ ...f, effectiveDate: e.target.value }))} className="input-dark text-sm" />
          <input type="date" placeholder="Expiration" value={form.expirationDate} onChange={e => setForm(f => ({ ...f, expirationDate: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-sm col-span-2" />
          <label className={`flex items-center gap-2 text-xs text-gray-400 ${isLinked ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}>
            <input type="checkbox" checked={form.isActive} disabled={isLinked} onChange={e => setForm(f => ({ ...f, isActive: e.target.checked }))} />
            Active
          </label>
          <div className="col-span-4 flex gap-2 justify-end">
            {isEditing && <button onClick={remove} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}
            <button onClick={() => setFormMode('closed')} className="btn text-xs">Cancel</button>
            <button onClick={save} disabled={saving || !form.carrier || !form.premiumAmount} className="btn btn-primary text-xs">{saving ? '…' : 'Save'}</button>
          </div>
        </div>
      )}

      {policies.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">No insurance policies recorded</div>
      ) : (
        <div className="space-y-3">
          {[...policies].sort((a, b) => (a.isActive === b.isActive ? 0 : a.isActive ? -1 : 1)).map(p => {
            const days = daysUntilExpiry(p.expirationDate);
            const urgent = days !== null && days <= 30 && days >= 0;
            return (
              <div key={p.id} onClick={() => openEdit(p)} className="card p-4 cursor-pointer hover:bg-white/[0.02]">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-sm font-semibold text-white flex items-center gap-1.5">
                      {p.carrier}
                      {p.utilityAccountId && (
                        <span className="text-xs px-1.5 py-0.5 rounded-full text-amber-400 border border-amber-500/20 bg-amber-500/10" title="Synced from a utility account — carrier name and active status are managed there">
                          Linked
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-gray-500">{p.policyType} · {p.policyNumber || 'No policy #'}</p>
                  </div>
                  <div className="text-right">
                    <p className="text-sm font-semibold text-white">{money(Number(p.premiumAmount))}/{p.premiumFrequency === 'ANNUAL' ? 'yr' : p.premiumFrequency === 'MONTHLY' ? 'mo' : '6mo'}</p>
                    {p.expirationDate && (
                      <p className={`text-xs ${urgent ? 'text-red-400' : 'text-gray-500'}`}>
                        Expires {fmtDate(p.expirationDate)}{urgent ? ` (${days}d!)` : ''}
                      </p>
                    )}
                  </div>
                </div>
                <div className="flex gap-2 mt-2">
                  <span className={`pill ${p.isActive ? 'pill-green' : 'pill-gray'}`}>{p.isActive ? 'Active' : 'Inactive'}</span>
                  {p.effectiveDate && <span className="text-xs text-gray-500">Effective {fmtDate(p.effectiveDate)}</span>}
                </div>
                {p.notes && <p className="text-xs text-gray-500 mt-1.5">{p.notes}</p>}
              </div>
            );
          })}
        </div>
      )}
      <ScannedDocuments propertyId={propertyId} category="INSURANCE" />
    </div>
  );
}

// ─── Maintenance ───────────────────────────────────────────────────────────────

const EMPTY_IMPROVEMENT_FORM = { description: '', category: '', cost: '', contractor: '', startDate: '', completionDate: '', notes: '' };

function MaintenanceTab({ propertyId, items, setItems }: {
  propertyId: string; items: Improvement[]; setItems: (i: Improvement[]) => void;
}) {
  const [formMode, setFormMode] = useState<'closed' | 'new' | Improvement>('closed');
  const [form, setForm] = useState(EMPTY_IMPROVEMENT_FORM);
  const [saving, setSaving] = useState(false);
  const [filterCat, setFilterCat] = useState('');

  const cats = [...new Set(items.map(i => i.category).filter(Boolean))] as string[];
  const filtered = [...items]
    .filter(i => !filterCat || i.category === filterCat)
    .sort((a, b) => (b.startDate ?? '').localeCompare(a.startDate ?? ''));
  const total = filtered.reduce((s, i) => s + Number(i.cost), 0);

  function openNew() {
    setForm(EMPTY_IMPROVEMENT_FORM);
    setFormMode('new');
  }

  function openEdit(i: Improvement) {
    setForm({
      description: i.description, category: i.category ?? '', cost: String(i.cost),
      contractor: i.contractor ?? '', startDate: i.startDate?.slice(0, 10) ?? '',
      completionDate: i.completionDate?.slice(0, 10) ?? '', notes: i.notes ?? '',
    });
    setFormMode(i);
  }

  async function save() {
    if (!form.description || !form.cost) return;
    setSaving(true);
    try {
      const payload = {
        propertyId,
        description: form.description,
        category: form.category || undefined,
        cost: parseFloat(form.cost),
        contractor: form.contractor || undefined,
        startDate: form.startDate || undefined,
        completionDate: form.completionDate || undefined,
        notes: form.notes || undefined,
      };
      if (formMode !== 'new' && formMode !== 'closed') {
        await updateImprovement(formMode.id, payload);
      } else {
        await createImprovement(payload);
      }
      const updated = await getImprovements({ propertyId });
      setItems(updated);
      setFormMode('closed');
    } finally { setSaving(false); }
  }

  async function remove() {
    if (formMode === 'new' || formMode === 'closed') return;
    if (!confirm('Delete this maintenance record?')) return;
    await deleteImprovement(formMode.id);
    setItems(items.filter(i => i.id !== formMode.id));
    setFormMode('closed');
  }

  const COMMON_CATS = ['Plumbing', 'Electrical', 'HVAC', 'Roofing', 'Flooring', 'Paint', 'Appliances', 'Landscaping', 'General', 'Capital'];
  const isEditing = formMode !== 'new' && formMode !== 'closed';

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <div className="flex gap-2 items-center">
          <select value={filterCat} onChange={e => setFilterCat(e.target.value)} className="input-dark text-sm">
            <option value="">All types</option>
            {cats.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <span className="text-xs text-gray-500">Total: <span className="text-white font-medium">{money(total)}</span></span>
        </div>
        <button onClick={() => formMode === 'closed' ? openNew() : setFormMode('closed')} className="btn text-xs">+ Add work</button>
      </div>

      {formMode !== 'closed' && (
        <div className="card p-4 mb-4 grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="col-span-4 text-xs font-medium text-gray-400 mb-1">{isEditing ? 'Edit maintenance / improvement' : 'New maintenance / improvement'}</div>
          <input placeholder="Description *" value={form.description} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} className="input-dark text-sm col-span-2" />
          <select value={form.category} onChange={e => setForm(f => ({ ...f, category: e.target.value }))} className="input-dark text-sm">
            <option value="">Category</option>
            {COMMON_CATS.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <input type="number" placeholder="Cost *" value={form.cost} onChange={e => setForm(f => ({ ...f, cost: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Contractor" value={form.contractor} onChange={e => setForm(f => ({ ...f, contractor: e.target.value }))} className="input-dark text-sm col-span-2" />
          <input type="date" placeholder="Start date" value={form.startDate} onChange={e => setForm(f => ({ ...f, startDate: e.target.value }))} className="input-dark text-sm" />
          <input type="date" placeholder="Completion" value={form.completionDate} onChange={e => setForm(f => ({ ...f, completionDate: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-sm col-span-2" />
          <div className="col-span-2 flex gap-2 justify-end">
            {isEditing && <button onClick={remove} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}
            <button onClick={() => setFormMode('closed')} className="btn text-xs">Cancel</button>
            <button onClick={save} disabled={saving || !form.description || !form.cost} className="btn btn-primary text-xs">{saving ? '…' : 'Save'}</button>
          </div>
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">No maintenance records</div>
      ) : (
        <div className="space-y-2">
          {filtered.map(item => (
            <div key={item.id} onClick={() => openEdit(item)} className="card p-4 cursor-pointer hover:bg-white/[0.02]">
              <div className="flex items-start justify-between">
                <div>
                  <p className="text-sm font-medium text-white">{item.description}</p>
                  <p className="text-xs text-gray-500 mt-0.5">
                    {[item.category, item.contractor ? `by ${item.contractor}` : null].filter(Boolean).join(' · ')}
                  </p>
                  {(item.startDate || item.completionDate) && (
                    <p className="text-xs text-gray-500">
                      {item.startDate ? fmtDate(item.startDate) : '?'} → {item.completionDate ? fmtDate(item.completionDate) : 'In progress'}
                    </p>
                  )}
                  {item.notes && <p className="text-xs text-gray-600 mt-1">{item.notes}</p>}
                </div>
                <p className="text-sm font-semibold text-white flex-shrink-0 ml-4">{money(Number(item.cost))}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ─── Tax ───────────────────────────────────────────────────────────────────────

const EMPTY_TAX_FORM = { taxYear: new Date().getFullYear().toString(), assessedValue: '', annualTaxAmount: '', installment1Due: '', installment2Due: '', installment1Paid: '', installment2Paid: '', status: 'UNPAID', notes: '' };

function TaxTab({ propertyId, taxes, setTaxes }: {
  propertyId: string; taxes: TaxAssessment[]; setTaxes: (t: TaxAssessment[]) => void;
}) {
  const [formMode, setFormMode] = useState<'closed' | 'new' | TaxAssessment>('closed');
  const [form, setForm] = useState(EMPTY_TAX_FORM);
  const [saving, setSaving] = useState(false);

  const sorted = [...taxes].sort((a, b) => b.taxYear.localeCompare(a.taxYear));

  function openNew() {
    setForm(EMPTY_TAX_FORM);
    setFormMode('new');
  }

  function openEdit(t: TaxAssessment) {
    setForm({
      taxYear: t.taxYear, assessedValue: t.assessedValue != null ? String(t.assessedValue) : '',
      annualTaxAmount: String(t.annualTaxAmount),
      installment1Due: t.installment1Due?.slice(0, 10) ?? '', installment2Due: t.installment2Due?.slice(0, 10) ?? '',
      installment1Paid: t.installment1Paid?.slice(0, 10) ?? '', installment2Paid: t.installment2Paid?.slice(0, 10) ?? '',
      status: t.status, notes: t.notes ?? '',
    });
    setFormMode(t);
  }

  async function save() {
    if (!form.annualTaxAmount) return;
    setSaving(true);
    try {
      const payload = {
        propertyId,
        taxYear: form.taxYear,
        assessedValue: form.assessedValue ? parseFloat(form.assessedValue) : undefined,
        annualTaxAmount: parseFloat(form.annualTaxAmount),
        installment1Due: form.installment1Due || undefined,
        installment2Due: form.installment2Due || undefined,
        installment1Paid: form.installment1Paid || undefined,
        installment2Paid: form.installment2Paid || undefined,
        notes: form.notes || undefined,
        status: form.status as any,
      };
      if (formMode !== 'new' && formMode !== 'closed') {
        await updateTaxAssessment(formMode.id, payload);
      } else {
        await createTaxAssessment(payload);
      }
      const updated = await getTaxAssessments({ propertyId });
      setTaxes(updated);
      setFormMode('closed');
    } finally { setSaving(false); }
  }

  async function remove() {
    if (formMode === 'new' || formMode === 'closed') return;
    if (!confirm('Delete this tax assessment?')) return;
    await deleteTaxAssessment(formMode.id);
    setTaxes(taxes.filter(t => t.id !== formMode.id));
    setFormMode('closed');
  }

  const statusColor: Record<string, string> = {
    PAID: 'pill-green', UNPAID: 'pill-red', PARTIALLY_PAID: 'pill-amber', DELINQUENT: 'pill-red',
  };
  const isEditing = formMode !== 'new' && formMode !== 'closed';

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <p className="text-xs text-gray-500">{taxes.length} assessment{taxes.length !== 1 ? 's' : ''}</p>
        <button onClick={() => formMode === 'closed' ? openNew() : setFormMode('closed')} className="btn text-xs">+ Add assessment</button>
      </div>

      {formMode !== 'closed' && (
        <div className="card p-4 mb-4 grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="col-span-4 text-xs font-medium text-gray-400 mb-1">{isEditing ? 'Edit tax assessment' : 'New tax assessment'}</div>
          <input placeholder="Tax year *" value={form.taxYear} onChange={e => setForm(f => ({ ...f, taxYear: e.target.value }))} className="input-dark text-sm" />
          <input type="number" placeholder="Annual tax *" value={form.annualTaxAmount} onChange={e => setForm(f => ({ ...f, annualTaxAmount: e.target.value }))} className="input-dark text-sm" />
          <input type="number" placeholder="Assessed value" value={form.assessedValue} onChange={e => setForm(f => ({ ...f, assessedValue: e.target.value }))} className="input-dark text-sm" />
          <select value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} className="input-dark text-sm">
            {['UNPAID', 'PARTIALLY_PAID', 'PAID', 'DELINQUENT'].map(s => <option key={s} value={s}>{s}</option>)}
          </select>
          <input type="date" placeholder="Install. 1 due" value={form.installment1Due} onChange={e => setForm(f => ({ ...f, installment1Due: e.target.value }))} className="input-dark text-sm" />
          <input type="date" placeholder="Install. 1 paid" value={form.installment1Paid} onChange={e => setForm(f => ({ ...f, installment1Paid: e.target.value }))} className="input-dark text-sm" />
          <input type="date" placeholder="Install. 2 due" value={form.installment2Due} onChange={e => setForm(f => ({ ...f, installment2Due: e.target.value }))} className="input-dark text-sm" />
          <input type="date" placeholder="Install. 2 paid" value={form.installment2Paid} onChange={e => setForm(f => ({ ...f, installment2Paid: e.target.value }))} className="input-dark text-sm" />
          <input placeholder="Notes" value={form.notes} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="input-dark text-sm col-span-4" />
          <div className="col-span-4 flex gap-2 justify-end">
            {isEditing && <button onClick={remove} className="text-xs text-red-400 hover:text-red-300 mr-auto">Delete</button>}
            <button onClick={() => setFormMode('closed')} className="btn text-xs">Cancel</button>
            <button onClick={save} disabled={saving || !form.annualTaxAmount} className="btn btn-primary text-xs">{saving ? '…' : 'Save'}</button>
          </div>
        </div>
      )}

      {sorted.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">No tax assessments recorded</div>
      ) : (
        <div className="space-y-3">
          {sorted.map(t => (
            <div key={t.id} onClick={() => openEdit(t)} className="card p-4 cursor-pointer hover:bg-white/[0.02]">
              <div className="flex items-start justify-between">
                <div>
                  <div className="flex items-center gap-2 mb-1">
                    <p className="text-sm font-semibold text-white">Tax year {t.taxYear}</p>
                    <span className={`pill ${statusColor[t.status] ?? 'pill-gray'}`}>{t.status}</span>
                  </div>
                  {t.assessedValue && <p className="text-xs text-gray-500">Assessed at {money(Number(t.assessedValue))}</p>}
                  <div className="text-xs text-gray-500 mt-1 space-y-0.5">
                    {t.installment1Due && <p>Installment 1: {fmtDate(t.installment1Due)}{t.installment1Paid ? ` · paid ${fmtDate(t.installment1Paid)}` : ''}</p>}
                    {t.installment2Due && <p>Installment 2: {fmtDate(t.installment2Due)}{t.installment2Paid ? ` · paid ${fmtDate(t.installment2Paid)}` : ''}</p>}
                  </div>
                  {t.notes && <p className="text-xs text-gray-600 mt-1">{t.notes}</p>}
                </div>
                <p className="text-base font-semibold text-white flex-shrink-0 ml-4">{money(Number(t.annualTaxAmount))}/yr</p>
              </div>
            </div>
          ))}
        </div>
      )}
      <ScannedDocuments propertyId={propertyId} category="TAX" />
    </div>
  );
}

// ─── Scanned documents (from the Scan page) ──────────────────────────────────

function ScannedDocuments({ propertyId, category }: { propertyId: string; category: DocumentCategory }) {
  const [docs, setDocs] = useState<Document[] | null>(null);

  useEffect(() => {
    getDocuments({ propertyId, category }).then(setDocs);
  }, [propertyId, category]);

  async function view(doc: Document) {
    await openFetched(() => getDocumentUrl(doc.id));
  }
  async function remove(doc: Document) {
    if (!confirm('Delete this scanned document?')) return;
    await deleteDocument(doc.id);
    setDocs(prev => (prev ?? []).filter(d => d.id !== doc.id));
  }

  if (!docs || docs.length === 0) return null;

  return (
    <div className="mt-6">
      <p className="text-xs text-gray-500 uppercase tracking-wide mb-2">Scanned documents</p>
      <div className="space-y-2">
        {docs.map(d => (
          <div key={d.id} className="card p-3 flex items-center justify-between">
            <div>
              <p className="text-sm text-white">{d.title}</p>
              <p className="text-xs text-gray-500">{fmtDate(d.createdAt)} · {d.pageCount} page{d.pageCount !== 1 ? 's' : ''}</p>
            </div>
            <div className="flex gap-3 flex-shrink-0">
              <button onClick={() => view(d)} className="text-xs text-amber-400 hover:text-amber-300">View</button>
              <button onClick={() => remove(d)} className="text-xs text-red-500 hover:text-red-400">Delete</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

const PROPERTY_DOC_CATEGORIES: DocumentCategory[] = [
  'INSURANCE', 'MAINTENANCE', 'TAX', 'EXPENSE_RECEIPT', 'UTILITY', 'LEGAL', 'HOA', 'LEASE', 'OTHER',
];

function DocumentsTab({ propertyId, documents, setDocuments }: {
  propertyId: string; documents: Document[]; setDocuments: (d: Document[]) => void;
}) {
  const [importCategory, setImportCategory] = useState<DocumentCategory>('INSURANCE');
  const [importing, setImporting] = useState(false);
  const [filterCategory, setFilterCategory] = useState<string>('');

  async function view(doc: Document) {
    await openFetched(() => getDocumentUrl(doc.id));
  }
  async function remove(doc: Document) {
    if (!confirm('Delete this document?')) return;
    await deleteDocument(doc.id);
    setDocuments(documents.filter(d => d.id !== doc.id));
  }

  async function handleImport(file: File) {
    setImporting(true);
    try {
      const base64: string = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve((reader.result as string).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const created = await confirmScannedDocument({
        fileData: base64,
        filename: file.name,
        propertyId,
        category: importCategory,
        title: file.name,
        pageCount: 1,
      });
      setDocuments([created, ...documents]);
    } catch (err: any) {
      const msg = err?.response?.status === 413
        ? 'That file is too large to upload. Try a smaller PDF or compress it.'
        : (err?.response?.data?.error || 'Upload failed. Please try again.');
      alert(msg);
    } finally { setImporting(false); }
  }

  const sorted = [...documents]
    .filter(d => !filterCategory || d.category === filterCategory)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return (
    <div>
      {/* Import bar */}
      <div className="card p-3 mb-4 flex items-center gap-2 flex-wrap">
        <span className="text-xs text-gray-400">Import a document:</span>
        <select value={importCategory} onChange={e => setImportCategory(e.target.value as DocumentCategory)} className="input-dark text-xs">
          {PROPERTY_DOC_CATEGORIES.map(c => <option key={c} value={c}>{DOCUMENT_CATEGORY_LABELS[c]}</option>)}
        </select>
        <label className="btn btn-primary text-xs cursor-pointer">
          {importing ? 'Uploading…' : '+ Import file'}
          <input type="file" accept="application/pdf,image/*" className="hidden" disabled={importing}
            onChange={e => { const f = e.target.files?.[0]; if (f) handleImport(f); e.target.value = ''; }} />
        </label>
        <DriveButton disabled={importing} onFiles={fs => handleImport(fs[0])} className="btn text-xs disabled:opacity-50" />
        <span className="text-xs text-gray-600">or scan from the <Link to="/scan" className="text-amber-400 hover:text-amber-300">Scan</Link> page</span>
        <select value={filterCategory} onChange={e => setFilterCategory(e.target.value)} className="input-dark text-xs ml-auto">
          <option value="">All categories</option>
          {PROPERTY_DOC_CATEGORIES.map(c => <option key={c} value={c}>{DOCUMENT_CATEGORY_LABELS[c]}</option>)}
        </select>
      </div>

      {sorted.length === 0 ? (
        <div className="text-center py-12 text-gray-500 text-sm">
          {filterCategory ? `No ${DOCUMENT_CATEGORY_LABELS[filterCategory as DocumentCategory]} documents.` : 'No documents yet — import one above.'}
        </div>
      ) : (
        <div className="space-y-2">
          {sorted.map(d => (
            <div key={d.id} className="card p-3 flex items-center justify-between">
              <div>
                <div className="flex items-center gap-2 mb-0.5">
                  <p className="text-sm font-semibold text-white">{d.title}</p>
                  <span className="pill pill-gray">{DOCUMENT_CATEGORY_LABELS[d.category]}</span>
                </div>
                <p className="text-xs text-gray-500">{fmtDate(d.createdAt)} · {d.pageCount} page{d.pageCount !== 1 ? 's' : ''}</p>
                {d.notes && <p className="text-xs text-gray-600 mt-1">{d.notes}</p>}
              </div>
              <div className="flex gap-3 flex-shrink-0">
                <button onClick={() => view(d)} className="text-xs text-amber-400 hover:text-amber-300">View</button>
                <button onClick={() => remove(d)} className="text-xs text-red-500 hover:text-red-400">Delete</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Utility reimbursement: which bills a payment covers ───────────────────────
// Invoices first, each with its lines and what is still owed on them; then
// the property's bills that are on no invoice (the lease's reimbursement
// accounts and shares when it has them). Ticking an invoice puts its unpaid
// lines on the payment; ticking a bill puts what is owed on it, up to what is
// left of the payment. Amounts can be typed over.
function ReimbursementPicker({ bills, amount, alloc, onChange, onAuto }: {
  bills: ReimbursableBills | undefined;
  amount: number;
  alloc: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  onAuto: () => void;
}) {
  const [showPaid, setShowPaid] = useState(false);
  const [showLoose, setShowLoose] = useState(false);
  if (!bills) return <p className="w-full text-xs text-gray-500">Loading the property's utility bills…</p>;
  const { invoices, items } = bills;
  if (items.length === 0) {
    return <p className="w-full text-xs text-gray-500">No invoices or utility bills in the last 12 months to match it to. It will be logged without a bill.</p>;
  }
  const allocated = Object.values(alloc).reduce((s, v) => s + (parseFloat(v) || 0), 0);
  const left = Math.round((amount - allocated) * 100) / 100;
  const fmt = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const visible = (i: ReimbursableItem) => showPaid || i.outstanding > 0 || !!alloc[i.key];
  const loose = items.filter(i => !i.invoiceId);
  const looseOpen = showLoose || invoices.length === 0 || loose.some(i => alloc[i.key]);

  const fill = (list: ReimbursableItem[], next: Record<string, string>) => {
    let room = Math.max(0, Math.round((amount - Object.values(next).reduce((s, v) => s + (parseFloat(v) || 0), 0)) * 100) / 100);
    for (const i of [...list].filter(x => x.outstanding > 0 && !next[x.key]).sort((a, b) => a.periodDate.localeCompare(b.periodDate))) {
      const take = amount > 0 ? Math.min(room, i.outstanding) : i.outstanding;
      if (amount > 0 && take <= 0) break;
      next[i.key] = take.toFixed(2);
      room = Math.round((room - take) * 100) / 100;
    }
    return next;
  };

  const row = (i: ReimbursableItem, indent: boolean) => {
    const on = !!alloc[i.key];
    return (
      <div key={i.key} className={`flex items-center gap-2 text-xs ${indent ? 'pl-5' : ''}`}>
        <input type="checkbox" checked={on} onChange={e => {
          const next = { ...alloc };
          if (e.target.checked) fill([i], next); else delete next[i.key];
          if (e.target.checked && !next[i.key]) next[i.key] = (i.outstanding || i.owed).toFixed(2);
          onChange(next);
        }} />
        <span className="text-gray-300 w-20 shrink-0">{fmtDateSafe(i.periodDate, 'MMM yyyy')}</span>
        <span className="text-gray-300 min-w-0 truncate flex-1" title={i.period}>{i.label}</span>
        <span className="text-gray-500 shrink-0 text-right" title={i.period}>
          {i.sharePercent != null ? `${i.sharePercent}% of ${fmt(i.billAmount)} = ` : ''}{fmt(i.owed)}
          {i.paid > 0 && <span className="text-emerald-500/80"> · {i.outstanding <= 0 ? 'reimbursed' : `${fmt(i.paid)} paid`}</span>}
        </span>
        <input type="number" step="0.01" value={alloc[i.key] ?? ''} placeholder="0.00" disabled={!on}
          onChange={e => onChange({ ...alloc, [i.key]: e.target.value })}
          className="input-dark text-xs w-24 disabled:opacity-30" />
      </div>
    );
  };

  return (
    <div className="w-full mt-1 rounded-lg p-2" style={{ border: '1px solid rgba(255,255,255,0.07)' }}>
      <div className="flex items-center gap-3 mb-1.5 text-xs">
        <span className="text-gray-300">What does it pay?</span>
        <span className={left < -0.005 ? 'text-red-400' : left > 0.005 ? 'text-amber-400' : 'text-emerald-400'}>
          {left < -0.005 ? `${fmt(-left)} more than paid` : left > 0.005 ? `${fmt(left)} not matched yet` : amount > 0 ? 'all matched' : ''}
        </span>
        <button className="text-amber-400 hover:text-amber-300 ml-auto" onClick={onAuto} title="Oldest invoice first, then other bills">Match oldest first</button>
        <label className="text-gray-500 flex items-center gap-1 cursor-pointer">
          <input type="checkbox" checked={showPaid} onChange={e => setShowPaid(e.target.checked)} /> show paid
        </label>
      </div>
      <div className="max-h-72 overflow-y-auto space-y-1">
        {invoices.filter(inv => showPaid || inv.outstanding > 0.005 || items.some(i => i.invoiceId === inv.id && alloc[i.key])).map(inv => {
          const lines = items.filter(i => i.invoiceId === inv.id);
          const open = lines.filter(i => i.outstanding > 0);
          const allOn = open.length > 0 && open.every(i => alloc[i.key]);
          return (
            <div key={inv.id} className="rounded-md p-1.5" style={{ background: 'rgba(255,255,255,0.03)' }}>
              <div className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={allOn} disabled={open.length === 0} onChange={e => {
                  const next = { ...alloc };
                  if (e.target.checked) fill(open, next); else for (const i of lines) delete next[i.key];
                  onChange(next);
                }} />
                <span className="text-white font-medium">Invoice {fmtDateSafe(inv.periodStart, 'MMM d')} – {fmtDateSafe(inv.periodEnd, 'MMM d, yyyy')}</span>
                <span className="text-gray-500">{fmt(inv.total)}</span>
                <span className={`ml-auto ${inv.outstanding > 0.005 ? 'text-amber-400' : 'text-emerald-400'}`}>
                  {inv.outstanding > 0.005 ? `${fmt(inv.outstanding)} left` : 'paid'}
                </span>
              </div>
              <div className="mt-1 space-y-1">{lines.filter(visible).map(i => row(i, true))}</div>
            </div>
          );
        })}
        {loose.length > 0 && (
          invoices.length > 0 && !looseOpen ? (
            <button className="text-xs text-gray-500 hover:text-gray-300" onClick={() => setShowLoose(true)}>
              ▸ Bills not on an invoice ({loose.filter(i => i.outstanding > 0).length})
            </button>
          ) : (
            <div className="space-y-1">
              {invoices.length > 0 && <p className="text-xs text-gray-500 pt-1">Bills not on an invoice</p>}
              {loose.filter(visible).map(i => row(i, false))}
            </div>
          )
        )}
      </div>
    </div>
  );
}
