import axios from 'axios';
import { toast } from '../lib/toast';
import { markLoad, markFirstAsked } from '../lib/loadTiming';
import { dataChanged, readGeneration } from '../lib/dataChanged';
import { filterParams, type TimelineFilter, type TimelineItem } from '../lib/timeline';

let lastLimitNotice = 0;
const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  withCredentials: true,
});

// The app's first requests can go out before Clerk has finished starting,
// with no token at all. Wait for it (briefly) so they are signed.
async function clerkReady(): Promise<any> {
  // @ts-ignore — Clerk is loaded globally via ClerkProvider
  const C = () => window.Clerk;
  for (let i = 0; i < 50 && !C()?.loaded; i++) await new Promise(r => setTimeout(r, 100));
  return C();
}

api.interceptors.request.use(async (config) => {
  try {
    const clerk = await clerkReady();
    const token = await clerk?.session?.getToken();
    if (token) config.headers.Authorization = `Bearer ${token}`;
  } catch { /* no-op */ }
  // How long opening the app took, step by step (lib/loadTiming.ts, the Speed check).
  markLoad('signedIn'); markFirstAsked();
  return config;
});

// A 401 is usually a session token that went stale while the app sat in the
// background: get a fresh one and try once more. Only when there is no
// session at all does the owner need to sign in again.
// Writes that change nothing the app shows: a draft drawn, a file read before it is saved, the app's own telemetry.
const NOT_A_CHANGE = /^\/?(telemetry|speed)|\/preview\b|[?&]preview=|\/(read|plan)$|\/ai\/agent\b|\/audit-requests/;

api.interceptors.response.use(
  res => {
    markLoad('firstAnswer');
    // A save, payment or delete went through: what is on screen elsewhere loads again (lib/dataChanged.ts).
    const method = (res.config.method ?? 'get').toLowerCase();
    if (method !== 'get' && method !== 'head' && !NOT_A_CHANGE.test(String(res.config.url ?? ''))) dataChanged();
    return res;
  },
  async err => {
    const cfg = err.config as (typeof err.config & { _retried?: boolean }) | undefined;
    if (err.response?.status === 429) {
      const seconds = Math.max(1, Math.ceil(Number(err.response.headers?.['retry-after']) || 60));
      const message = 'Too many requests. Try again in ' + seconds + ' seconds.';
      err.message = message;
      if (Date.now() - lastLimitNotice > 10_000) {
        lastLimitNotice = Date.now();
        toast(message, 'error');
      }
      // Never replay a payment or any other write automatically.
    }
    if (err.response?.status === 401 && cfg && !cfg._retried) {
      cfg._retried = true;
      // Only a session that is really gone sends the owner to sign in. A token
      // refresh that failed (the network dropped, the phone woke from sleep)
      // used to land here too and read as being logged out.
      let signedOut = false;
      try {
        const clerk = await clerkReady();
        if (clerk && !clerk.session) signedOut = true;
        const token = await clerk?.session?.getToken({ skipCache: true });
        if (token) {
          cfg.headers = { ...(cfg.headers ?? {}), Authorization: `Bearer ${token}` } as any;
          return api.request(cfg);
        }
      } catch { /* a failed refresh is not a sign-out */ }
      if (signedOut && !window.location.pathname.startsWith('/sign-in')) window.location.href = '/sign-in';
    }
    // A plan limit or a lapsed plan: say so where it happened.
    if (err.response?.status === 402) toast(err.response.data?.error ?? 'Choose a plan to continue.', 'error');
    // A tenant's sign-in opened an owner page: their place is the tenant portal.
    if (err.response?.status === 403 && err.response.data?.code === 'TENANT' && !window.location.pathname.startsWith('/portal')) {
      window.location.href = '/portal';
      return new Promise(() => {}); // the page is going away; nothing should toast meanwhile
    }
    // A page that could not load something says so, wherever it happens;
    // saves and deletes report their own errors where they were made.
    const method = (err.config?.method ?? 'get').toLowerCase();
    // Only real failures: a 4xx is an answer the page itself handles (a
    // deleted record, a bad link), not something that "didn't load".
    const status = err.response?.status;
    // A search dropped because more was typed (an aborted request) is not a failure.
    if (method === 'get' && !axios.isCancel(err) && (!status || status >= 500) && !String(err.config?.url ?? '').startsWith('/telemetry')) {
      toast(err.response ? "Something didn't load. Pull down or reopen the page to try again." : "You're offline or the server didn't answer. Try again in a moment.", 'error');
    }
    return Promise.reject(err);
  }
);

export default api;

import type {
  Property, UtilityAccount, Statement, StatementSummaryRow, Payment, AIInsight, DashboardSummary,
  Unit, Tenant, LeaseTenant, Lease, LeaseDeposit, RentPayment, RentNotice, RentChange, ScheduledRentIncrease, LeaseUtilityCharge, Expense, Loan, LoanComponent, LoanPayment,
  InsurancePolicy, TaxAssessment, TaxDefault, TaxCalendarInfo, TaxTimeline, Improvement, LegalMatter, PropertyPnL, MonthlyPnL,
  ComplianceItem, DevelopmentProject, ProjectTransfer,
  BankAccount, PendingOutflow, PendingOutflowKind, PayPlan, OtherIncome, BudgetSummary, RentReceived, DelinquencyTenant, BudgetForecast, IndexRate,
  ReconciliationProfile, ReconciliationStatement, ReconciliationLineItem,
  Document, DocumentClassification, DocumentMatch, DocumentCategory,
  IncomingTransaction, IncomingTransactionStatus, OutgoingTransaction, UtilityCandidate,
  TurnoverReport, LeasePaymentAlias, LegalEvent, LegalFee, LegalSummary,
} from '../types';

// Dashboard
// Memory only. Invalidation happens before the debounced refresh in every tab.
function sessionKey(): string | undefined {
  return (window as any).Clerk?.session?.id;
}
type Snapshot<T> = { session: string; generation: number; at: number; value: T };
function valid<T>(entry: Snapshot<T> | undefined, ttl: number): T | undefined {
  return entry && entry.session === sessionKey() && entry.generation === readGeneration()
    && Date.now() - entry.at < ttl ? entry.value : undefined;
}
let summaryCache: Snapshot<DashboardSummary> | undefined;
let pendingSummary: Snapshot<Promise<DashboardSummary>> | undefined;
export const previousOverview = () => valid(summaryCache, 60_000);
// ─── A bank deposit of several checks, read from the bank's deposit details page (routes/deposits.ts) ──
export interface DepositDraftCheck {
  index: number; amount: number; payer: string | null; payTo: string | null; checkNumber: string | null; memo: string | null; checkDate: string | null;
  leaseId: string | null; tenant: string | null; place: string | null; matchedBy: 'name' | 'close' | 'amount' | null;
  month: string | null; rentDue: number; utilitiesOwed: number; rent: number; utilities: number; alreadyLogged: string | null; include: boolean;
}
export interface DepositDraft {
  bank: string | null; accountLast4: string | null; postDate: string | null; total: number | null; checkCount: number | null;
  bankAccountId: string | null; checksSum: number; problems: string[]; recorded: { at: string; key: string } | null; checks: DepositDraftCheck[];
}
export const readDeposit = (files: { fileData: string; filename: string }[]) =>
  api.post<DepositDraft>('/deposits/read', { files }, { timeout: 180_000 }).then(r => r.data);
/** An insurance account lined up with the insurer's installments and payments pages (backend services/insurerLedger.ts). */
export interface InsurerLedgerRead {
  policyNumber: string | null;
  installments: { label: string; date: string; amount: number }[];
  fees: { label: string; date: string; amount: number }[];
  payments: { date: string; amount: number; status: string | null }[];
}
export interface InsurerLineUpPlan {
  bills: { key: string; label: string; invoiceDate: string; dueDate: string; installment: number; fees: { label: string; amount: number }[]; installmentFee: number; charge: number; carried: number; total: number; statementId: string | null; onFile: { statementDate: string; amountDue: number | null; carried: number | null; total: number | null } | null }[];
  removeBills: { statementId: string; statementDate: string; amountDue: number | null; payments: number }[];
  /** onFile: the payment as Sollux has it, when its date or amount differs from the records' (Apply corrects it);
   *  keptAsFee: what it had above the records', kept on it as a processing fee. */
  payments: { date: string; amount: number; status: string | null; paymentId: string | null; onFile: { date: string; amount: number } | null; keptAsFee: number | null; feeOnFile: number | null }[];
  removePayments: { paymentId: string; date: string; amount: number }[];
  /** owedWithoutFee: what the records leave owed before the installment fee the owner entered. */
  totals: { billed: number; paid: number; owed: number; owedWithoutFee: number; onFileBilled: number; onFilePaid: number };
  installmentFee: number;
}
export const readInsurerRecords = (accountId: string, files: { fileData: string; filename: string }[], installmentFee: number) =>
  api.post<{ read: InsurerLedgerRead; plan: InsurerLineUpPlan }>(`/utilities/${accountId}/insurer-records/read`, { files, installmentFee }, { timeout: 180_000 }).then(r => r.data);
export const planInsurerRecords = (accountId: string, read: InsurerLedgerRead, installmentFee: number) =>
  api.post<{ plan: InsurerLineUpPlan }>(`/utilities/${accountId}/insurer-records/plan`, { read, installmentFee }).then(r => r.data.plan);
export const applyInsurerRecords = (accountId: string, read: InsurerLedgerRead, installmentFee: number) =>
  api.post<{ updated: number; added: number; removed: number; paymentsAdded: number; paymentsRemoved: number }>(`/utilities/${accountId}/insurer-records/apply`, { read, installmentFee }, { timeout: 120_000 }).then(r => r.data);
/** The provider's account activity, read (backend lib/providerActivity.ts). */
export interface ProviderActivityRead {
  charges: { date: string; description: string; amount: number | null; balance: number }[];
  payments: { date: string; amount: number; description?: string | null; reference?: string | null; credit?: boolean }[];
}
export interface ProviderActivityFinding {
  kind: 'misapplied' | 'fee_after' | 'not_credited' | 'not_logged' | 'gap';
  text: string;
  amount: number;
  payment?: { date: string; amount: number; confirmation: string | null; id?: string };
  charge?: { date: string; description: string; balance: number };
  wentTo?: { date: string; description: string; balance: number; amount: number | null };
}
/** The provider's account activity page read and set against the account (services/providerActivity.ts): a payment on
 *  the wrong charge or not credited also alerts the owner and adds a to-do (`alerted`: how many were new). */
export const checkProviderActivity = (accountId: string, body: { files: { fileData: string; filename: string }[]; text?: string; owedNow?: number | null }) =>
  api.post<{ activity: ProviderActivityRead; findings: ProviderActivityFinding[]; providerOpen: number; message: string | null; alerted: number; bills: number; payments: number }>(
    `/utilities/${accountId}/provider-activity`, body, { timeout: 180_000 }).then(r => r.data);
export const recordDeposit = (body: { bankAccountId: string; postDate: string; total: number; checks: { leaseId: string; amount: number; month: string; rent: number; utilities: number; payer?: string | null; checkNumber?: string | null; memo?: string | null }[] }) =>
  api.post<{ key: string; rent: number; utilities: number; checks: number }>('/deposits/record', body, { timeout: 120_000 }).then(r => r.data);
export const undoDeposit = (key: string) => api.post<{ removed: number }>('/deposits/undo', { key }).then(r => r.data);
/** A check deposit the bank feed showed (its total only) and the tenants whose checks make it, if one set does. */
export interface DepositPick { leaseId: string; tenant: string | null; place: string | null; amount: number; rent: number; utilities: number; month: string; kind: 'OWED' | 'OWED_WITH_UTILITIES' | 'SAME_AS_LAST' }
export interface WaitingDeposit {
  id: string; date: string; total: number; name: string; bankAccountId: string | null; account: string | null; note: string | null;
  answer: { status: 'ONE' | 'SEVERAL' | 'NONE' | 'TOO_BIG'; among: 'check-payers' | 'all' | null; alsoFits: boolean; sure: boolean; picks: DepositPick[]; alreadyLogged: string[] };
}
export interface LoggedDeposit { id: string; date: string; total: number; account: string | null; note: string | null; key: string | null }
export const getWaitingDeposits = () => api.get<{ waiting: WaitingDeposit[]; logged: LoggedDeposit[] }>('/deposits/waiting', { timeout: 120_000 }).then(r => r.data);
export const scanWaitingDeposits = () => api.post<{ found: number; waiting: WaitingDeposit[]; logged: LoggedDeposit[] }>('/deposits/waiting/scan', {}, { timeout: 120_000 }).then(r => r.data);
export const recordWaitingDeposit = (id: string, checks: { leaseId: string; amount: number; month: string; rent: number; utilities: number }[]) =>
  api.post<{ key: string; rent: number; utilities: number; checks: number }>(`/deposits/waiting/${id}/record`, { checks }).then(r => r.data);
export const ignoreWaitingDeposit = (id: string) => api.post(`/deposits/waiting/${id}/ignore`, {}).then(r => r.data);

/** Settings → Account → Speed check (routes/speed.ts). The database's region shows to the person who runs Sollux only. */
export interface SpeedCheckResult {
  runtime?: {
    active: number; completed: number; p50Ms: number | null; p95Ms: number | null;
    serverErrors: number; aborted: number; rssMiB: number;
  };
  server: { startedAt: string; upSeconds: number; commit: string | null };
  database: { tripMs: number; bestMs: number; firstTripMs: number; region?: string | null; pooled?: boolean; provider?: string | null };
  /** The worker's pings that keep the server awake (services/apiAwake.ts); absent from an older server. */
  keptAwake?: { lastPing: string | null; lastOk: string | null; lastMs: number | null; outages: { from: string; to: string | null; status: string; pings: number }[] };
  signInMs: number; summaryMs: number; serverMs: number;
}
export const getSpeedCheck = () => api.get<SpeedCheckResult>('/speed').then(r => r.data);
export const getDashboardSummary = () => {
  const cached = valid(summaryCache, 10_000);
  if (cached) return Promise.resolve(cached);
  const pending = valid(pendingSummary, 45_000);
  if (pending) return pending;
  const session = sessionKey();
  const generation = readGeneration();
  const value: Promise<DashboardSummary> = api.get<DashboardSummary>('/dashboard/summary', { timeout: 45_000 })
    .then(r => {
      if (session && session === sessionKey() && generation === readGeneration() && pendingSummary?.value === value)
        summaryCache = { session, generation, at: Date.now(), value: r.data };
      return r.data;
    }).finally(() => { if (pendingSummary?.value === value) pendingSummary = undefined; });
  if (session) pendingSummary = { session, generation, at: Date.now(), value };
  return value;
};
export const getRecentActivity = () =>
  api.get('/dashboard/recent-activity').then(r => r.data);
/** Everything waiting on the owner, in one list (services/needsYou.ts). */
export interface NeedsYouSection { key: string; title: string; hint: string; count: number; items: { title: string; detail?: string; to: string }[] }
/** The setup checklist, read live from the account (services/setupChecklist.ts). */
export interface SetupItem { key: string; title: string; state: 'done' | 'todo' | 'warn' | 'optional'; detail: string; to?: string; action?: string }
export const getSetupChecklist = () => api.get<{ done: number; total: number; items: SetupItem[] }>('/dashboard/setup').then(r => r.data);
export const getNeedsYou = () => api.get<{ total: number; sections: NeedsYouSection[] }>('/dashboard/needs-you').then(r => r.data);

// Properties
export const getProperties = () =>
  api.get<Property[]>('/properties').then(r => r.data);
// ─── Property report (backend services/propertyReport.ts) ───
export interface MoneyRange { low: number; high: number }
export interface TaxYearRow { taxYear: string; startYear: number; assessedValue: number | null; landValue: number | null; improvementValue: number | null; annualTax: number; ratePct: number | null; specials: number; taxChangePct: number | null; assessedChangePct: number | null; status: string | null; balanceOwed: number | null }
export interface PropertyFacts {
  property: { name: string; address: string; city: string; county: string | null; state: string; zip: string; type: string; apn: string | null; lotSqft: number | null; acquired: string | null; purchasePrice: number | null; estimatedValue: number | null; landValue: number | null; valuedOn: string | null };
  units: { label: string; bedrooms: number | null; bathrooms: number | null; sqft: number | null; rent: number | null; lease: string | null; leaseEnds: string | null; arrears: number; vacant: boolean; nextIncrease: string | null }[];
  lastTwelveMonths: { from: string; to: string; rentScheduled: number; rentCollected: number; operatingCosts: number; insurance: number; propertyTax: number; noi: number; debtService: number; cashFlow: number };
  rentRollMonthly: number;
  occupancy: { units: number; leased: number; vacant: number };
  loans: { lender: string; type: string; balance: number | null; ratePct: number | null; payment: number | null; escrow: number | null; matures: string | null }[];
  value: { estimated: number | null; debt: number; equity: number | null; capRatePct: number | null; dscr: number | null; loanToValuePct: number | null };
  /** The owner's changes the county's record does not show, added up; null when there are none (older reports: absent). */
  asImproved?: { changes: number; sqft: number; bedrooms: number; bathrooms: number; units: number; cost: number; unpermitted: number } | null;
  taxes: {
    years: TaxYearRow[]; yearsOnFile: number; firstYear: string | null; lastYear: string | null; gaps: number[]; cap: { pct: number | null; rule: string };
    growthPct: number; growthWhy: string; avgTaxChangePct: number | null; projection: { taxYear: string; assessedValue: number | null; annualTax: number }[];
    ifSold: { assessedValue: number; annualTax: number; moreAYear: number } | null; appeal: { assessedValue: number; estimatedValue: number; savingAYear: number; how: string } | null;
    unpaid: { taxYear: string; balance: number }[];
  };
  insurance: {
    years: { year: number; paid: number; source: 'bills' | 'policy'; carriers: string[]; changePct: number | null }[]; avgChangePct: number | null;
    current: { carrier: string; annualPremium: number | null; renews: string | null; dwellingLimit: number | null; deductible: number | null; perThousand: number | null } | null;
    renewal: { on: string | null; expected: number | null; low: number | null; high: number | null; why: string } | null;
    underinsured: { dwellingLimit: number; buildingValue: number; short: number } | null;
  };
}
export interface PropertyOpportunity { title: string; category: string; annualGain: MoneyRange | null; valueGain: MoneyRange | null; cost: MoneyRange | null; timeline: string; confidence: 'high' | 'medium' | 'low'; why: string; steps: string[]; risks: string; sources: string[] }
export interface SaleComp { address: string; soldOn: string | null; price: number; beds: number | null; baths: number | null; sqft: number | null; lotSqft: number | null; units: number | null; yearBuilt: number | null; distanceMiles: number | null; similarity: string; source: string | null }
export interface RentComp { address: string | null; unitType: string; rent: number; beds: number | null; sqft: number | null; listedOn: string | null; source: string | null }
export interface ValueSpan { low: number; mid: number; high: number }
/** The value worked out in code from the comparables (backend lib/compsValue.ts). */
export interface CompsCheck { used: number; perSqft: (ValueSpan & { n: number }) | null; bySqft: ValueSpan | null; perUnit: (ValueSpan & { n: number }) | null; byUnit: ValueSpan | null; byIncome: ValueSpan | null; atMarketRents: ValueSpan | null; notes: string[] }
export interface PropertyValuation { bySales: MoneyRange | null; bySalesMethod: string; byIncome: MoneyRange | null; marketCapRatePct: MoneyRange | null; marketRentRoll: number | null; conclusion: MoneyRange | null; reasoning: string }
export interface PropertyResearch {
  summary: string;
  subject?: { beds: number | null; baths: number | null; buildingSqft: number | null; lotSqft: number | null; yearBuilt: number | null; units: number | null; lastSale: { date: string | null; price: number } | null; sources: string[] };
  comps?: { sales: SaleComp[]; rentals: RentComp[] };
  valuation?: PropertyValuation;
  /** With the owner's changes the county's record does not show: the property as it is now, and its value so. */
  subjectAsImproved?: { beds: number | null; baths: number | null; buildingSqft: number | null; units: number | null } | null;
  valuationImproved?: PropertyValuation | null;
  site: { zoning: string | null; zoningMeans: string | null; landUse: string | null; buildingSqft: number | null; yearBuilt: number | null; notes: string | null; sources: string[] };
  market: { rents: { unit: string; current: number | null; market: MoneyRange | null; source: string | null }[]; value: MoneyRange | null; valueSource: string | null; notes: string | null };
  opportunities: PropertyOpportunity[];
  risks: { title: string; detail: string; costIfIgnored: number | null; sources: string[] }[];
  taxes: { reading: string; actions: string[] };
  insurance: { reading: string; actions: string[] };
  dataGaps: string[];
}
export interface PropertyReportRun { id: string; status: 'RUNNING' | 'DONE' | 'FAILED'; progress: string | null; model: string | null; costUsd: number; error: string | null; startedAt: string; finishedAt: string | null; report: { facts?: PropertyFacts; research?: PropertyResearch; check?: CompsCheck; checkImproved?: CompsCheck | null } | null }
/** What Sollux knows about the property, with no AI. */
export const getPropertyFacts = (id: string) => api.get<PropertyFacts>(`/properties/${id}/facts`).then(r => r.data);
/** The newest report, and the last finished one while a new one runs. */
export const getPropertyReport = (id: string) => api.get<{ latest: PropertyReportRun | null; lastDone: PropertyReportRun | null }>(`/properties/${id}/report`).then(r => r.data);
/** Research the property in the background. */
export const startPropertyReport = (id: string) => api.post<{ id: string; already: boolean }>(`/properties/${id}/report`).then(r => r.data);
export const getProperty = (id: string) =>
  api.get<Property>(`/properties/${id}`).then(r => r.data);
export const createProperty = (data: Partial<Property>) =>
  api.post<Property>('/properties', data).then(r => r.data);
export const updateProperty = (id: string, data: Partial<Property>) =>
  api.patch<Property>(`/properties/${id}`, data).then(r => r.data);
export const deleteProperty = (id: string) =>
  api.delete(`/properties/${id}`);
/** Move everything on `id` to `targetId`, then delete `id`. */
export const mergeProperty = (id: string, targetId: string) =>
  api.post<{ ok: true; targetId: string; moved: Record<string, number> }>(`/properties/${id}/merge`, { targetId }).then(r => r.data);
export const lookupPropertyByAddress = (params: { address: string; city: string; state: string; zip?: string }) =>
  api.get<{
    record: {
      zipCode?: string; county?: string; propertyType?: string; bedrooms?: number; bathrooms?: number;
      squareFootage?: number; lotSize?: number; yearBuilt?: number;
      lastSaleDate?: string; lastSalePrice?: number;
    } | null;
    valuation: { price?: number; priceRangeLow?: number; priceRangeHigh?: number } | null;
  }>('/properties/lookup', { params }).then(r => r.data);

// Units
export const getUnits = (params?: { propertyId?: string; history?: string }) =>
  api.get<Unit[]>('/units', { params }).then(r => r.data);
export const createUnit = (data: Partial<Unit>) =>
  api.post<Unit>('/units', data).then(r => r.data);
export const updateUnit = (id: string, data: Partial<Unit>) =>
  api.patch<Unit>(`/units/${id}`, data).then(r => r.data);
export const deleteUnit = (id: string) =>
  api.delete(`/units/${id}`);

// Tenants
export const getTenants = () =>
  api.get<Tenant[]>('/tenants').then(r => r.data);
export const getTenant = (id: string) =>
  api.get<Tenant & { leaseTenants: (LeaseTenant & { lease: Lease })[] }>(`/tenants/${id}`).then(r => r.data);
export const createTenant = (data: Partial<Tenant>) =>
  api.post<Tenant>('/tenants', data).then(r => r.data);
export const updateTenant = (id: string, data: Partial<Tenant>) =>
  api.patch<Tenant>(`/tenants/${id}`, data).then(r => r.data);
export const deleteTenant = (id: string) =>
  api.delete(`/tenants/${id}`);

// Leases
/** view 'rent': the lease with its unit, tenants and recent charges only (the Overview's rent card). */
export const getLeases = (params?: { propertyId?: string; status?: string; view?: 'rent' }) =>
  api.get<Lease[]>('/leases', { params }).then(r => r.data);
export const getLease = (id: string) =>
  api.get<Lease>(`/leases/${id}`).then(r => r.data);
export const createLease = (data: any) =>
  api.post<Lease>('/leases', data).then(r => r.data);
/** A tenant added where their payment turned up (backend services/quickLease.ts): properties with their units, and the add. */
export interface QuickPlace { id: string; name: string; units: { id: string; label: string; occupiedBy: string | null }[] }
export const getQuickPlaces = () => api.get<QuickPlace[]>('/leases/quick/places').then(r => r.data);
/** A lease's people corrected where a check showed the real names: renamed, others on the check added. */
export const updateLeaseTenants = (leaseId: string, body: { rename?: { tenantId: string; fullName: string }[]; add?: string[] }) =>
  api.post<Lease>(`/leases/${leaseId}/tenant-names`, body).then(r => r.data);
export const addTenantQuick = (body: { propertyId: string; unitId?: string | null; unitLabel?: string | null; names: string[]; rentAmount: number; rentDueDay?: number | null; startDate?: string | null }) =>
  api.post<Lease>('/leases/quick', body).then(r => r.data);
export const updateLease = (id: string, data: any) =>
  api.patch<Lease>(`/leases/${id}`, data).then(r => r.data);
export const deleteLease = (id: string) =>
  api.delete(`/leases/${id}`);
// Utility reimbursement paid by a tenant, matched to the bills it covers.
export interface ReimbursableItem {
  key: string; utilityAccountId: string | null; statementId: string | null; category: string;
  label: string; periodDate: string; period: string; billAmount: number; sharePercent: number | null;
  owed: number; paid: number; outstanding: number; invoiceId: string | null;
}
export interface ReimbursementPaymentRow {
  id: string; leaseId: string; amount: number; paidDate: string; method: string; notes: string | null;
  bankAccount?: { id: string; name: string; bank?: string | null; last4?: string | null } | null;
  allocations: { id: string; statementId: string | null; utilityAccountId: string | null; category: string; periodDate: string; amount: number }[];
}
export interface OpenInvoice { id: string; periodStart: string; periodEnd: string; total: number; paidAmount: number; outstanding: number; status: string }
export interface ReimbursableBills { invoices: OpenInvoice[]; items: ReimbursableItem[] }
export const getReimbursableItems = (leaseId: string) =>
  api.get<ReimbursableBills>(`/reimbursements/lease/${leaseId}/owed`).then(r => r.data);
export const getInvoicePayments = (invoiceId: string) =>
  api.get<{ lines: Record<string, number>; payments: { id: string; paidDate: string; method: string; amount: number }[]; earlier: number }>(`/reimbursements/invoices/${invoiceId}/payments`).then(r => r.data);
export const getReimbursementPayments = (leaseId: string) =>
  api.get<ReimbursementPaymentRow[]>(`/reimbursements/lease/${leaseId}/payments`).then(r => r.data);
export const createReimbursementPayment = (leaseId: string, data: {
  amount: number; paidDate: string; method: string; bankAccountId?: string | null; notes?: string | null;
  allocations: { key: string; amount: number }[]; invoiceId?: string | null;
}) => api.post(`/reimbursements/lease/${leaseId}/payments`, data).then(r => r.data);
export const deleteReimbursementPayment = (id: string) =>
  api.delete(`/reimbursements/payments/${id}`);

/** Waive a late fee charged on a month. */
export const waiveRentCharge = (leaseId: string, chargeId: string) =>
  api.delete(`/leases/${leaseId}/charges/${chargeId}`);
export const uploadLeaseDocument = (id: string, fileData: string, filename: string) =>
  api.post<Lease>(`/leases/${id}/document`, { fileData, filename }).then(r => r.data);
export const getLeaseDocumentUrl = (id: string) =>
  api.get<{ url: string; expiresIn: number }>(`/leases/${id}/document`).then(r => r.data);
export const getRentChanges = (leaseId: string) =>
  api.get<RentChange[]>(`/leases/${leaseId}/rent-changes`).then(r => r.data);
export const addRentChange = (leaseId: string, data: { effectiveDate: string; previousAmount?: number | null; newAmount: number; note?: string | null }) =>
  api.post<RentChange>(`/leases/${leaseId}/rent-changes`, data).then(r => r.data);
export const deleteRentChange = (leaseId: string, changeId: string) =>
  api.delete(`/leases/${leaseId}/rent-changes/${changeId}`);
export const getLeaseDocuments = (leaseId: string) =>
  api.get<Document[]>(`/leases/${leaseId}/documents`).then(r => r.data);
export const addLeaseDocument = (leaseId: string, data: { fileData: string; filename?: string; category: string; title?: string; notes?: string }) =>
  api.post<Document>(`/leases/${leaseId}/documents`, data).then(r => r.data);
export const getLeaseDocumentViewUrl = (leaseId: string, docId: string) =>
  api.get<{ url: string }>(`/leases/${leaseId}/documents/${docId}/url`).then(r => r.data);
export interface LeasePerson { fullName: string; email: string | null; phone: string | null; address: string | null }
export interface LeaseRentStep { effectiveDate: string; amount: number | null; percent: number | null; recurring: boolean; note: string | null }
export interface LeaseUtilityTerm { category: string; amount: number; note: string | null }
/** Everything else read from a lease agreement; saved as the lease's summary (termsJson). */
export interface LeaseDetails {
  leaseDate: string | null; premises: string | null; unitLabel: string | null; use: string | null;
  landlord: { name: string | null; signer: string | null; payTo: string | null; payToAddress: string | null; phone: string | null; email: string | null } | null;
  guarantors: LeasePerson[]; depositIncreasesWithRent: boolean | null; lateInterestPercent: number | null; nsfFee: number | null;
  utilities: string | null; operatingExpenses: string | null; propertyTaxes: string | null; maintenance: string | null;
  insurance: string | null; parking: string | null; storage: string | null; earlyPossession: string | null;
  renewal: string | null; afterTerm: string | null; condition: string | null;
  moveInCosts: { label: string; amount: number; dueDate: string | null }[]; otherTerms: string[];
  /** Set when saved: the agreement it came from, and the rent schedule as written. */
  source?: string | null; rentSchedule?: LeaseRentStep[]; utilityCharges?: LeaseUtilityTerm[];
}
export interface ExtractedLeaseTerms {
  startDate: string | null; endDate: string | null; rentAmount: number | null;
  securityDeposit: number | null; leaseType: 'FIXED_TERM' | 'MONTH_TO_MONTH' | null;
  rentDueDay: number | null; lateFeeAmount: number | null; lateFeePercent: number | null;
  lateFeeGraceDays: number | null; tenantNames: string[]; businessName: string | null; notes: string | null;
  firstMonthRent: number | null;
  tenants: LeasePerson[]; rentSchedule: LeaseRentStep[]; utilityCharges: LeaseUtilityTerm[]; details: LeaseDetails;
}
/** Read a lease agreement before the lease exists (New lease form). */
export const extractLeaseTermsFromFile = (fileData: string, filename: string) =>
  api.post<ExtractedLeaseTerms>('/leases/extract-terms', { fileData, filename }, { timeout: 180000 }).then(r => r.data);
export const extractLeaseTerms = (leaseId: string, fileData: string, filename: string) =>
  api.post<ExtractedLeaseTerms>(`/leases/${leaseId}/extract-terms`, { fileData, filename }, { timeout: 180000 }).then(r => r.data);
export const deleteLeaseAgreement = (leaseId: string) =>
  api.delete(`/leases/${leaseId}/document`);
export const deleteLeaseDocument = (leaseId: string, docId: string) =>
  api.delete(`/leases/${leaseId}/documents/${docId}`);
export const addScheduledIncrease = (leaseId: string, data: { effectiveDate: string; newAmount?: number | null; percent?: number | null; percentMax?: number | null; note?: string | null }) =>
  api.post<ScheduledRentIncrease>(`/leases/${leaseId}/scheduled-increases`, data).then(r => r.data);
export const applyScheduledIncrease = (leaseId: string, sid: string, override?: { percent?: number; amount?: number }) =>
  api.post<ScheduledRentIncrease>(`/leases/${leaseId}/scheduled-increases/${sid}/apply`, override || {}).then(r => r.data);
export const deleteScheduledIncrease = (leaseId: string, sid: string) =>
  api.delete(`/leases/${leaseId}/scheduled-increases/${sid}`);
export const addLeaseDeposit = (leaseId: string, data: { amount: number; paidDate: string; method?: string; bankAccountId?: string | null; notes?: string | null }) =>
  api.post<LeaseDeposit>(`/leases/${leaseId}/deposits`, data).then(r => r.data);
export const deleteLeaseDeposit = (leaseId: string, depositId: string) =>
  api.delete(`/leases/${leaseId}/deposits/${depositId}`);
export const addPaymentAlias = (leaseId: string, data: { name: string; note?: string }) =>
  api.post<LeasePaymentAlias>(`/leases/${leaseId}/payment-aliases`, data).then(r => r.data);
export const deletePaymentAlias = (leaseId: string, aliasId: string) =>
  api.delete(`/leases/${leaseId}/payment-aliases/${aliasId}`);
export const addLeaseUtilityCharge = (leaseId: string, data: { category: string; amount: number; note?: string | null }) =>
  api.post<LeaseUtilityCharge>(`/leases/${leaseId}/utility-charges`, data).then(r => r.data);
export const deleteLeaseUtilityCharge = (leaseId: string, chargeId: string) =>
  api.delete(`/leases/${leaseId}/utility-charges/${chargeId}`);

// Rent payments
/** since: only payments for that month (YYYY-MM-DD, by the month they pay) and later — the whole history is large. */
export const getRentPayments = (params?: { leaseId?: string; propertyId?: string; since?: string }) =>
  api.get<RentPayment[]>('/rent-payments', { params }).then(r => r.data);
export const createRentPayment = (data: any) =>
  api.post<RentPayment>('/rent-payments', data).then(r => r.data);
export const updateRentPayment = (id: string, data: any) =>
  api.patch<RentPayment>(`/rent-payments/${id}`, data).then(r => r.data);
export const deleteRentPayment = (id: string) =>
  api.delete(`/rent-payments/${id}`);
// The payment was the tenant paying utilities back: off the rent, onto the lease's utility payments.
export const rentPaymentToUtilities = (id: string) =>
  api.post<{ note: string }>(`/rent-payments/${id}/utilities`).then(r => r.data);

/** A rent payment that bounced (a check returned unpaid): kept out of the payments, what it paid owed again (services/bouncedRent.ts). */
export interface BouncedPayment {
  id: string; leaseId: string; amount: number; paidDate: string; periodDate: string; method: string;
  bankAccountId: string | null; returnedOn: string; reason: ReturnReason | null;
  bankFee: number | null; tenantFee: number | null; source: string;
  payments: { id: string; periodDate: string; amount: number; notes: string | null }[];
}
export const getBouncedPayments = (leaseId: string) =>
  api.get<{ bounced: BouncedPayment[]; lastTenantFee: number | null }>('/rent-payments/bounced', { params: { leaseId } }).then(r => r.data);
export const markPaymentBounced = (id: string, body: { returnedOn: string; reason?: ReturnReason | null; bankFee?: number | null; tenantFee?: number | null; alsoIds?: string[] }) =>
  api.post<BouncedPayment>(`/rent-payments/${id}/bounced`, body).then(r => r.data);
export const undoPaymentBounced = (id: string) => api.post<{ restored: string[] }>(`/rent-payments/bounced/${id}/undo`, {}).then(r => r.data);

/** A check the bank says came back (its email or line), waiting to be tied to a tenant's payment, or tied lately. */
export interface BounceCandidate { paymentIds: string[]; leaseId: string; amount: number; paidDate: string; bankAccountId: string | null; checkNumbers: string[]; tenant: string; place: string; months: string[] }
export interface ReturnedDeposit {
  id: string; amount: number; returnedOn: string; checkNumber: string | null; reason: ReturnReason | null; bankFee: number | null;
  source: string; detail: string | null; status: 'WAITING' | 'MATCHED' | 'IGNORED'; bouncedId: string | null; account: string | null;
  candidates: BounceCandidate[];
  bounced: (BouncedPayment & { tenant: string; place: string }) | null;
}
export const getReturnedDeposits = () => api.get<ReturnedDeposit[]>('/deposits/returned').then(r => r.data);
export const matchReturnedDeposit = (id: string, paymentIds: string[], tenantFee?: number | null) =>
  api.post<{ id: string }>(`/deposits/returned/${id}/match`, { paymentIds, tenantFee: tenantFee ?? null }).then(r => r.data);
export const ignoreReturnedDeposit = (id: string) => api.post(`/deposits/returned/${id}/ignore`, {}).then(r => r.data);

/** A past due the owner set by hand on a payment (Set past due here…). */
export interface PastDueSet { id: string; amount: number; setTo: number; afterPaymentId: string | null; onDate: string; createdAt: string }
/** What the tenant owed right after each payment (the payment history's Past due column), and today. */
export const getPastDueHistory = (leaseId: string) =>
  api.get<{ now: number; byPayment: Record<string, number | null>; adjustments?: PastDueSet[] }>(`/leases/${leaseId}/past-due-history`).then(r => r.data);
/** The past due right after one payment, as the owner knows it: that payment and the ones after read from it. `save: false` previews. */
export const setPastDueAfter = (leaseId: string, body: { paymentId: string; amount: number; save?: boolean; note?: string | null }) =>
  api.post<{ current: number; setTo: number; delta: number; balanceNow: number; saved: boolean }>(`/leases/${leaseId}/past-due-after${body.save ? '' : '?preview=1'}`, body).then(r => r.data);
export const undoPastDueSet = (leaseId: string, id: string) =>
  api.delete(`/leases/${leaseId}/past-due-after/${id}`).then(r => r.data);

/** A tenant's rent ledger (GET /api/leases/:id/ledger): each charge and payment with the balance after it. */
export interface RentLedgerRow {
  id: string; date: string;
  kind: 'RENT' | 'LATE_FEE' | 'CHARGE' | 'PAYMENT' | 'CREDIT' | 'ADJUSTMENT' | 'NOTICE' | 'PENDING' | 'DEPOSIT' | 'RENT_CHANGE' | 'LEASE' | 'RETURNED';
  description: string; charge: number | null; payment: number | null; balance: number | null; note: string | null;
}
export interface RentLedger {
  from: string; to: string; recordsFrom: string; balanceForward: number; closing: number; now: number;
  totals: { charges: number; payments: number }; rows: RentLedgerRow[];
}
export interface RentLedgerHeading {
  leaseId: string; tenants: string[]; premises: string; property: string; unit: string | null; landlord: string | null;
  rent: number; rentDueDay: number; leaseStart: string | null; leaseEnd: string | null; leaseType: string; status: string; depositHeld: number; today: string;
}
export const getRentLedger = (leaseId: string, range: { from?: string | null; to?: string | null } = {}) =>
  api.get<{ heading: RentLedgerHeading; ledger: RentLedger }>(`/leases/${leaseId}/ledger`, { params: { from: range.from || undefined, to: range.to || undefined } }).then(r => r.data);
/** The ledger as a PDF or CSV file; `notes: false` leaves the comments out. */
export const getRentLedgerFile = (leaseId: string, format: 'pdf' | 'csv', range: { from?: string | null; to?: string | null; notes?: boolean } = {}) =>
  api.get(`/leases/${leaseId}/ledger.${format}`, { responseType: 'blob', params: { from: range.from || undefined, to: range.to || undefined, notes: range.notes === false ? '0' : undefined } }).then(r => r.data as Blob);

// ─── Timeline (routes/timeline.ts) ───────────────────────
export interface TimelineEntryFields {
  occurredAt: string; hasTime: boolean; propertyId?: string | null; leaseId?: string | null; tenantId?: string | null;
  kind: string; who?: string | null; whoName?: string | null; title: string; detail?: string | null;
}
export const getTimeline = (filter: TimelineFilter) =>
  api.get<{ items: TimelineItem[]; from: string; to: string; truncated: boolean }>('/timeline', { params: filterParams(filter) }).then(r => r.data);
export const getTimelineFile = (format: 'pdf' | 'csv', filter: TimelineFilter) =>
  api.get(`/timeline/export.${format}`, { responseType: 'blob', params: filterParams(filter) }).then(r => r.data as Blob);
export const addTimelineEntry = (f: TimelineEntryFields) => api.post<{ id: string }>('/timeline', f).then(r => r.data);
export const updateTimelineEntry = (id: string, f: Partial<TimelineEntryFields>) => api.patch(`/timeline/${id}`, f).then(r => r.data);
export const deleteTimelineEntry = (id: string) => api.delete(`/timeline/${id}`);
export const addTimelineFile = (id: string, fileData: string, filename: string) =>
  api.post<{ id: string; title: string }>(`/timeline/${id}/files`, { fileData, filename }).then(r => r.data);
export const getTimelineFileUrl = (id: string, docId: string) =>
  api.get<{ url: string }>(`/timeline/${id}/files/${docId}/url`).then(r => r.data.url);
export const deleteTimelineFile = (id: string, docId: string) => api.delete(`/timeline/${id}/files/${docId}`);

// Notices
export const getNotices = (params?: { leaseId?: string; propertyId?: string }) =>
  api.get<RentNotice[]>('/notices', { params }).then(r => r.data);
export const getNotice = (id: string) =>
  api.get<RentNotice>(`/notices/${id}`).then(r => r.data);
/** A 3-day notice's content (backend lib/threeDayNotice.ts): what the form prints. */
export interface NoticeContent {
  to: string; premises: string; lines: { amount: number; dueDate: string }[]; noticeDate: string; signer: string;
  payable: { name: string; phone: string; address: string; email: string; hours: string };
}
export interface NoticeDraft { content: NoticeContent; total: number; backRent: number; thisMonthOwed: number; leftOut: number; warnings: string[] }
/** The notice Sollux would serve today for a lease: months owed on their due days, the payable-to details. */
export const getNoticeDraft = (leaseId: string) => api.get<NoticeDraft>(`/notices/draft/${leaseId}`).then(r => r.data);
/** Who signs a notice and who its rent is paid to and how, kept under a name; `used`: details on past notices that no preset has. */
export interface PayableDetails { signer: string; payable: NoticeContent['payable'] }
export interface PayablePresetT extends PayableDetails { id: string; label: string }
export const getPayablePresets = () => api.get<{ presets: PayablePresetT[]; used: PayableDetails[] }>('/notices/presets').then(r => r.data);
export const addPayablePreset = (label: string, d: PayableDetails) => api.post<PayablePresetT>('/notices/presets', { label, signer: d.signer, payable: d.payable }).then(r => r.data);
export const updatePayablePreset = (id: string, change: { label?: string; details?: PayableDetails }) => api.patch<PayablePresetT>(`/notices/presets/${id}`, change).then(r => r.data);
export const deletePayablePreset = (id: string) => api.delete(`/notices/presets/${id}`);
/** The PDF of a notice as it is being written (nothing saved). */
export const previewNoticePdf = (content: NoticeContent, signal?: AbortSignal) =>
  api.post('/notices/preview', content, { responseType: 'blob', signal }).then(r => r.data as Blob);
export const createNotice = (leaseId: string, content: NoticeContent) =>
  api.post<RentNotice>('/notices', { leaseId, content }).then(r => r.data);
/** A saved notice in the owner's form: the PDF to print or the Word file to change by hand. */
export const getNoticeFile = (id: string, format: 'pdf' | 'docx') =>
  api.get(`/notices/${id}/${format}`, { responseType: 'blob' }).then(r => r.data as Blob);
export const deleteNotice = (id: string) =>
  api.delete(`/notices/${id}`);

// Expenses
export const getExpenses = (params?: { propertyId?: string; isCapEx?: boolean; isPersonal?: boolean; member?: string }) =>
  api.get<Expense[]>('/expenses', { params }).then(r => r.data);
export const createExpense = (data: Partial<Expense>) =>
  api.post<Expense>('/expenses', data).then(r => r.data);
export const updateExpense = (id: string, data: Partial<Expense>) =>
  api.patch<Expense>(`/expenses/${id}`, data).then(r => r.data);
export const deleteExpense = (id: string) =>
  api.delete(`/expenses/${id}`);

// Loans
export const getLoans = (params?: { propertyId?: string; isPersonal?: boolean; isActive?: boolean; member?: string }) =>
  api.get<Loan[]>('/loans', { params }).then(r => r.data);
export const getLoan = (id: string) =>
  api.get<Loan>(`/loans/${id}`).then(r => r.data);
export const getLoanAmortization = (id: string) =>
  api.get(`/loans/${id}/amortization`).then(r => r.data);
export const createLoan = (data: Partial<Loan>) =>
  api.post<Loan>('/loans', data).then(r => r.data);
export const updateLoan = (id: string, data: Partial<Loan>) =>
  api.patch<Loan>(`/loans/${id}`, data).then(r => r.data);
export const deleteLoan = (id: string) =>
  api.delete(`/loans/${id}`);
export const getLoanPayments = (loanId: string) =>
  api.get<LoanPayment[]>(`/loans/${loanId}/payments`).then(r => r.data);
/** A payment matching one already logged (same amount within three days) is confirmed before it is logged again. */
/** Change a logged payment; pendingFrom: an account (still pending there), null (it has come out), or left out (as it is). */
export const updateLoanPayment = (loanId: string, paymentId: string, data: Omit<Partial<LoanPayment>, 'lateFee' | 'confirmationNumber' | 'notes'> & { lateFee?: number | null; confirmationNumber?: string | null; notes?: string | null; periodMonth?: string | null; pendingFrom?: string | null }) =>
  api.patch<LoanPayment>(`/loans/${loanId}/payments/${paymentId}`, data).then(r => r.data);
export const deleteLoanPayment = (loanId: string, paymentId: string) => api.delete(`/loans/${loanId}/payments/${paymentId}`);
/** pendingFrom: a bank account it has not come out of yet — pending there until the bank shows it. */
export const createLoanPayment = (loanId: string, data: Partial<LoanPayment> & { periodMonth?: string | null; pendingFrom?: string | null }) =>
  api.post<LoanPayment>(`/loans/${loanId}/payments`, data).then(r => r.data).catch(async (e: any) => {
    if (e?.response?.status === 409 && e.response.data?.duplicate) {
      if (!window.confirm(`${e.response.data.error} Log another one anyway?`)) throw Object.assign(new Error('Not logged: it is already on record.'), { response: { data: { error: 'Not logged: that payment is already on record.' } } });
      return api.post<LoanPayment>(`/loans/${loanId}/payments`, { ...data, allowDuplicate: true }).then(r => r.data);
    }
    throw e;
  });
export const extendLoan = (id: string, data: { months: number; notes?: string }) =>
  api.post<Loan>(`/loans/${id}/extend`, data).then(r => r.data);
// Monthly loan-payment tracker — the loans' side of rent collection.
export type LoanTrackerStatus = 'paid' | 'partial' | 'upcoming' | 'due' | 'late' | 'none' | 'closing' | 'payoff';
interface LoanTrackerBase {
  loanId: string; lender: string; loanType: string; isPersonal: boolean; property: string; propertyId: string | null;
  expected: number; dueDay: number | null; gracePeriodDays: number | null;
  /** Set when the loan is billed like a utility: its bills are that account's. */
  utilityAccountId?: string | null;
  paymentMethods: string[]; paymentInstructions: string | null; mailingAddress: string | null; paymentUrl: string | null; payFrom: string | null; payFromBankAccountId?: string | null;
}
export interface LoanTrackerPayment {
  id: string; loanId: string; date: string; month: string; amount: number; lateFee: number | null; method: string | null; confirmationNumber: string | null; notes: string | null;
  /** Logged before it came out of the account: its pending item there (cleared once the bank took it). */
  pending?: { bankAccountId: string; cleared: boolean } | null;
}
export interface LoanTrackerRow extends LoanTrackerBase {
  dueDate: string; graceEnds: string; paid: number; remaining: number; lateFees: number; status: LoanTrackerStatus;
  payments: LoanTrackerPayment[]; lastPayment: { date: string; amount: number } | null;
  /** Payments for the month that came back (a bounced check): not paid; a lender's fee for one is in `expected`. */
  returned?: LoanReturnedPayment[];
}
export type ReturnReason = 'NSF' | 'STOP_PAYMENT' | 'ACCOUNT_CLOSED' | 'OTHER';
export const RETURN_REASON_LABELS: Record<ReturnReason, string> = { NSF: 'Not enough money (NSF)', STOP_PAYMENT: 'Stop payment', ACCOUNT_CLOSED: 'Account closed', OTHER: 'Other' };
export interface LoanReturnedPayment {
  id: string; loanId: string; month: string; amount: number; sentOn: string; returnedOn: string; reason: ReturnReason;
  method: string | null; confirmationNumber: string | null; bankFee: number | null; lenderFee: number | null;
}
/** A payment that came back: moved out of the payments (the month is owed again), with the bank's and the lender's fees. */
export const markLoanPaymentReturned = (loanId: string, paymentId: string, body: { returnedOn: string; reason?: ReturnReason; bankFee?: number | null; lenderFee?: number | null }) =>
  api.post<{ id: string }>(`/loans/${loanId}/payments/${paymentId}/returned`, body).then(r => r.data);
export const undoLoanPaymentReturned = (loanId: string, returnedId: string) => api.post(`/loans/${loanId}/returned/${returnedId}/undo`).then(r => r.data);
export interface LoanTrackerMonth { month: string; rows: LoanTrackerRow[]; totals: { expected: number; paid: number; remaining: number; late: number } }
export interface LoanTrackerYear {
  year: number; months: string[];
  rows: (LoanTrackerBase & { cells: { month: string; expected: number; paid: number; status: LoanTrackerStatus }[]; paidYear: number; lateMonths: number })[];
}
export const getLoanTrackerMonth = (month: string, today: string) =>
  api.get<LoanTrackerMonth>('/loans/tracker', { params: { month, today } }).then(r => r.data);
export const getLoanTrackerYear = (year: number, today: string) =>
  api.get<LoanTrackerYear>('/loans/tracker', { params: { year, today } }).then(r => r.data);

// Payment details read from the owner's loan sheet, matched to existing loans.
export interface LoanSheetRow {
  lender: string; accountNumber: string | null; paymentAmount: number | null; propertyAddress: string | null;
  dueDay: number | null; gracePeriodDays: number | null; paymentMethods: string[]; paymentInstructions: string | null;
  mailingAddress: string | null; payeeBankName: string | null; payeeAccountLast4: string | null; paymentUrl: string | null;
}
export interface LoanSheetRead {
  rows: { row: LoanSheetRow; loanId: string | null }[];
  loans: { id: string; lender: string; property: string | null; monthlyPayment: number | null; accountLast4: string | null }[];
}
export const readLoanPaymentDetails = (files: FilePayload[]) =>
  api.post<LoanSheetRead>('/loans/payment-details/read', { files }, { timeout: 180000 }).then(r => r.data);
export const applyLoanPaymentDetails = (items: { loanId: string; row: LoanSheetRow }[]) =>
  api.post<{ updated: number }>('/loans/payment-details/apply', { items }).then(r => r.data);

// Reconciliation (e.g. a property manager who nets rent, a management fee,
// and unrelated loan payments together in one monthly statement)
export const getReconciliationProfiles = () =>
  api.get<ReconciliationProfile[]>('/reconciliation/profiles').then(r => r.data);
export const createReconciliationProfile = (data: Partial<ReconciliationProfile>) =>
  api.post<ReconciliationProfile>('/reconciliation/profiles', data).then(r => r.data);
export const updateReconciliationProfile = (id: string, data: Partial<ReconciliationProfile>) =>
  api.patch<ReconciliationProfile>(`/reconciliation/profiles/${id}`, data).then(r => r.data);
/** Remove what a manager statement recorded; it stays listed as Undone. */
export const undoReconciliationStatement = (id: string) => api.post(`/reconciliation/statements/${id}/undo`).then(r => r.data);
export interface ManagerRedoSummary { statements: number; notStatements: number; rent: number; loanPayments: number; expenses: number; needsLook: number; failed?: string[] }
/** Record one statement again from its lines (an undone one, or to refresh it), with what has been chosen since. */
export const recordManagerStatementAgain = (id: string) => api.post<{ rent: number; loanPayments: number; expenses: number; needsLook: number }>(`/reconciliation/statements/${id}/record-again`, {}, { timeout: 120_000 }).then(r => r.data);
/** Record every emailed statement from this manager again, oldest first, with what has been chosen since. */
// A property's P&L statement with what the owner leaves out (backend services/pnlStatement.ts, lib/pnlStatement.ts).
export type PnlBasis = 'paid' | 'billed';
/** 'covered': property tax and insurance by the months each tax year and policy covers (backend lib/pnlCoverage.ts). */
export type PnlCountHow = 'actual' | 'month' | 'average' | 'covered';
export type PnlPer = 'month' | 'total';
export interface PnlAddedLine { id: string; section: string; label: string; amount: number; per: PnlPer }
export interface PnlPicks {
  off: string[]; charges: Record<string, string[]>; reimbursements: 'income' | 'offset' | 'exclude' | 'neither'; noFees: boolean; taxLate: boolean; debtService: boolean; capital: boolean;
  count: Record<string, PnlCountHow>; countMonth: string | null; set: Record<string, { amount: number; per: PnlPer }>; added: PnlAddedLine[]; spread: boolean;
  /** Each: null is not on the statement, 0 is shown at $0 (management: self-managed). */
  adjust: { vacancyPct: number | null; managementPct: number | null; reservesPerUnit: number | null };
  /** Utilities the owner says tenants reimburse: line key → percent of it. */
  repaid: Record<string, number>;
  style: 'plain' | 'branded' | 'summary'; detail: 'lines' | 'summary'; columns: 'total' | 'monthly' | 'months' | 'both';
}
export interface PnlChargeView {
  key: string; label: string; months: Record<string, number>; total: number; bills: number; fee?: boolean; off: boolean;
  /** Every key it goes by: picked by any of them it is left out (backend lib/chargeNames.ts). */
  keys?: string[];
  /** Each time it was charged, newest first, in the words that bill used. */
  times?: { date: string; month: string; label: string; amount: number }[];
}
export interface PnlLineView {
  key: string; label: string; sub?: string | null; link?: string | null; months: Record<string, number>; escrowed?: boolean;
  /** The page only: who is on the lease (the files never name tenants). */
  who?: string | null; kind?: string | null; billedBack?: boolean;
  /** Said while late penalties are counted: an installment paid late with no penalty on file. */
  lateNote?: string;
  included: boolean; leftOutBy?: 'owner' | 'debt-service' | 'capital' | 'reimbursements' | 'escrow';
  amount: number; actual: number; counted: Record<string, number>; chargesOff: number; charges?: PnlChargeView[];
  countedBy: 'actual' | 'month' | 'average' | 'spread' | 'covered' | 'set' | 'added' | 'adjust'; cycle?: number; addedId?: string; adjust?: string; set?: { amount: number; per: PnlPer };
  /** What tenants reimburse of it, taken off the section's total. */
  repaid?: { pct: number; months: Record<string, number>; amount: number };
  /** Counted by coverage: months no tax year or policy on file covers, estimated. */
  missing?: boolean;
}
/** What no tax year or policy on file covers, while it is estimated. */
export interface PnlGap { section: 'PROPERTY_TAX' | 'INSURANCE'; key: string; label: string; period: string; estimate: number | null; estimatedFrom: string | null }
export interface PnlSectionView { key: string; label: string; kind: 'income' | 'expense'; lines: PnlLineView[]; total: number; months: Record<string, number>; included: boolean; how: PnlCountHow }
export interface PnlStatementView {
  property: { id: string; name: string; address: string };
  from: string; to: string; basis: PnlBasis; months: string[]; picks: PnlPicks; sections: PnlSectionView[]; countMonth: string; units: number;
  offset: { months: Record<string, number>; total: number } | null;
  /** Sections that can be counted by the months each covers, and what nothing on file covers. */
  coverable: string[]; gaps: PnlGap[];
  totals: { income: number; operating: number; noi: number; capital: number; debtService: number; net: number; months: Record<'income' | 'operating' | 'noi' | 'capital' | 'debtService' | 'net', Record<string, number>> };
}
/** The owner's P&L picks with every field there: an older server (one whose update did not deploy) sends fewer, and the
 *  page read `picks.adjust.vacancyPct` of nothing and went blank. */
const pnlPicksOf = (p: Partial<PnlPicks> | null | undefined): PnlPicks => ({
  off: [], charges: {}, reimbursements: 'income', noFees: false, taxLate: false, debtService: false, capital: false,
  count: {}, countMonth: null, set: {}, added: [], spread: false, style: 'plain', detail: 'lines', columns: 'total',
  ...(p ?? {}),
  repaid: p?.repaid ?? {},
  adjust: { vacancyPct: null, managementPct: null, reservesPerUnit: null, ...(p?.adjust ?? {}) },
} as PnlPicks);
export const getPnlStatement = (propertyId: string, p: { from: string; to: string; basis: PnlBasis }) =>
  api.get<PnlStatementView>(`/pnl/statement/${propertyId}`, { params: p }).then(r => {
    const s = r.data;
    return {
      ...s,
      picks: pnlPicksOf(s.picks),
      months: s.months ?? [],
      coverable: s.coverable ?? [], gaps: s.gaps ?? [],
      sections: (s.sections ?? []).map(sec => ({ ...sec, lines: sec.lines ?? [], months: sec.months ?? {} })),
      totals: { ...s.totals, months: Object.assign({ income: {}, operating: {}, noi: {}, net: {} }, s.totals?.months ?? {}) },
    } as PnlStatementView;
  });
export const savePnlPicks = (propertyId: string, picks: PnlPicks) => api.put<PnlPicks>(`/pnl/statement/${propertyId}/picks`, picks).then(r => r.data);
export const getPnlFile = (propertyId: string, format: 'pdf' | 'csv', p: { from: string; to: string; basis: PnlBasis }) =>
  api.get(`/pnl/statement/${propertyId}.${format}`, { params: p, responseType: 'blob' }).then(r => r.data as Blob);

// Refinances (backend services/refinance.ts): the old loans paid off from a new one, where the rest went, what secures it.
export type RefinanceUseKind = 'PROPERTY_TAX' | 'CLOSING_COSTS' | 'EXPENSE' | 'HELD_BY_LENDER' | 'CASH_OUT' | 'OTHER';
export interface RefinanceOptions {
  loan: { id: string; lender: string; isActive: boolean; balance: number | null; interestRate: number | null; monthlyPayment: number | null; paymentType: string; dueDay: number | null };
  secured: { propertyId: string; name: string; own: boolean }[];
  otherLoans: { id: string; lender: string; balance: number | null; propertyId: string | null; property: string | null }[];
  lenders: { name: string; copyFrom: string; dueDay: number | null; gracePeriodDays: number | null; paymentMethods: string[]; paymentInstructions: string | null; loans: { id: string; lender: string; isActive: boolean; property: string | null; balance: number | null; monthlyPayment: number | null }[] }[];
  escrowed: { accounts: { id: string; name: string; category: string }[]; taxYears: number };
}
export interface RefinanceInput {
  date: string; amount: number;
  payoffs: { loanId: string; amount: number }[];
  newLoan: {
    mode: 'create' | 'existing'; loanId?: string | null; lenderFrom?: string | null; lender?: string | null; loanType?: string | null;
    interestRate?: number | null; paymentType?: 'INTEREST_ONLY' | 'PRINCIPAL_AND_INTEREST' | null; monthlyPayment?: number | null;
    maturityDate?: string | null; firstPaymentDate?: string | null; dueDay?: number | null; gracePeriodDays?: number | null; accountLast4?: string | null;
  };
  keep: string[];
  /** Properties the old loan also covered that were not on file (kept or released with the rest). */
  oldAlso?: string[];
  escrow?: 'move' | 'drop';
  uses: { kind: RefinanceUseKind; amount: number; label?: string | null; propertyId?: string | null; bankAccountId?: string | null; inAccount?: boolean; category?: string | null; taxParts?: TaxPaymentPart[] | null }[];
  notes?: string | null;
}
export interface RefinanceResult { id: string; newLoanId: string; managers: { id: string; name: string; statementsSince: number }[]; released: string[] }
export const getRefinanceOptions = (loanId: string) => api.get<RefinanceOptions>(`/refinances/options/${loanId}`).then(r => r.data);
export const createRefinance = (input: RefinanceInput) => api.post<RefinanceResult>('/refinances', input).then(r => r.data);
export const undoRefinance = (id: string) => api.post<{ ok: true; keptNewLoan: string | null }>(`/refinances/${id}/undo`, {}).then(r => r.data);
export const addLoanCollateral = (loanId: string, propertyId: string) => api.post(`/loans/${loanId}/collateral`, { propertyId }).then(r => r.data);
export const releaseLoanCollateral = (loanId: string, propertyId: string, released: string | null, note?: string | null) =>
  api.patch(`/loans/${loanId}/collateral/${propertyId}`, { released, note }).then(r => r.data);
export const removeLoanCollateral = (loanId: string, propertyId: string) => api.delete(`/loans/${loanId}/collateral/${propertyId}`).then(r => r.data);

export const redoManagerStatements = (profileId: string) => api.post<ManagerRedoSummary>(`/reconciliation/profiles/${profileId}/redo`, {}, { timeout: 300_000 }).then(r => r.data);
/** Two managers that are one: everything moves to intoId, and its emailed statements are recorded again. */
export const mergeManagers = (fromId: string, intoId: string) => api.post<ManagerRedoSummary>(`/reconciliation/profiles/${fromId}/merge`, { intoId }, { timeout: 300_000 }).then(r => r.data);
/** An emailed statement reviewed: the choices are remembered and every emailed statement from the manager is recorded again. */
export const reviewEmailedStatement = (id: string, lines: ManagerDraftLine[]) => api.post<ManagerRedoSummary>(`/reconciliation/statements/${id}/review`, { lines }, { timeout: 300_000 }).then(r => r.data);
/** Look through the connected Gmail for manager statements now and record the new ones. */
export const fetchManagerStatementsFromEmail = (days = 180) =>
  api.post<{ mailboxes: number; looked: number; found: number; recorded: number; already: number; details: string[]; errors: string[] }>('/reconciliation/fetch-email', { days }, { timeout: 600_000 }).then(r => r.data);
/** Start over for one manager: every statement deleted with what it recorded, then fetched from email and recorded afresh. */
export const startOverManager = (profileId: string) =>
  api.post<{ deleted: number; fetched: { mailboxes: number; looked: number; found: number; recorded: number; already: number; details: string[]; errors: string[] } }>(`/reconciliation/profiles/${profileId}/start-over`, {}, { timeout: 900_000 }).then(r => r.data);
export const deleteReconciliationProfile = (id: string) =>
  api.delete(`/reconciliation/profiles/${id}`);
export const getReconciliationStatements = (profileId?: string) =>
  api.get<ReconciliationStatement[]>('/reconciliation/statements', { params: profileId ? { profileId } : undefined }).then(r => r.data);
export const createReconciliationStatement = (data: {
  profileId: string; statementDate: string; lineItems: ReconciliationLineItem[]; notes?: string;
}) => api.post<ReconciliationStatement>('/reconciliation/statements', data).then(r => r.data);
export const uploadReconciliationDocument = (statementId: string, fileData: string, filename: string) =>
  api.post<ReconciliationStatement>(`/reconciliation/statements/${statementId}/document`, { fileData, filename }).then(r => r.data);
export const applyReconciliationStatement = (id: string) =>
  api.post<ReconciliationStatement>(`/reconciliation/statements/${id}/apply`).then(r => r.data);
export const deleteReconciliationStatement = (id: string) =>
  api.delete(`/reconciliation/statements/${id}`);
/** A manager's statement read into lines and matched to properties, leases and loans — a draft to review. */
export type ManagerLineKind = 'RENT' | 'MANAGEMENT_FEE' | 'REPAIR' | 'UTILITY' | 'LOAN_PAYMENT' | 'OTHER_EXPENSE' | 'REIMBURSEMENT' | 'OWNER_PAYMENT' | 'OWNER_DRAW' | 'OTHER';
export interface ManagerDraftLine {
  date: string | null; description: string; kind: ManagerLineKind; amount: number; direction: 'IN' | 'OUT';
  propertyHint: string | null; payee: string | null; unit: string | null;
  propertyId: string | null; leaseId: string | null; loanId: string | null; category: string | null;
  alreadyRecorded: boolean; include: boolean;
  /** On an earlier statement from this manager (a year-to-date statement repeats lines). */
  onEarlierStatement?: boolean;
  /** Recorded already when the statement came in by email. */
  recordedNow?: boolean;
  /** For "you paid the manager": the account it came out of. */
  bankAccountId?: string | null;
  /** Filled in from what was chosen for this line on an earlier statement. */
  learned?: boolean;
  /** A loan line split across loans (it paid two at once); the parts add up to the amount. */
  splits?: { loanId: string; amount: number }[] | null;
}
export interface ManagerStatementDraft {
  manager: string | null; periodStart: string | null; periodEnd: string | null; statementDate: string | null;
  beginningBalance: number | null; endingBalance: number | null; profileId: string | null; documentKey: string;
  lines: ManagerDraftLine[]; totals: { in: number; out: number; toOwner: number };
}
export const readManagerStatement = (fileData: string, filename: string) =>
  api.post<ManagerStatementDraft>('/reconciliation/read', { fileData, filename }, { timeout: 300_000 }).then(r => r.data);
export const importManagerStatement = (data: {
  profileId: string | null; managerName: string; statementDate: string; documentKey: string | null; lines: ManagerDraftLine[];
  /** The emailed draft this review replaces. */
  replaceId?: string | null;
}) => api.post<{ id: string; profileId: string }>('/reconciliation/import', data).then(r => r.data);
export const getReconciliationDocumentUrl = (id: string) =>
  api.get<{ url: string }>(`/reconciliation/statements/${id}/document`).then(r => r.data);

// Shared ("family") account access
export interface AccountMember { id: string; email: string; fullName: string; phone?: string | null; createdAt?: string }
export interface AccountInvite { id: string; email?: string | null; phone?: string | null; createdAt: string }
export interface AccountInfo {
  owner: AccountMember | null;
  members: AccountMember[];
  pendingInvites: AccountInvite[];
  me: { id: string; email: string; fullName: string; phone?: string | null } | null;
  isOwner: boolean;
}
export const getAccount = () => api.get<AccountInfo>('/account').then(r => r.data);
export const setAlertPhone = (phone: string | null) => api.patch<{ phone: string | null }>('/account/phone', { phone }).then(r => r.data);
export const inviteAccountMember = (data: { email?: string; phone?: string }) =>
  api.post<{ linked: boolean }>('/account/invites', data).then(r => r.data);
export const cancelAccountInvite = (id: string) => api.delete(`/account/invites/${id}`);
export const removeAccountMember = (id: string) => api.delete(`/account/members/${id}`);

// Scanned/digitized documents (phone scans, printer imports — auto-sorted mail)
export const getDocuments = (params?: { propertyId?: string; category?: DocumentCategory }) =>
  api.get<Document[]>('/scanned-documents', { params }).then(r => r.data);
export const analyzeScannedDocument = (fileData: string) =>
  api.post<{
    classified: DocumentClassification;
    match: DocumentMatch;
    properties: { id: string; address: string; nickname?: string }[];
  }>('/scanned-documents/analyze', { fileData }).then(r => r.data);
export const confirmScannedDocument = (data: {
  archiveOnly?: boolean;
  driveSourceId?: string;
  fileData: string; filename?: string; propertyId?: string | null;
  category: DocumentCategory; title: string; pageCount: number; notes?: string;
}) => api.post<Document & {duplicate?:boolean}>('/scanned-documents', data).then(r => r.data);
export const getArchiveReview = (id:string) =>
  api.get('/scanned-documents/' + encodeURIComponent(id) + '/archive-review').then(r => r.data);
export const getDocumentUrl = (id: string) =>
  api.get<{ url: string }>(`/scanned-documents/${id}/url`).then(r => r.data.url);

/** One file Sollux holds for a property, wherever it was filed (backend lib/propertyFiles.ts). */
export interface PropertyFile {
  ref: string;
  kind: 'document' | 'tax-bill' | 'tax-document' | 'statement' | 'service-notice' | 'lease' | 'rent-notice' | 'expense' | 'repair'
    | 'repair-photo' | 'policy' | 'compliance' | 'legal' | 'manager-statement';
  category: string;
  title: string;
  detail: string | null;
  date: string | null;
  group: string | null;
  tab: string | null;
  uploaded: boolean;
  /** An upload not read yet: Read it puts a policy's document on its account. */
  readable?: boolean;
}
/** Where it went (backend services/moneyFlow.ts): what came in, the regular costs, the one-time costs, what is left. */
export interface FlowIn { date: string; amount: number; what: string; group: string; regular: boolean; ref: string }
export interface FlowOut { date: string; amount: number; what: string; group: string; kind: 'regular' | 'oneTime'; for: string | null; how?: string | null; ref: string }
export interface FlowGroup { group: string; total: number; count: number }
export interface PlannedSpendT { id: string; amount: number; dueDate: string; description: string; category: string | null; for: string | null; propertyId: string | null; projectId: string | null; personal: boolean; payee: string | null }
export interface MoneyFlowT {
  from: string; to: string;
  ins: FlowIn[]; outs: FlowOut[];
  in: { total: number; regular: number; extra: number; groups: FlowGroup[] };
  regular: { total: number; groups: FlowGroup[] };
  oneTime: { total: number; groups: FlowGroup[] };
  regularLeft: number; left: number;
  fromSum: { amount: number; what: string; date: string; oneTime: number; shortfall: number; left: number } | null;
  planned: PlannedSpendT[];
  sums: { id: string; date: string; amount: number; what: string }[];
}
export const getMoneyFlow = (from: string, to: string, start?: string | null) =>
  api.get<MoneyFlowT>('/money-flow', { params: { from, to, ...(start ? { start } : {}) } }).then(r => r.data);
export interface PlannedSpendIn { amount: number; dueDate: string; description: string; category?: string | null; propertyId?: string | null; projectId?: string | null; personal?: boolean; payee?: string | null }
export const addPlannedSpend = (d: PlannedSpendIn) => api.post('/money-flow/planned', d).then(r => r.data);
export const updatePlannedSpend = (id: string, d: Partial<PlannedSpendIn>) => api.patch(`/money-flow/planned/${id}`, d).then(r => r.data);
export const deletePlannedSpend = (id: string) => api.delete(`/money-flow/planned/${id}`);
export const payPlannedSpend = (id: string, d: { date: string; amount?: number; method?: string | null }) => api.post(`/money-flow/planned/${id}/paid`, d).then(r => r.data);
// The bank check (Where it went → Bank check): each connected account squared over a period, every line placed.
export type BankLineKind = 'regular' | 'oneTime' | 'in' | 'move';
export interface BankTrailLine {
  id: string; accountId: string; accountName: string; date: string; amount: number; out: boolean; name: string; merchant: string | null; check: string | null;
  /** The main category and the subcategory in it. */
  main: string; group: string; kind: BankLineKind; what: string; payee: string;
  recorded: string | null; how: 'record' | 'linked' | 'pair' | 'you' | 'learned' | 'words';
  note?: string | null; link?: string | null;
  /** A payment Sollux logged from this line though its words say it was something else. */
  wrong?: { ref: string; what: string } | null;
  /** A payee paid for different things: what is said of one line is that line's only, unless the owner says so. */
  mixed?: boolean;
  ownerKind: string | null; ownerNote: string | null;
}
/** A server whose update has not finished answers in the old shape: said, instead of a blank page. */
function sameVersion<T extends { categories?: unknown }>(d: T): T {
  if (!d.categories) throw new Error('Sollux is still updating — open this again in a few minutes.');
  return d;
}
export interface BankCategoryT { name: string; subs: string[] }
export interface BankTrailT {
  from: string; to: string; connected: boolean;
  accounts: { id: string; name: string; start: number | null; end: number | null; in: number; out: number; balance: number | null; balanceOn: string | null; firstLine: string | null; leftOut: boolean }[];
  summary: {
    start: number | null; end: number | null; in: number; out: number; between: number; betweenNet: number; spent: number; outRecorded: number; outUnrecorded: number;
    toCash: number; fromCash: number; toLeftOut: number; fromLeftOut: number;
  };
  lines: BankTrailLine[]; uncashed: { id: string; date: string; amount: number; what: string; account: string }[];
  notConnected: string[]; notes: string[]; feed: { bank: string; ok: boolean; message?: string }[]; pending: number;
  categories: { out: BankCategoryT[]; in: BankCategoryT[] }; choices: { out: BankCategoryT[]; in: BankCategoryT[] }; projects: { id: string; name: string }[];
}
export const getBankTrail = (from: string, to: string, refresh = false) =>
  api.get<BankTrailT>('/money-flow/bank', { params: { from, to, ...(refresh ? { refresh: '1' } : {}) } }).then(r => sameVersion(r.data));
export interface BankLabelT { kind?: string | null; note?: string | null; all?: boolean | null; projectId?: string | null }
export const labelBankLines = (ids: string[], d: BankLabelT) => api.post<{ labelled: number }>('/money-flow/bank-lines/label', { ids, ...d }).then(r => r.data);
/** A line is not the record it was matched to; `takeOff` also removes the loan payment Sollux logged from it, `keep` says it is that payment after all. */
export const notThisRecord = (id: string, ref: string, how: { takeOff?: boolean; keep?: boolean } = {}) =>
  api.post<{ ok: boolean; removed: boolean }>(`/money-flow/bank-lines/${encodeURIComponent(id)}/not-record`, { ref, ...how }).then(r => r.data);
export const setBankAccountLeftOut = (accountId: string, leftOut: boolean) =>
  api.put<{ leftOut: string[] }>(`/money-flow/bank-accounts/${encodeURIComponent(accountId)}/left-out`, { leftOut }).then(r => r.data);

// Paid each month (Where it went → Month by month).
export interface MonthLineT { date: string; amount: number; what: string; group: string; kind: 'regular' | 'oneTime'; for: string | null; how?: string | null; source: 'sollux' | 'bank'; ref: string }
export interface MonthRowT { group: string; total: number; byMonth: Record<string, number>; bankOnly: Record<string, number>; items: { what: string; total: number; byMonth: Record<string, number> }[] }
export interface MonthCategoryT { name: string; total: number; byMonth: Record<string, number>; bankOnly: Record<string, number>; subs: MonthRowT[] }
export interface MoneyByMonthT {
  months: string[]; from: string; to: string; categories: MonthCategoryT[];
  totals: { regular: Record<string, number>; oneTime: Record<string, number>; all: Record<string, number>; bankOnly: Record<string, number> };
  lines: MonthLineT[]; connected: boolean; bankFrom: string | null;
}
export const getMoneyByMonth = (months: number, through?: string | null) =>
  api.get<MoneyByMonthT>('/money-flow/months', { params: { months, ...(through ? { through } : {}) } }).then(r => sameVersion(r.data));

/** What reading an uploaded document did (backend services/documentFiling.ts). */
export type DocumentFiling =
  | { outcome: 'policy'; accountId: string; provider: string; policyId: string | null; note: string }
  | { outcome: 'no-account'; note: string }
  | { outcome: 'bill' | 'other' | 'skipped'; note: string | null };
/** Read an uploaded document; an insurance policy's goes on its account. */
export const fileDocument = (id: string, force = false) =>
  api.post<DocumentFiling>(`/scanned-documents/${id}/file`, { force }).then(r => r.data);
/** Every file of a property: its documents, tax bills, bills' PDFs, notices, leases, receipts, repair photos, policies, legal papers. */
export const getPropertyFiles = (propertyId: string) =>
  api.get<{ files: PropertyFile[]; counts: Record<string, number> }>(`/properties/${propertyId}/files`).then(r => r.data);
/** A signed link to one of them; a 3-day notice comes back as the notice to draw. */
export const openPropertyFile = (propertyId: string, ref: string) =>
  api.get<{ url?: string; notice?: string }>(`/properties/${propertyId}/files/open`, { params: { ref } }).then(r => r.data);

// Reports (Rent Roll / T-12 xlsx exports, generated from real Sollux data)
export const RENT_ROLL_COLUMNS: { key: string; label: string }[] = [
  { key: 'bdba', label: 'BD/BA' },
  { key: 'status', label: 'Status' },
  { key: 'moveIn', label: 'Move-in Date' },
  { key: 'periodStart', label: 'Period Start' },
  { key: 'periodEnd', label: 'Period End' },
  { key: 'agreementType', label: 'Agreement Type' },
  { key: 'rent', label: 'Monthly Rent ($)' },
  { key: 'deposit', label: 'Deposits Held ($)' },
];

async function downloadReport(path: string, filename: string) {
  const res = await api.get(path, { responseType: 'blob' });
  const url = URL.createObjectURL(res.data as Blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
export const downloadRentRoll = (propertyId: string, propertyName: string, columns?: string[]) =>
  downloadReport(
    `/reports/rent-roll/${propertyId}${columns ? `?columns=${encodeURIComponent(columns.join(','))}` : ''}`,
    `Rent Roll - ${propertyName}.xlsx`,
  );
export const downloadT12 = (propertyId: string, propertyName: string, rows?: string[]) =>
  downloadReport(
    `/reports/t12/${propertyId}${rows ? `?rows=${encodeURIComponent(rows.join(','))}` : ''}`,
    `T12 - ${propertyName}.xlsx`,
  );
export const getT12Manifest = (propertyId: string) =>
  api.get<{ incomeRows: string[]; expenseRows: string[] }>(`/reports/t12/${propertyId}/manifest`).then(r => r.data);
export const deleteDocument = (id: string) =>
  api.delete(`/scanned-documents/${id}`);

// Index rates (e.g. WSJ Prime Rate history, for variable-rate loans)
export const getIndexRates = (indexName?: string) =>
  api.get<IndexRate[]>('/index-rates', { params: indexName ? { indexName } : undefined }).then(r => r.data);
export const createIndexRate = (data: { indexName?: string; rate: number; effectiveDate: string; notes?: string }) =>
  api.post<IndexRate>('/index-rates', data).then(r => r.data);
export const deleteIndexRate = (id: string) =>
  api.delete(`/index-rates/${id}`);

// Insurance
export const getInsurancePolicies = (params?: { propertyId?: string }) =>
  api.get<InsurancePolicy[]>('/insurance', { params }).then(r => r.data);
export const createInsurancePolicy = (data: Partial<InsurancePolicy>) =>
  api.post<InsurancePolicy>('/insurance', data).then(r => r.data);
export const updateInsurancePolicy = (id: string, data: Partial<InsurancePolicy>) =>
  api.patch<InsurancePolicy>(`/insurance/${id}`, data).then(r => r.data);
export const deleteInsurancePolicy = (id: string) =>
  api.delete(`/insurance/${id}`);

// Operating expenses
export type OpexPer = 'month' | 'year' | 'pctRent';
export type OpexSource = 'records' | 'manual' | 'estimate' | 'none';
export interface OpexManualLine { id: string; label: string; amount: number; per: OpexPer }
export interface OpexConfig {
  utilities?: Record<string, boolean>; lateFees?: 'separate' | 'exclude'; debtService?: boolean; categories?: Record<string, boolean>; capex?: boolean;
  taxes?: { source: OpexSource; manualAnnual?: number | null }; insurance?: { source: OpexSource; manualAnnual?: number | null }; manual?: OpexManualLine[];
}
export interface OpexEstimate { low: number; high: number; typical: number; basis: string; sources?: { title: string; url: string }[]; contacts?: string[]; at: string }
export interface OpexMoney { period: number; monthly: number; annual: number }
export interface OpexLine extends OpexMoney { key: string; group: string; label: string; source: string; note?: string }
export interface OpexStatement {
  months: number; income: OpexMoney; lines: OpexLine[]; totals: OpexMoney; noi: OpexMoney; ratio: number | null;
  perUnit: { annual: number } | null; perSqft: { annual: number } | null; belowNoi: OpexLine[]; cashFlow: OpexMoney | null;
  missing: ('taxes' | 'insurance')[]; notes: string[];
}
export interface OpexFacts {
  months: number; rentIncome: number; units: number; sqft: number | null;
  utilities: { id: string; name: string; category: string; total: number; fees: number; bills: number }[];
  categories: { category: string; total: number; count: number }[]; capex: number;
  tax: { annual: number | null; source: string | null }; insurance: { annual: number | null; source: string | null };
  debt: { paid: number; escrow: number; monthlyPI: number | null; lenders: string[]; fromBills: number };
  estimates?: { insurance?: OpexEstimate | null; tax?: OpexEstimate | null };
}
export interface OpexSuggestion { id: string; label: string; per: OpexPer; typical: number; hint: string }
export type OpexPeriod = 'last12' | 'ytd' | 'lastYear';
export interface OpexResponse {
  property: { id: string; name: string; state: string; county: string | null; apn: string | null };
  period: { key: OpexPeriod; label: string; start: string; end: string };
  configured: boolean; config: OpexConfig; facts: OpexFacts; suggestions: OpexSuggestion[]; statement: OpexStatement;
}
export const getOpex = (propertyId: string, period: OpexPeriod) => api.get<OpexResponse>(`/opex/${propertyId}`, { params: { period } }).then(r => r.data);
export const previewOpex = (propertyId: string, period: OpexPeriod, config: OpexConfig) => api.post<OpexResponse>(`/opex/${propertyId}/preview`, { period, config }).then(r => r.data);
export const saveOpexSetup = (propertyId: string, config: OpexConfig) => api.put(`/opex/${propertyId}/setup`, { config }).then(r => r.data);
export const estimateOpex = (propertyId: string, kind: 'insurance' | 'tax') => api.post<OpexEstimate>(`/opex/${propertyId}/estimate`, { kind }, { timeout: 180000 }).then(r => r.data);
export const getOpexPortfolio = (period: OpexPeriod) =>
  api.get<{ period: string; properties: { property: OpexResponse['property']; configured: boolean; statement: OpexStatement }[] }>('/opex', { params: { period } }).then(r => r.data);

// Insurance review and claims
export interface InsReviewFlag { code: string; severity: 'ALERT' | 'WARNING' | 'INFO'; text: string; policyId?: string }
export interface InsPolicyLine {
  id: string; carrier: string; policyNumber: string | null; policyType: string; annualPremium: number | null; effectiveDate: string | null; expirationDate: string | null;
  dwellingLimit: number | null; liabilityLimit: number | null; deductible: number | null; windHailDeductible: string | null; windHailDollars: number | null;
  replacementCostBasis: string | null; mortgageePayee: string | null; agentName: string | null; agentPhone: string | null; agentEmail: string | null;
  priorPremium: number | null; premiumChange: number | null;
}
export interface InsPropertyReview {
  propertyId: string; name: string; state: string | null; type: string; policies: InsPolicyLine[];
  coverage: { property: boolean; liability: boolean; flood: boolean; umbrella: boolean };
  annualPremium: number; replacementProxy: number | null; replacementSource: string | null; dwellingLimit: number | null; coverageRatio: number | null;
  premiumPerThousand: number | null; openClaims: number; flags: InsReviewFlag[];
}
export interface InsuranceReview {
  properties: InsPropertyReview[];
  totals: { annualPremium: number; policies: number; alerts: number; warnings: number; renewalsSoon: number };
  renewals: { propertyId: string; name: string; policyId: string; carrier: string; policyType: string; expirationDate: string; days: number; annualPremium: number | null; premiumChange: number | null }[];
}
export interface InsuranceClaim {
  id: string; propertyId: string; policyId?: string | null; claimNumber?: string | null; dateOfLoss?: string | null; reportedOn?: string | null;
  cause: string; description?: string | null; status: string; amountClaimed?: number | string | null; amountPaid?: number | string | null; deductibleApplied?: number | string | null;
  adjusterName?: string | null; adjusterPhone?: string | null; adjusterEmail?: string | null; nextStep?: string | null; nextStepDate?: string | null; notes?: string | null;
  property?: { id: string; address: string; nickname?: string | null };
}
export const getInsuranceReview = () => api.get<InsuranceReview>('/insurance/review').then(r => r.data);
export const getInsuranceClaims = (params?: { propertyId?: string }) => api.get<InsuranceClaim[]>('/insurance/claims', { params }).then(r => r.data);
export const saveInsuranceClaim = (data: Record<string, any>) => api.post<InsuranceClaim>('/insurance/claims', data).then(r => r.data);
export const updateInsuranceClaim = (id: string, data: Record<string, any>) => api.patch<InsuranceClaim>(`/insurance/claims/${id}`, data).then(r => r.data);
export const deleteInsuranceClaim = (id: string) => api.delete(`/insurance/claims/${id}`);

// Taxes
export const getTaxAssessments = (params?: { propertyId?: string }) =>
  api.get<TaxAssessment[]>('/taxes', { params }).then(r => r.data);
export const createTaxAssessment = (data: Partial<TaxAssessment>) =>
  api.post<TaxAssessment>('/taxes', data).then(r => r.data);
export const updateTaxAssessment = (id: string, data: Partial<TaxAssessment>) =>
  api.patch<TaxAssessment>(`/taxes/${id}`, data).then(r => r.data);
export const deleteTaxAssessment = (id: string) =>
  api.delete(`/taxes/${id}`);
export type FilePayload = { name: string; data: string };
export interface DocMatch { confidence: 'high' | 'medium' | 'low' | 'none'; propertyId: string | null; propertyName: string | null }
export const readTaxBill = (files: FilePayload[]) =>
  api.post<{ fields: Record<string, any>; match: DocMatch | null }>('/taxes/read', { files }).then(r => r.data);
export const saveTaxAssessment = (data: Record<string, any>) =>
  api.post<TaxAssessment>('/taxes', data).then(r => r.data);
export const getTaxDefaults = (params?: { propertyId?: string }) =>
  api.get<TaxDefault[]>('/taxes/defaults', { params }).then(r => r.data);
export const saveTaxDefault = (data: Record<string, any>) =>
  api.post<TaxDefault>('/taxes/defaults', data).then(r => r.data);
export const updateTaxDefault = (id: string, data: Record<string, any>) =>
  api.patch<TaxDefault>(`/taxes/defaults/${id}`, data).then(r => r.data);
export const deleteTaxDefault = (id: string) => api.delete(`/taxes/defaults/${id}`);

/** What one part of a payment to the county paid: a year's installment, a plan installment or the redemption of a year left unpaid, or a year not on file. */
export type TaxPaymentKind = 'INSTALLMENT' | 'PLAN' | 'REDEEM' | 'OTHER';
export type TaxPaymentMethod = 'ECHECK' | 'CARD' | 'CHECK' | 'CASH' | 'OTHER';
export interface TaxPaymentPart { propertyId: string; kind: TaxPaymentKind; taxYear: string; taxAssessmentId: string | null; installment: 1 | 2 | null; taxDefaultId: string | null; amount: number; alreadyPaid?: boolean; note?: string }
export interface TaxPaymentRow {
  id: string; groupId: string; propertyId: string; kind: TaxPaymentKind; taxYear: string; installment: number | null; taxAssessmentId: string | null; taxDefaultId: string | null;
  amount: number; fee: number | null; date: string; method: TaxPaymentMethod | null; confirmation: string | null; bankAccountId: string | null; notes: string | null; label: string;
  /** The payment it was part of: how many parts (parcels and years) and its total. */
  groupParts: number; groupTotal: number;
}
export const getTaxPayments = (params?: { propertyId?: string }) =>
  api.get<TaxPaymentRow[]>('/taxes/payments', { params }).then(r => r.data);
export const logTaxPayment = (data: { date: string; method?: TaxPaymentMethod | null; confirmation?: string | null; bankAccountId?: string | null; notOutYet?: boolean; fee?: number | null; notes?: string | null; parts: Omit<TaxPaymentPart, 'alreadyPaid' | 'note'>[] }) =>
  api.post<{ groupId: string; total: number; parts: { id: string; propertyId: string; label: string; amount: number }[] }>('/taxes/payments', data).then(r => r.data);
/** Takes the whole payment back (every parcel it paid); `left` names what was changed since and kept. */
export const undoTaxPayment = (groupId: string) =>
  api.delete<{ undone: number; left: string[] }>(`/taxes/payments/${groupId}`).then(r => r.data);
export interface TaxReceiptLine { apn: string | null; address: string | null; taxYear: string | null; installment: 1 | 2 | 'both' | null; kind: string | null; defaultNumber: string | null; amount: number }
/** The county's receipt read and matched to the parcels; nothing saved. */
export const readTaxReceipt = (files: FilePayload[]) =>
  api.post<{ read: { date: string | null; total: number | null; confirmation: string | null; method: TaxPaymentMethod | null; fee: number | null; paidFromLast4: string | null; lines: TaxReceiptLine[] };
    parts: TaxPaymentPart[]; unmatched: { line: TaxReceiptLine; why: string }[]; bankAccountId: string | null }>('/taxes/payments/read', { files }, { timeout: 180_000 }).then(r => r.data);
export interface TaxLookupStatus { status: 'queued' | 'running' | 'done' | 'failed' | 'choose' | 'cancelled' | 'waiting'; at: string; note?: string | null; progress?: string | null; years?: number; defaults?: number;
  /** Years new to Sollux (the rest of `years` were updated); what the lookup spent on AI; waiting: the property that goes first. */
  added?: number; bills?: number; costUsd?: number; firstId?: string; candidates?: { apn: string; situsAddress: string | null; owner: string | null; note: string | null }[] }
/** anyway: run in Sollux's own browser although the owner's connector is offline (refused with needsConnector otherwise). */
export const startTaxLookup = (propertyId: string, anyway = false) => api.post('/taxes/lookup', { propertyId, ...(anyway ? { anyway } : {}) }).then(r => r.data);
/** One property goes first; the rest wait and start only if it works. */
export const startTaxLookupAll = (anyway = false) => api.post<{ queued: number; skipped: number; first: string | null; waiting: number; needComputer?: number }>('/taxes/lookup-all', anyway ? { anyway } : {}).then(r => r.data);
/** The lookup was refused because the owner's computer is not connected. */
export const lookupNeedsConnector = (e: unknown): string | null => {
  const r = (e as { response?: { status?: number; data?: { needsConnector?: boolean; error?: string } } })?.response;
  return r?.status === 409 && r.data?.needsConnector ? r.data.error ?? 'Your computer is not connected.' : null;
};
/** Most AI one property's lookup can spend: finding its parcel and reading its taxes, each capped (services/propertyTaxLookup.ts). */
export const TAX_LOOKUP_MAX_USD = 1.65;
export const cancelTaxLookup = (propertyId?: string) => api.post<{ cancelled: number }>('/taxes/lookup/cancel', propertyId ? { propertyId } : {}).then(r => r.data);
export const getTaxLookupStatus = () => api.get<Record<string, TaxLookupStatus | null>>('/taxes/lookup-status').then(r => r.data);
export const getTaxRules = (state: string, taxYear: string) =>
  api.get<{ calendar: TaxCalendarInfo | null; timeline: TaxTimeline | null }>('/taxes/rules', { params: { state, taxYear } }).then(r => r.data);
export const taxBillUrl = (id: string) =>
  api.get<{ url: string }>(`/taxes/${id}/document`).then(r => r.data.url);

// Income tax: returns, forms received, W-9s, payments to tax agencies
export interface TaxDoc {
  id: string; taxYear: number; jurisdiction: string; formType: string; direction: 'RECEIVED' | 'FILED' | 'ISSUED'; status: string;
  issuerName?: string | null; recipientName?: string | null; businessName?: string | null; entityType?: string | null; tinLast4?: string | null;
  address?: string | null; propertyId?: string | null; loanId?: string | null; amount?: number | string | null; federalWithheld?: number | string | null;
  stateWithheld?: number | string | null; refundOrDue?: number | string | null; boxes?: Record<string, number | string> | null;
  filedDate?: string | null; dueDate?: string | null; documents?: { key: string; name: string }[] | null; notes?: string | null;
  property?: { id: string; address: string; nickname?: string | null } | null;
}
export interface TaxPay {
  id: string; taxYear: number; jurisdiction: string; kind: 'ESTIMATED' | 'BALANCE_DUE' | 'EXTENSION' | 'REFUND'; period?: string | null;
  dueDate?: string | null; paidDate?: string | null; amount: number | string; confirmation?: string | null; method?: string | null; notes?: string | null;
}
export interface TaxChecklist {
  year: number; statesWithIncomeTax: string[];
  forms: { formType: string; label: string; loanId: string; propertyId: string | null; documentId: string | null; done: boolean }[];
  returns: { jurisdiction: string; label: string; dueDate: string; documentId: string | null; filedDate: string | null; refundOrDue: number | string | null; done: boolean }[];
  estimatedPayments: { jurisdiction: string; period: string; dueDate: string; paid: number; paymentIds: string[] }[];
}
export interface ContractorRow {
  vendor: string; total: number; payments: number; categories: string[]; propertyCount: number; needs1099: boolean; corporation: boolean;
  w9: { id: string; entityType?: string | null; tinLast4?: string | null; taxYear: number } | null; issued1099: { id: string; amount?: number | string | null } | null;
}
export const getTaxDocs = (year?: number) =>
  api.get<{ documents: TaxDoc[]; payments: TaxPay[]; years: number[] }>('/tax-documents', { params: year ? { year } : {} }).then(r => r.data);
export const getTaxChecklist = (year: number) => api.get<TaxChecklist>('/tax-documents/checklist', { params: { year } }).then(r => r.data);
export const getContractors1099 = (year: number) =>
  api.get<{ year: number; threshold: number; contractors: ContractorRow[]; w9sOnFile: number }>('/tax-documents/contractors', { params: { year } }).then(r => r.data);
export const readTaxForm = (files: FilePayload[]) =>
  api.post<{ fields: Record<string, any>; match: DocMatch | null }>('/tax-documents/read', { files }).then(r => r.data);
export const createTaxDoc = (data: Record<string, any>) => api.post<TaxDoc>('/tax-documents', data).then(r => r.data);
export const updateTaxDoc = (id: string, data: Record<string, any>) => api.patch<TaxDoc>(`/tax-documents/${id}`, data).then(r => r.data);
export const deleteTaxDoc = (id: string) => api.delete(`/tax-documents/${id}`);
export const taxDocUrl = (id: string, n = 0) => api.get<{ url: string }>(`/tax-documents/${id}/documents/${n}`).then(r => r.data.url);
export const createTaxPayment = (data: Record<string, any>) => api.post<TaxPay>('/tax-documents/payments', data).then(r => r.data);
export const deleteTaxPayment = (id: string) => api.delete(`/tax-documents/payments/${id}`);

// Personal finance: credit cards
/** A purchase, credit or payment on no statement yet. */
export interface CardNowLineT {
  id: string; type: 'CHARGE' | 'PAYMENT'; day: string; /** Positive raises the balance. */ amount: number; kind: string; what: string;
  pending: boolean; /** On the connected card's own list. */ fed: boolean; /** In the balance shown. */ counted: boolean;
  /** Logged here and not on the card's own list yet: on its way, or so old it is not coming. */ seen: 'yes' | 'coming' | 'no';
}
/** The balance now, from the last statement on (backend lib/cardBalance.ts). */
export interface CardNowT {
  balance: number; source: 'BANK' | 'ENTERED' | 'STATEMENT' | 'NONE'; asOf: string | null; at: number | null; from: number; bankName: string | null;
  statement: { day: string; balance: number } | null; charges: { amount: number; count: number }; credits: { amount: number; count: number }; payments: { amount: number; count: number };
  pending: { amount: number; count: number; inBalance: boolean }; notItemized: number; /** More was paid than everything listed: purchases are missing. */ purchasesMissing: boolean; lines: CardNowLineT[];
  /** What the card is usually charged a month, and about how much more may be on it by now. */ usual: { aMonth: number; more: number } | null;
  /** The newest statement closed over a month ago. */ statementLate: boolean;
}
export interface CardPosition {
  now: CardNowT;
  balance: number; balanceSource: 'BANK' | 'ENTERED' | 'STATEMENT' | 'NONE'; limit: number | null; available: number | null; utilization: number | null;
  apr: number | null; introActive: boolean; promoEndsInDays: number | null; monthlyInterest: number;
  statementStatus: 'PAID_IN_FULL' | 'MINIMUM_MET' | 'DUE' | 'PAST_DUE' | 'NO_BALANCE' | null; statementRemaining: number; minimumRemaining: number; minimumPayment: number;
  paidSinceClose: number; latestStatementId: string | null; latestClosingDate: string | null; nextDueDate: string | null; nextClosingDate: string | null;
  nextAnnualFee: string | null; rewardsBalance: number | null; rewardsValue: number | null; interestYtd: number; feesYtd: number; purchasesYtd: number;
}
export interface CreditCardT {
  id: string; name: string; issuer?: string | null; network?: string | null; last4?: string | null; cardholderName?: string | null; isBusiness: boolean;
  /** The household member the card belongs to; null is the owner. */
  memberId?: string | null;
  propertyId?: string | null; bankAccountId?: string | null; status: 'ACTIVE' | 'FROZEN' | 'CLOSED'; openedDate?: string | null; closedDate?: string | null;
  expiration?: string | null; creditLimit?: number | string | null; cashAdvanceLimit?: number | string | null; currentBalance?: number | string | null; balanceAsOf?: string | null;
  statementClosingDay?: number | null; paymentDueDay?: number | null; purchaseApr?: number | string | null; cashAdvanceApr?: number | string | null;
  balanceTransferApr?: number | string | null; penaltyApr?: number | string | null; introApr?: number | string | null; introAprType?: string | null; introAprEndDate?: string | null;
  annualFee?: number | string | null; annualFeeMonth?: number | null; foreignTransactionFee?: number | string | null; lateFee?: number | string | null;
  balanceTransferFee?: number | string | null; cashAdvanceFee?: number | string | null; rewardsProgram?: string | null; rewardsType?: string | null;
  rewardsBalance?: number | string | null; rewardsCentsPerPoint?: number | string | null; rewardsEarnRates?: string | null;
  autopay: string; autopayAmount?: number | string | null; autopayFromBankAccountId?: string | null; autopayFromName?: string | null;
  authorizedUsers?: { name: string; last4?: string | null }[] | null; loginUrl?: string | null; phone?: string | null; notes?: string | null;
  position: CardPosition; statementCount?: number;
  /** Its account in Settings → Banking when connected, else the connected cards it could be. */
  connection?: { bank: string | null; lastSyncedAt: string | null; options: { id: string; name: string; bank: string | null }[] };
  statements?: CardStatementT[]; payments?: CardPaymentT[]; spending?: { byCategory: Record<string, number>; byMonth: Record<string, number> };
}
export interface CardStatementT {
  id: string; periodStart?: string | null; closingDate: string; dueDate?: string | null; previousBalance?: number | string | null; paymentsCredits?: number | string | null;
  purchases?: number | string | null; balanceTransfers?: number | string | null; cashAdvances?: number | string | null; feesCharged?: number | string | null;
  interestCharged?: number | string | null; newBalance: number | string; minimumPayment?: number | string | null; creditLimit?: number | string | null;
  availableCredit?: number | string | null; purchaseApr?: number | string | null; rewardsEarned?: number | string | null; rewardsBalance?: number | string | null;
  pastDueAmount?: number | string | null; feesYtd?: number | string | null; interestYtd?: number | string | null;
  promotions?: { balance: number; payBy: string; description?: string | null }[] | null;
  minPayoffMonths?: number | null; minPayoffTotal?: number | string | null; transactionCount?: number; lineKinds?: Record<string, number>; hasDocument?: boolean;
  /** Figures from a "your statement is ready" email; no statement PDF yet. */
  fromEmail?: boolean;
  /** The owner put its figures right: reading it again leaves them. */
  ownerEdited?: boolean;
}
export interface CardPaymentT { id: string; date: string; amount: number | string; fromBankAccountId?: string | null; fromBankAccountName?: string | null; confirmation?: string | null; method?: string | null; notes?: string | null; statementId?: string | null; postedStatementId?: string | null; pending?: boolean; paidLineId?: string | null; cardLineId?: string | null }
export interface CardTxnT { cardLineId?: string | null; pending?: boolean; ownerEdited?: boolean; id: string; date: string; postDate?: string | null; description: string; merchant?: string | null; amount: number | string; kind: string; category?: string | null; cardholder?: string | null; reference?: string | null; isBusiness: boolean; propertyId?: string | null; expenseId?: string | null; notes?: string | null; statementId?: string | null }
export interface CardsSummary { cards: number; debt: number; limits: number; available: number; utilization: number | null; monthlyInterest: number; minimumsDue30d: number; pastDue: number; promosEnding60d: number; annualFees: number; rewardsValue: number; interestYtd: number }
/** `member`: one person's cards ('me' = the owner's own, an id = that household member's); omitted = everyone's. */
export const getCreditCards = (member?: string) =>
  api.get<{ cards: CreditCardT[]; summary: CardsSummary; paymentSourceCards: { id: string; name: string; last4?: string | null; bank?: string | null; cardNetwork?: string | null; cardExpiry?: string | null }[] }>('/credit-cards', { params: member ? { member } : {} }).then(r => r.data);

// Household: people whose own money is tracked under Personal (the owner is not a row).
export interface HouseholdMemberT { id: string; name: string; sortOrder: number; loginUserId?: string | null; linked?: { cards: number; loans: number; bills: number } }
/** Who is looking: the owner, or a person with their own login on the account (then they are "Me" and the owner shows by name). */
export interface HouseholdT { members: HouseholdMemberT[]; me: { cards: number; loans: number; bills: number }; ownerName: string; viewerMemberId: string | null; viewerIsOwner: boolean; logins: { id: string; fullName: string; email: string }[] }
export const getHousehold = () => api.get<HouseholdT>('/household').then(r => r.data);
export const linkHouseholdLogin = (id: string, loginUserId: string | null) => api.patch<HouseholdMemberT>(`/household/${id}`, { loginUserId }).then(r => r.data);
export const addHouseholdMember = (name: string) => api.post<HouseholdMemberT>('/household', { name }).then(r => r.data);
export const renameHouseholdMember = (id: string, name: string) => api.patch<HouseholdMemberT>(`/household/${id}`, { name }).then(r => r.data);
export const removeHouseholdMember = (id: string) => api.delete(`/household/${id}`);
export const assignToMember = (kind: 'card' | 'loan' | 'expense' | 'bill', id: string, memberId: string | null) =>
  api.post('/household/assign', { kind, id, memberId }).then(r => r.data);
export const getCreditCard = (id: string) => api.get<CreditCardT>(`/credit-cards/${id}`).then(r => r.data);
export const createCreditCard = (data: Record<string, any>) => api.post<CreditCardT>('/credit-cards', data).then(r => r.data);
export const createCardFromBankAccount = (bankAccountId: string) => api.post<CreditCardT>(`/credit-cards/from-bank-account/${bankAccountId}`).then(r => r.data);
export const updateCreditCard = (id: string, data: Record<string, any>) => api.patch<CreditCardT>(`/credit-cards/${id}`, data).then(r => r.data);
export const deleteCreditCard = (id: string) => api.delete(`/credit-cards/${id}`);
/** This card is the same account as `intoId`: everything moves there and this card goes. */
/** A card's website login (never the password) and its last fetch from the website. */
export interface CardLoginT {
  hasLogin: boolean; username: string | null; loginUrl: string | null; autoFetch: boolean;
  /** Where the agent starts: the saved page, else the one the statement prints, else the issuer's site. */
  startUrl: string | null;
  fetch: {
    status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED' | null; progress: string | null; error: string | null;
    startedAt: string | null; lastRunAt: string | null; lastFetchedAt: string | null; mfaPrompt: string | null; mfaRequestedAt: string | null;
  } | null;
}
export const getCardLogin = (id: string) => api.get<CardLoginT>(`/credit-cards/${id}/login`).then(r => r.data);
export const saveCardLogin = (id: string, data: { username?: string; password?: string; loginUrl?: string | null; autoFetch?: boolean }) => api.put<CardLoginT>(`/credit-cards/${id}/login`, data).then(r => r.data);
export const deleteCardLogin = (id: string) => api.delete(`/credit-cards/${id}/login`);
export const fetchCardStatements = (id: string) => api.post<CardLoginT>(`/credit-cards/${id}/fetch`).then(r => r.data);
export const submitCardCode = (id: string, code: string) => api.post(`/credit-cards/${id}/fetch/code`, { code });
export const cancelCardFetch = (id: string) => api.post<CardLoginT>(`/credit-cards/${id}/fetch/cancel`).then(r => r.data);
export const mergeCreditCard = (id: string, intoId: string) => api.post<{ statements: number; transactions: number; payments: number }>(`/credit-cards/${id}/merge`, { intoId }).then(r => r.data);
/** `noAi`: the free reader only — a statement it can't read comes back as an error (needsAi) instead of going to Claude. */
export const readCardStatement = (files: FilePayload[], opts: { noAi?: boolean } = {}) =>
  api.post<{ fields: Record<string, any>; cardId: string | null; cardName: string | null }>('/credit-cards/read-statement', { files, noAi: opts.noAi }).then(r => r.data);
export const saveCardStatement = (cardId: string, body: { statement: Record<string, any>; transactions?: Record<string, any>[]; terms?: Record<string, any>; files?: FilePayload[] }) =>
  api.post<{ statement: CardStatementT; transactionsAdded: number }>(`/credit-cards/${cardId}/statements`, body).then(r => r.data);
export const deleteCardStatement = (sid: string) => api.delete(`/credit-cards/statements/${sid}`);
export const cardStatementUrl = (sid: string, n = 0) => api.get<{ url: string }>(`/credit-cards/statements/${sid}/document/${n}`).then(r => r.data.url);
export const getCardTransactions = (cardId: string, params: Record<string, string | undefined> = {}) =>
  api.get<CardTxnT[]>(`/credit-cards/${cardId}/transactions`, { params }).then(r => r.data);
export const createCardTransaction = (cardId: string, data: Record<string, any>) => api.post<CardTxnT>(`/credit-cards/${cardId}/transactions`, data).then(r => r.data);
export const updateCardTransaction = (tid: string, data: Record<string, any>) => api.patch<CardTxnT>(`/credit-cards/transactions/${tid}`, data).then(r => r.data);
export const deleteCardTransaction = (tid: string) => api.delete(`/credit-cards/transactions/${tid}`);
export const cardTransactionToExpense = (tid: string, data: { propertyId: string; category: string }) => api.post(`/credit-cards/transactions/${tid}/expense`, data).then(r => r.data);
export const createCardPayment = (cardId: string, data: Record<string, any>) => api.post<CardPaymentT>(`/credit-cards/${cardId}/payments`, data).then(r => r.data);
export const updateCardPayment = (pid: string, data: Record<string, any>) => api.patch<CardPaymentT>(`/credit-cards/payments/${pid}`, data).then(r => r.data);
export const updateCardStatement = (sid: string, data: Record<string, any>) => api.patch<CardStatementT>(`/credit-cards/statements/${sid}`, data).then(r => r.data);
/** A connected card's balance and purchases, asked of the bank now. */
export const refreshCard = (cardId: string) => api.post<{ ok: boolean; message: string | null }>(`/credit-cards/${cardId}/refresh`).then(r => r.data);
export const deleteCardPayment = (pid: string) => api.delete(`/credit-cards/payments/${pid}`);

// Compliance: citations, orders to comply, permits, inspections
export const getComplianceItems = (params?: { propertyId?: string; status?: string }) =>
  api.get<ComplianceItem[]>('/compliance', { params }).then(r => r.data);
export const readCitation = (files: FilePayload[]) =>
  api.post<{ fields: Record<string, any>; match: DocMatch | null }>('/compliance/read', { files }).then(r => r.data);
export const createComplianceItem = (data: Record<string, any>) =>
  api.post<ComplianceItem>('/compliance', data).then(r => r.data);
export const updateComplianceItem = (id: string, data: Record<string, any>) =>
  api.patch<ComplianceItem>(`/compliance/${id}`, data).then(r => r.data);
export const deleteComplianceItem = (id: string) => api.delete(`/compliance/${id}`);
export const complianceDocumentUrl = (id: string, n: number) =>
  api.get<{ url: string; name: string }>(`/compliance/${id}/documents/${n}`).then(r => r.data.url);
export const payComplianceItem = (id: string, data: { amount: number; date: string; vendor?: string | null; description?: string | null; category?: string }) =>
  api.post(`/compliance/${id}/payments`, data).then(r => r.data);

// Development projects and transfers abroad
export const getProjects = () => api.get<DevelopmentProject[]>('/projects').then(r => r.data);
export const getProject = (id: string) => api.get<DevelopmentProject>(`/projects/${id}`).then(r => r.data);
export const createProject = (data: Record<string, any>) => api.post<DevelopmentProject>('/projects', data).then(r => r.data);
export const updateProject = (id: string, data: Record<string, any>) => api.patch<DevelopmentProject>(`/projects/${id}`, data).then(r => r.data);
export const deleteProject = (id: string) => api.delete(`/projects/${id}`);
export const readTransferReceipt = (files: FilePayload[]) =>
  api.post<{ fields: Record<string, any> }>('/projects/read-receipt', { files }).then(r => r.data);
export const createTransfer = (projectId: string, data: Record<string, any>) =>
  api.post<ProjectTransfer>(`/projects/${projectId}/transfers`, data).then(r => r.data);
export const updateTransfer = (id: string, data: Record<string, any>) =>
  api.patch<ProjectTransfer>(`/projects/transfers/${id}`, data).then(r => r.data);
export const deleteTransfer = (id: string) => api.delete(`/projects/transfers/${id}`);
export const transferReceiptUrl = (id: string) =>
  api.get<{ url: string }>(`/projects/transfers/${id}/document`).then(r => r.data.url);

// Improvements
export const getImprovements = (params?: { propertyId?: string }) =>
  api.get<Improvement[]>('/improvements', { params }).then(r => r.data);
export const createImprovement = (data: Partial<Improvement>) =>
  api.post<Improvement>('/improvements', data).then(r => r.data);
export const updateImprovement = (id: string, data: Partial<Improvement>) =>
  api.patch<Improvement>(`/improvements/${id}`, data).then(r => r.data);
export const deleteImprovement = (id: string) =>
  api.delete(`/improvements/${id}`);

// Legal
export const getLegalMatters = (params?: { propertyId?: string; status?: string; matterType?: string; open?: string }) =>
  api.get<LegalMatter[]>('/legal', { params }).then(r => r.data);
export const createLegalMatter = (data: Partial<LegalMatter>) =>
  api.post<LegalMatter>('/legal', data).then(r => r.data);
export const updateLegalMatter = (id: string, data: Partial<LegalMatter>) =>
  api.patch<LegalMatter>(`/legal/${id}`, data).then(r => r.data);
export const deleteLegalMatter = (id: string) =>
  api.delete(`/legal/${id}`);
export const getLegalSummary = () =>
  api.get<LegalSummary>('/legal/summary').then(r => r.data);
// Timeline
export const addLegalEvent = (matterId: string, data: Partial<LegalEvent>) =>
  api.post<LegalEvent>(`/legal/${matterId}/events`, data).then(r => r.data);
export const deleteLegalEvent = (matterId: string, eventId: string) =>
  api.delete(`/legal/${matterId}/events/${eventId}`);
// Fees and payments
export const addLegalFee = (matterId: string, data: Partial<LegalFee>) =>
  api.post<LegalFee>(`/legal/${matterId}/fees`, data).then(r => r.data);
export const updateLegalFee = (matterId: string, feeId: string, data: Partial<LegalFee>) =>
  api.patch<LegalFee>(`/legal/${matterId}/fees/${feeId}`, data).then(r => r.data);
export const deleteLegalFee = (matterId: string, feeId: string) =>
  api.delete(`/legal/${matterId}/fees/${feeId}`);
// Documents
/** An eviction followed from the tenant (backend services/evictions.ts): the case on Legal, its steps, papers and end. */
export interface EvictionStepView { key: string; label: string; hint: string; date: string | null; done: boolean; scheduled: boolean; notes: string | null; outcome: string | null }
export interface EvictionView {
  lease: { id: string; status: string; endDate: string | null; endReason: string | null; backRent: number; tenants: string[]; place: string; propertyId: string };
  notices: { id: string; date: string; totalDue: number }[];
  matter: null | {
    id: string; title: string; status: string; court: string | null; caseNumber: string | null; attorney: string | null; attorneyFirm: string | null;
    filedDate: string | null; nextHearingDate: string | null; closedDate: string | null; outcome: string | null;
    claimAmount: number | null; judgmentAmount: number | null; amountCollected: number | null;
  };
  progress: null | { steps: EvictionStepView[]; lastDone: string | null; next: string | null; evicted: boolean };
  documents: { id: string; title: string; category: string; step: string | null; at: string }[];
  costs: null | { total: number; paid: number };
}
export const getEviction = (leaseId: string) => api.get<EvictionView>(`/evictions/lease/${leaseId}`).then(r => r.data);
export const startEviction = (leaseId: string) => api.post<EvictionView>(`/evictions/lease/${leaseId}/start`, {}).then(r => r.data);
export const setEvictionStep = (matterId: string, step: string, body: { date: string; notes?: string | null; outcome?: string | null; done?: boolean; clear?: boolean; amount?: number | null; court?: string | null; caseNumber?: string | null }) =>
  api.post(`/evictions/${matterId}/steps/${step}`, body).then(r => r.data);
export const closeEviction = (matterId: string, how: 'PAID_STAYED' | 'MOVED_OUT' | 'SETTLED' | 'DISMISSED', date: string, notes?: string | null) =>
  api.post(`/evictions/${matterId}/close`, { how, date, notes: notes ?? null }).then(r => r.data);
export const reopenEviction = (matterId: string) => api.post(`/evictions/${matterId}/reopen`, {}).then(r => r.data);
export const getLegalDocuments = (matterId: string) =>
  api.get<Document[]>(`/legal/${matterId}/documents`).then(r => r.data);
export const addLegalDocument = (matterId: string, data: { fileData: string; filename?: string; category: string; title?: string; notes?: string }) =>
  api.post<Document>(`/legal/${matterId}/documents`, data).then(r => r.data);
export const getLegalDocumentUrl = (matterId: string, docId: string) =>
  api.get<{ url: string }>(`/legal/${matterId}/documents/${docId}/url`).then(r => r.data);
export const deleteLegalDocument = (matterId: string, docId: string) =>
  api.delete(`/legal/${matterId}/documents/${docId}`);

// P&L
export const getPortfolioPnL = (params?: { start?: string; end?: string }) =>
  api.get<{ byProperty: PropertyPnL[]; totals: PropertyPnL }>('/pnl/portfolio', { params }).then(r => r.data);
export const getPropertyPnL = (id: string, params?: { start?: string; end?: string }) =>
  api.get<PropertyPnL>(`/pnl/property/${id}`, { params }).then(r => r.data);
export const getMonthlyPnL = (params?: { year?: number; propertyId?: string }) =>
  api.get<MonthlyPnL[]>('/pnl/monthly', { params }).then(r => r.data);

// Cash flow: rent received against loans, and against loans + utilities
export interface CashflowMonth {
  month: string; rent: number; rentExpected: number; loans: number; loansScheduled: boolean; utilities: number;
  netAfterLoans: number; netAfterAll: number;
  detail: {
    rent: { tenant: string; unit: string; amount: number; paidDate: string }[];
    loans: { lender: string; amount: number; scheduled: boolean; date: string | null }[];
    utilities: { provider: string; amount: number; period: string | null }[];
  };
}
export interface CashflowTotals { rent: number; rentExpected: number; loans: number; utilities: number; netAfterLoans: number; netAfterAll: number }
export interface CashflowProperty { propertyId: string; propertyName: string; months: CashflowMonth[]; totals: CashflowTotals }
export interface CashflowReport {
  year: number; months: string[]; byProperty: CashflowProperty[];
  totals: CashflowTotals & { byMonth: { month: string; rent: number; loans: number; utilities: number; netAfterLoans: number; netAfterAll: number }[] };
}
export const getCashflow = (params?: { year?: number; propertyId?: string }) =>
  api.get<CashflowReport>('/cashflow', { params }).then(r => r.data);

// Utility accounts
/** Move accounts to Personal (the owner's own bills, out of the property's costs) or back. */
export const setUtilitiesPersonal = (ids: string[], personal: boolean) =>
  api.post<{ moved: number }>('/utilities/personal', { ids, personal }).then(r => r.data);
export const getPersonalUtilities = () =>
  api.get<any[]>('/utilities', { params: { personal: '1' } }).then(r => r.data);
export const getUtilities = (propertyId?: string) =>
  api.get<UtilityAccount[]>('/utilities', { params: { propertyId } }).then(r => r.data);
export const getUtility = (id: string) =>
  api.get<UtilityAccount & { statements: any[]; payments: any[] }>(`/utilities/${id}`).then(r => r.data);
export const createUtility = (data: Partial<UtilityAccount> & { username?: string; password?: string; insuranceType?: string; loanType?: string }) =>
  api.post<UtilityAccount>('/utilities', data).then(r => r.data);
export const updateUtility = (id: string, data: any) =>
  api.patch<UtilityAccount>(`/utilities/${id}`, data).then(r => r.data);
export const deleteUtility = (id: string) =>
  api.delete(`/utilities/${id}`);
/** Queue a fetch: `syncJobId` is the run to follow (getSyncStatus); none with a `message` when nothing was queued. */
export const syncUtility = (id: string) =>
  api.post<{ jobId?: string; syncJobId?: string; already?: boolean; message?: string }>(`/utilities/${id}/sync`).then(r => r.data);
/** One fetch of an account, from queued to done (backend lib/syncRun.ts). */
export interface SyncRun {
  state: 'queued' | 'running' | 'done' | 'failed'; stuck: boolean; progress: string | null; error: string | null;
  createdAt: string; startedAt: string | null; completedAt: string | null; statementsFound: number; costUsd: number | null;
}
export interface SyncStatus { run: SyncRun | null; lastSyncStatus: string | null; lastSyncError: string | null; lastSyncedAt: string | null; mfaPrompt: string | null; mfaRequestedAt: string | null }
// ─── To-dos for each property (routes/todos.ts) ─────
export type TodoStatus = 'OPEN' | 'REVIEW' | 'DONE' | 'DISMISSED';
export type TodoCategory = 'BILL' | 'REPAIR' | 'TENANT' | 'TAX' | 'INSURANCE' | 'LOAN' | 'LEGAL' | 'PAPERWORK' | 'OTHER';
export type TodoPriority = 'HIGH' | 'NORMAL' | 'LOW';
/** How Sollux tells from its records that a to-do is done (backend lib/todoChecks.ts). */
export type TodoCheck =
  | { kind: 'account_paid'; utilityAccountId: string; amount?: number | null; since: string }
  | { kind: 'account_current'; utilityAccountId: string }
  | { kind: 'statement_filed'; utilityAccountId: string; since: string }
  | { kind: 'notice_resolved'; noticeId: string }
  | { kind: 'tax_paid'; taxAssessmentId: string; installment?: 1 | 2 | null }
  | { kind: 'policy_renewed'; policyId: string; expiration: string }
  | { kind: 'lease_renewed'; leaseId: string; endDate: string }
  | { kind: 'repair_closed'; repairId: string }
  | { kind: 'loan_paid'; loanId: string; month: string; amount?: number | null }
  | { kind: 'rent_received'; leaseId: string; month: string; amount?: number | null }
  | { kind: 'document_added'; propertyId: string; since: string; words?: string[] };
export interface Todo {
  id: string; propertyId: string | null; propertyName: string | null; title: string; detail: string | null;
  category: TodoCategory; priority: TodoPriority; dueDate: string | null; status: TodoStatus; overdue: boolean;
  source: 'OWNER' | 'EMAIL' | 'SOLLUX'; sourceRef: string | null; sourceFrom: string | null; sourceSubject: string | null; sourceUrl: string | null; sourceAt: string | null;
  check: TodoCheck | null; checkWords: string | null;
  utilityAccountId: string | null; leaseId: string | null; loanId: string | null; policyId: string | null; noticeId: string | null; repairId: string | null; taxAssessmentId: string | null;
  accountName: string | null; leaseName: string | null; loanName: string | null; policyName: string | null; repairName: string | null; taxYear: string | null;
  reviewReason: string | null; reviewEvidence: string | null; reviewAt: string | null;
  doneAt: string | null; doneBy: 'OWNER' | 'SOLLUX' | null; doneNote: string | null; createdAt: string;
  /** Papers kept with it (a receipt, a confirmation). */
  documents?: { id: string; title: string }[];
}
export interface TodoCounts { open: number; review: number; overdue: number }
export interface TodoFields {
  title: string; detail?: string | null; propertyId?: string | null; dueDate?: string | null; priority?: TodoPriority; category?: TodoCategory; check?: TodoCheck | null;
  utilityAccountId?: string | null; leaseId?: string | null; loanId?: string | null; policyId?: string | null; repairId?: string | null; taxAssessmentId?: string | null;
}
export const getTodos = (params: { propertyId?: string; accountId?: string; status?: 'open' | 'review' | 'done' | 'all'; refresh?: boolean } = {}) =>
  api.get<{ todos: Todo[]; counts: TodoCounts }>('/todos', { params: { ...params, refresh: params.refresh ? '1' : undefined } }).then(r => r.data);
export const getTodoCounts = () => api.get<TodoCounts>('/todos/counts').then(r => r.data);
export const addTodo = (f: TodoFields) => api.post<Todo>('/todos', f).then(r => r.data);
export const updateTodo = (id: string, f: Partial<TodoFields>) => api.patch<Todo>(`/todos/${id}`, f).then(r => r.data);
/** The owner's word: done, approve (Sollux asked — yes), deny (no, still to do), dismiss, reopen. */
export const actOnTodo = (id: string, action: 'done' | 'approve' | 'deny' | 'dismiss' | 'reopen', note?: string | null) =>
  api.post<Todo>(`/todos/${id}/${action}`, note ? { note } : {}).then(r => r.data);
export const addTodoDocument = (id: string, fileData: string, filename: string) => api.post<{ id: string; title: string }>(`/todos/${id}/documents`, { fileData, filename }).then(r => r.data);
export const getTodoDocumentUrl = (id: string, docId: string) => api.get<{ url: string }>(`/todos/${id}/documents/${docId}/url`).then(r => r.data.url);
export const removeTodoDocument = (id: string, docId: string) => api.delete(`/todos/${id}/documents/${docId}`);
export const removeTodo = (id: string) => api.delete(`/todos/${id}`);
// ─── Financed on a bill account (routes/financed.ts) ─────
/** Something paid off with the bill (a phone on the carrier's installment plan), and where it stands today. */
export interface FinancedItem {
  id: string; label: string; lineLast4: string | null; monthly: number; totalAmount: number | null; paymentsMade: number; paymentsTotal: number;
  remaining: number | null; asOf: string; paidOffAt: string | null; notes: string | null;
  now: { made: number; left: number; remaining: number; done: boolean; payoffMonth: string };
}
export interface FinancedFields { label: string; lineLast4?: string | null; monthly: number; paymentsMade: number; paymentsTotal: number; remaining?: number | null; totalAmount?: number | null; asOf?: string; notes?: string | null }
/** A credit the provider promised on an account (a charge waived), checked against the next bill (services/promisedCredits.ts). */
export type PromisedCreditStatus = 'PENDING' | 'APPLIED' | 'MISSING' | 'CANCELLED';
export interface PromisedCreditT {
  id: string; amount: number; reason: string; forStatementId: string | null; promisedOn: string; expectedBy: string | null;
  reference: string | null; notes: string | null; status: PromisedCreditStatus;
  checkedStatementId: string | null; checkedAt: string | null; checkNote: string | null;
}
export interface PromisedCreditFields { amount: number; reason: string; promisedOn: string; expectedBy?: string | null; forStatementId?: string | null; reference?: string | null; notes?: string | null }
const creditOf = (c: any): PromisedCreditT => ({ ...c, amount: Number(c.amount) });
export const getPromisedCredits = (accountId: string) => api.get<any[]>(`/utilities/${accountId}/credits`).then(r => r.data.map(creditOf));
export const addPromisedCredit = (accountId: string, data: PromisedCreditFields) => api.post<any[]>(`/utilities/${accountId}/credits`, data).then(r => r.data.map(creditOf));
export const updatePromisedCredit = (accountId: string, creditId: string, data: Partial<PromisedCreditFields> & { status?: 'PENDING' | 'APPLIED' | 'CANCELLED' }) =>
  api.patch<any[]>(`/utilities/${accountId}/credits/${creditId}`, data).then(r => r.data.map(creditOf));
export const deletePromisedCredit = (accountId: string, creditId: string) => api.delete<any[]>(`/utilities/${accountId}/credits/${creditId}`).then(r => r.data.map(creditOf));
export const getFinanced = (accountId: string) =>
  api.get<{ items: FinancedItem[]; summary: { count: number; monthly: number; remaining: number; lastPayoff: string | null } }>('/financed', { params: { accountId } }).then(r => r.data);
export const addFinanced = (accountId: string, f: FinancedFields) => api.post('/financed', { accountId, ...f }).then(r => r.data);
export const updateFinanced = (id: string, f: Partial<FinancedFields> & { paidOff?: boolean }) => api.patch(`/financed/${id}`, f).then(r => r.data);
export const deleteFinanced = (id: string) => api.delete(`/financed/${id}`);
/** The carrier's equipment page or a bill read into items; nothing saved. */
export const readFinanced = (accountId: string, files: FilePayload[]) =>
  api.post<{ asOf: string; items: Omit<FinancedFields, 'asOf' | 'notes'>[] }>('/financed/read', { accountId, files }, { timeout: 180_000 }).then(r => r.data);
/** Where the account's latest fetch stands: light, polled while Sync runs. */
export const getSyncStatus = (id: string) => api.get<SyncStatus>(`/utilities/${id}/sync-status`).then(r => r.data);
/** Stop a fetch that is queued or running for this account. */
export const cancelFetch = (id: string) => api.post<{ cancelled: number }>(`/utilities/${id}/cancel-fetch`).then(r => r.data);
// The verification code a portal sent, for the portal agent waiting on it.
export const submitPortalCode = (id: string, code: string) => api.post(`/utilities/${id}/portal-code`, { code });
export const revealUtilityAccountNumber = (id: string) =>
  api.get<{ accountNumber: string | null }>(`/utilities/${id}/account-number`).then(r => r.data);
export const getUtilityUsername = (id: string) =>
  api.get<{ username: string | null }>(`/utilities/${id}/username`).then(r => r.data);
export const getUtilityPassword = (id: string) =>
  api.get<{ password: string | null }>(`/utilities/${id}/password`).then(r => r.data);

// Statements
export const getStatements = (params: { utilityAccountId?: string; propertyId?: string }) =>
  api.get<Statement[]>('/statements', { params }).then(r => r.data);
export const getStatementDownloadUrl = (id: string) =>
  api.get<{ url: string }>(`/statements/${id}/download`).then(r => r.data);
export const deleteStatement = (id: string) =>
  api.delete<{ success: boolean }>(`/statements/${id}`).then(r => r.data);
export const patchStatement = (id: string, data: {
  amountPaid?: number | null; statementDate?: string; dueDate?: string | null;
  amountDue?: number | null; chargesExcludingFees?: number | null;
  penaltiesFees?: number | null; pastDueCarried?: number | null; notes?: string | null;
  paidOverride?: 'UNPAID' | 'PAID' | null;
}) => api.patch<Statement>(`/statements/${id}`, data).then(r => r.data);
/** The owner says this bill is not paid: undoes Mark paid and pins it open. */
export const markStatementUnpaid = (id: string) =>
  api.post<Statement & { removedMarkPaid: number }>(`/statements/${id}/unpaid`).then(r => r.data);
export const createStatement = (data: {
  utilityAccountId: string; statementDate: string; dueDate?: string | null;
  amountDue?: number | null; amountPaid?: number | null; chargesExcludingFees?: number | null;
  penaltiesFees?: number | null; pastDueCarried?: number | null; notes?: string | null;
}) => api.post<Statement>('/statements', data).then(r => r.data);
/** Late fees a provider added after a bill and carried into the next bill's previous balance (services/carriedFees.ts). */
export interface CarriedFeeRow {
  accountId: string; propertyId: string; provider: string; last4: string | null; property: string;
  statementId: string; statementDate: string; billTotal: number | null;
  nextStatementDate: string; nextCarried: number | null; nextPaymentsShown: number | null;
  /** The fee recorded on the bill; null for a difference too large to call a fee. */
  fee: number | null; unexplained: number | null;
}
export const getCarriedFees = () => api.get<{ rows: CarriedFeeRow[]; total: number }>('/statements/carried-fees').then(r => r.data);
export const scanCarriedFees = () => api.post<{ accounts: number; changed: number; fees: number; total: number; unexplained: number }>('/statements/carried-fees/scan').then(r => r.data);
export const getStatementsSummary = (params?: { propertyId?: string; utilityAccountId?: string }) =>
  api.get<StatementSummaryRow[]>('/statements/summary', { params }).then(r => r.data);

// The bills sheet: every active account by property, with its bills and payments.
export interface BillsSheetStatement {
  id: string; statementDate: string; dueDate: string | null; amountDue: number | null; amountPaid: number | null;
  pastDueCarried: number | null; balance: number | null; trueUpDeferred: number | null; paymentPlanAmount: number | null;
  paidOverride: 'PAID' | 'UNPAID' | null; isScheduled: boolean; isDownPayment: boolean; hasPdf: boolean;
  /** YYYY-MM it is named and placed under (the month billed, two in one month told apart); 2 for the later of two left in one month. */
  billMonth?: string | null; billNth?: number | null;
}
export interface BillsSheetAccount {
  /** The property it is filed on (for a personal bill, not the section it shows in). */
  propertyId: string;
  id: string; providerName: string; category: string; billingCadence: string; last4: string | null; serves: string | null;
  /** On the provider's autopay: its bills from autopaySince are recorded paid on their autopay day. */
  autopay?: boolean; autopaySince?: string | null;
  notes: string | null; website: string | null; statements: BillsSheetStatement[]; payments: any[];
}
export interface BillsSheet { properties: { id: string; name: string; address: string; city: string; state: string; accounts: BillsSheetAccount[]; /** The Personal section: the owner's own bills. */ personal?: boolean }[] }
export const getBillsSheet = (propertyId?: string) =>
  api.get<BillsSheet>('/bills', { params: { propertyId } }).then(r => r.data);
// Catching up: loan months and old bills marked paid on the owner's word, and undone in one stroke.
export interface CatchUpLoan { loanId: string; lender: string; loanType: string; isPersonal: boolean; property: string | null; dueDay: number | null; expected: number; missing: { month: string; amount: number }[] }
export const getCatchUpLoans = (through: string) =>
  api.get<{ loans: CatchUpLoan[]; lastCatchUp: string | null }>('/catch-up/loans', { params: { through } }).then(r => r.data);
export interface RentCatchUp {
  ready: { leaseId: string; tenant: string; property: string; months: { month: string; amount: number }[] }[];
  review: { leaseId: string; tenant: string; property: string; reason: string; arrears: number }[];
  lastCatchUp: string | null;
}
// Check statements against their PDFs (backend services/statementAudit.ts).
export interface StatementAuditFinding {
  accountId: string; propertyId: string; provider: string; property: string; last4: string | null;
  statementId: string; statementDate: string;
  field: 'charge' | 'pastDue' | 'total' | 'dueDate' | 'payments' | 'unreadable';
  stored: number | string | null; read: number | string | null;
  ownerEdited: boolean; fixable: boolean; note?: string;
}
export interface StatementAudit {
  startedAt: string; finishedAt: string | null; accounts: number; total: number; checked: number; failed: number;
  perAccount: number; findings: StatementAuditFinding[]; fixed: string[]; running: boolean;
}
export const getStatementAudit = () => api.get<StatementAudit | null>('/statements/audit').then(r => r.data);
export const startStatementAudit = (data: { perAccount?: number; accountIds?: string[] } = {}) =>
  api.post<{ count: number }>('/statements/audit', data).then(r => r.data);
export const fixAuditedStatement = (statementId: string) =>
  api.post<{ outcome: string }>('/statements/audit/fix', { statementId }).then(r => r.data);
export const getRentCatchUp = (through: string) => api.get<RentCatchUp>('/catch-up/rent', { params: { through } }).then(r => r.data);
export const runRentCatchUp = (through: string, leaseIds: string[]) => api.post<{ rentPayments: number; leases: number }>('/catch-up/rent', { through, leaseIds }).then(r => r.data);
export const undoRentCatchUp = () => api.post<{ rentPayments: number }>('/catch-up/rent/undo').then(r => r.data);
export const runCatchUp = (data: { through: string; loanIds: string[]; statementIds: string[] }) =>
  api.post<{ loanPayments: number; bills: number }>('/catch-up', data).then(r => r.data);
export const undoCatchUp = () => api.post<{ loanPayments: number; bills: number }>('/catch-up/undo').then(r => r.data);

// The cost ledger: what each property cost, by type and month (charged when due, paid when paid).
export type CostType = 'UTILITIES' | 'INSURANCE' | 'PROPERTY_TAX' | 'HOA' | 'MAINTENANCE' | 'MANAGEMENT' | 'OTHER' | 'DEBT_SERVICE' | 'CAPITAL';
export interface CostLine {
  key: string; type: CostType; source: 'account' | 'expense' | 'loan' | 'tax' | 'policy'; propertyId: string;
  label: string; sub: string | null; link: string | null;
  months: Record<string, { charged: number; paid: number }>;
  items?: { date: string; label: string; charged: number; paid: number; expenseId?: string }[];
}
export interface CostLedger { months: string[]; properties: { id: string; name: string; sold: boolean }[]; lines: CostLine[] }
export const getCosts = (from: string, to: string, propertyId?: string) =>
  api.get<CostLedger>('/costs', { params: { from, to, propertyId } }).then(r => r.data);

// The Finances overview: rent against costs by type, NOI, loans and cash flow, per property and month, actual beside expected.
/** `outlook` is what the month comes to: charged once it has ended, expected ahead, this month what is billed with the rest expected. */
export interface OverviewCell { expected: number; charged: number; paid: number; outlook: number }
/** `expected` is the rent roll; `likely`, from this month on, what the tenants are likely to pay. */
export interface OverviewMonth { rent: { expected: number; received: number; likely: number | null }; types: Partial<Record<CostType, OverviewCell>> }
export interface FinanceOverview {
  year: number; months: string[]; thisMonth: string;
  properties: { id: string; name: string; sold: boolean; months: Record<string, OverviewMonth> }[];
}
export const getFinanceOverview = (year: number, propertyId?: string) =>
  api.get<FinanceOverview>('/finance/overview', { params: { year, propertyId } }).then(r => r.data);

// The forecast (services/forecast.ts): what each tenant is likely to pay, what each cost is expected to be, and how close both have been.
export interface RentForecast {
  month: string; due: number; received: number; likely: number; rent: number; back: number; owed: number;
  status: 'IN' | 'FULL' | 'PART' | 'NONE';
  basis: 'RECORD' | 'NEW' | 'NO_RECORD' | 'STOPPED' | 'EVICTION' | 'OWNER';
  why: string;
}
export interface TenantForecast {
  leaseId: string; tenant: string; tenantId: string | null; unit: string | null; propertyId: string; property: string;
  months: Record<string, RentForecast>;
  record: { month: string; due: number; paid: number; state: 'full' | 'part' | 'none' }[];
  figures: { month: string | null; amount: number; note: string | null }[];
}
export interface CostForecast {
  key: string; propertyId: string; type: CostType; source: CostLine['source']; label: string; sub: string | null; link: string | null;
  months: Record<string, { expected: number; charged: number; paid: number; outlook: number; how: string }>;
  usual: { low: number; typical: number; high: number; months: number } | null;
  history: { month: string; charged: number }[];
}
export interface ForecastReportMonth { month: string; rent: { forecast: number; roll: number; actual: number }; costs: Partial<Record<CostType, { expected: number; actual: number }>> }
export interface Forecast {
  today: string; thisMonth: string; months: string[];
  properties: { id: string; name: string; sold: boolean }[];
  tenants: TenantForecast[]; costs: CostForecast[];
  report: { rentMonths: string[]; properties: Record<string, ForecastReportMonth[]> } | null;
}
export const getForecast = (from: string, opts: { count?: number; propertyId?: string; report?: boolean } = {}) =>
  api.get<Forecast>('/finance/forecast', { params: { from, count: opts.count, propertyId: opts.propertyId, report: opts.report ? 1 : undefined } }).then(r => r.data);
/** The owner's own figure for a tenant: `month` null = every month; `amount` null goes back to their record. */
export const setRentFigure = (leaseId: string, data: { month: string | null; amount: number | null; note?: string | null }) =>
  api.put<{ ok: true }>(`/finance/forecast/rent/${leaseId}`, data).then(r => r.data);

// Price changes: rent, each bill, insurance and property tax over time (services/priceChanges.ts).
export type PriceKind = 'rent' | 'bill' | 'insurance' | 'tax';
export interface PriceSeries {
  id: string; kind: PriceKind; title: string; detail: string | null;
  property: { id: string; name: string }; grain: 'month' | 'year';
  points: { at: string; value: number }[];
  change: { pct: number | null; from: number; to: number; basis: string } | null;
  link: string;
}
export const getPriceChanges = (propertyId?: string) =>
  api.get<{ series: PriceSeries[]; thisMonth: string }>('/price-changes', { params: { propertyId } }).then(r => r.data);

// Utility payments
export const getPayments = (params: { utilityAccountId?: string; propertyId?: string }) =>
  api.get<Payment[]>('/payments', { params }).then(r => r.data);
/** One bill payment as it left the account: the parts split over several bills are one. */
export interface PaidFromPayment {
  id: string; ids: string[]; date: string; at: string; amount: number; fee: number; status: string; accountId: string | null; /** Sollux found the account among the bank's own lines. */ byBank: boolean;
  company: string; group: string; category: string; personal: boolean; utilityAccountId: string; propertyId: string; property: string;
  bills: number; bill: { statementDate: string | null; billingPeriodEnd: string | null; dueDate: string | null } | null; method: string | null; confirmation: string | null; notes: string | null;
  /** Where this bill account is usually paid from, when this payment's account is not known. */ usual: string | null;
}
export interface PaidFromAccount {
  id: string; ids: string[]; name: string; last4: string | null; bank: string | null; accountType: BankAccount['accountType']; ownerLabel: string | null; cardNetwork: string | null; isActive: boolean; connected: boolean;
  last: { date: string; at: string; company: string; amount: number } | null;
}
export interface PaidFromT { from: string; to: string; payments: PaidFromPayment[]; accounts: PaidFromAccount[]; canLook: boolean }
/** The bills paid between two days, with the account or card each came from. */
export const getPaidFrom = (from: string, to: string) => api.get<PaidFromT>('/payments/paid-from', { params: { from, to } }).then(r => r.data);
export const setPaidFrom = (items: { ids: string[]; accountId: string | null }[]) => api.post<{ set: number }>('/payments/paid-from', { items }).then(r => r.data);
/** Look among the bank's lines since a day for the payments with no account. */
export const findPaidFrom = (from: string) => api.post<{ found: number; notes: string[] }>('/payments/paid-from/find', { from }, { timeout: 120_000 }).then(r => r.data);
export const updatePayment = (id: string, data: any) =>
  api.patch<Payment>(`/payments/${id}`, data).then(r => r.data);
export const deletePayment = (id: string) =>
  api.delete(`/payments/${id}`);
export const createPayment = (data: any) =>
  api.post<Payment>('/payments', data).then(r => r.data);
// One real payment covering several bills: one row per bill, sharing a splitGroupId.
export const createSplitPayment = (data: any & { allocations: { statementId: string | null; amount: number; towardPlan?: boolean }[] }) =>
  api.post<Payment[]>('/payments/split', data).then(r => r.data);

// Where the owner can save: each finding a dollar figure a year, from the owner's own records.
export interface Saving {
  kind: 'LATE_FEES' | 'CARD_FEES' | 'RISING_BILL' | 'INSURANCE_UP' | 'IDLE_SERVICE' | 'DUPLICATE_SERVICE' | 'HIGH_RATE_LOAN';
  title: string; detail: string; action: string; perYear: number; propertyId: string | null; propertyName: string | null; link: string | null;
}
export interface SavingsTactic { title: string; how: string; perYear: number | null; effort: 'call' | 'online' | 'form' | 'switch'; confidence: 'high' | 'medium' | 'low'; source: string | null }
export interface CompanyResearch { provider: string; category: string; state: string; accounts: number; properties: string[]; monthly: number; lateFees12: number; tactics: SavingsTactic[]; error?: string }
export interface InsuranceCheck {
  propertyId: string; propertyName: string; paying: number; carriers: string[]; low: number; high: number; typical: number;
  basis: string; contacts: string[]; sources: { title: string; url: string }[]; high_: boolean; error?: string;
}
export interface SavingsResearch { at: string; running: boolean; done: number; total: number; current: string | null; results: CompanyResearch[]; insurance?: InsuranceCheck[] }
export const getSavings = () => api.get<{ savings: Saving[]; total: number; research: SavingsResearch | null }>('/insights/savings').then(r => r.data);
export const startSavingsResearch = () => api.post<{ started: boolean; research: SavingsResearch | null }>('/insights/savings/research').then(r => r.data);

// Insights
// Run the nightly bookkeeper now; findings land as insights.
export const runBookkeeper = () =>
  api.post<{ raised: number; refreshed: number; cleared: number; count: number }>('/insights/bookkeeper/run').then(r => r.data);
export const getInsights = (params?: { propertyId?: string; severity?: string; type?: string; unread?: boolean; limit?: number }) =>
  api.get<AIInsight[]>('/insights', { params }).then(r => r.data);
export const markInsightRead = (id: string) =>
  api.patch<AIInsight>(`/insights/${id}/read`).then(r => r.data);
export const dismissInsight = (id: string) =>
  api.patch<AIInsight>(`/insights/${id}/dismiss`).then(r => r.data);
export const markAllInsightsRead = () =>
  api.patch<{ count: number }>('/insights/read-all').then(r => r.data);
export const dismissAllInfoInsights = () =>
  api.patch<{ count: number }>('/insights/dismiss-info').then(r => r.data);

// Notifications
export const getNotificationPreferences = () =>
  api.get('/notifications/preferences').then(r => r.data);
export const updateNotificationPreferences = (data: any) =>
  api.patch('/notifications/preferences', data).then(r => r.data);

// Gmail
export const getGmailConnectUrl = () =>
  api.post<{ url: string }>('/gmail/connect').then(r => r.data);
export interface GmailMailbox { id: string; email: string; label?: string | null; lastScanAt?: string | null; lastScanError?: string | null; backfillFrom?: string | null; backlog?: number | null }
export const getGmailStatus = () =>
  api.get<{ connected: boolean; accounts: GmailMailbox[] }>('/gmail/status').then(r => r.data);
export interface InboxActivity {
  messages: { id: string; mailbox: string; fromAddress: string | null; subject: string | null; receivedAt: string | null; outcome: string; detail: string | null; utilityAccountId: string | null; importJobId: string | null; createdAt: string }[];
  lastJob: { id: string; source?: string; label?: string | null; finishedAt: string | null; autoImported: number; needsReview: number; errorLog: string | null } | null;
  last30Days: Record<string, number>;
  // Accounts billed monthly / every two months with no bill for longer than that.
  quietAccounts?: { utilityAccountId: string; propertyId: string; provider: string; property: string; lastBill: string | null; days: number }[];
}
export const getInboxActivity = (opts: { skipped?: boolean } = {}) =>
  api.get<InboxActivity>('/gmail/inbox', { params: opts.skipped ? { skipped: 1 } : {} }).then(r => r.data);
export const syncInbox = (tokenId?: string, backfillDays?: number) =>
  api.post<{ jobId: string; accounts: number }>('/gmail/sync', { tokenId, backfillDays }).then(r => r.data);
// With s3Keys, only those cards leave the review list; without, the whole list is done.
export const markInboxReviewed = (jobId: string, s3Keys?: string[]) => api.post(`/gmail/inbox/reviewed/${jobId}`, s3Keys ? { s3Keys } : {});
// Statements that are one bill filed twice (a summary email beside the PDF statement).
export interface DuplicateStatementPair {
  keepId: string; dropId: string; utilityAccountId: string; propertyId: string; provider: string; property: string;
  amount: number | null; dueDate: string | null;
  keep: { statementDate: string; hasPeriod: boolean }; drop: { statementDate: string; hasPeriod: boolean };
}
export const getDuplicateStatements = () => api.get<DuplicateStatementPair[]>('/statements/duplicates').then(r => r.data);
export const mergeDuplicateStatements = (body: { all?: boolean; pairs?: { keepId: string; dropId: string }[] }) =>
  api.post<{ merged: number }>('/statements/duplicates/merge', body).then(r => r.data);

// Google Drive
export const getDriveConnectUrl = () =>
  api.post<{ url: string }>('/drive/connect').then(r => r.data);
export const getDriveStatus = () =>
  api.get<{ connected: boolean; accounts: { id: string; email: string }[] }>('/drive/status').then(r => r.data);
export const getDriveAccessToken = (tokenId: string) =>
  api.get<{ accessToken: string }>('/drive/access-token', { params: { tokenId } }).then(r => r.data);
export const startDriveImport = (
  tokenId: string,
  // method defaults to free regex parsing server-side; 'ai' bills per PDF.
  selection: { folderId?: string; fileIds?: string[]; folderName?: string; method?: 'ai' | 'regex' }
) =>
  api.post<{ jobId: string }>('/drive/import', { tokenId, ...selection }).then(r => r.data);
export const getDriveImportJob = (jobId: string) =>
  api.get(`/drive/jobs/${jobId}`).then(r => r.data);

// Payment plans
export const getPaymentPlan = (utilityAccountId: string) =>
  api.get(`/utilities/${utilityAccountId}/payment-plan`).then(r => r.data).catch(() => null);
export const createPaymentPlan = (utilityAccountId: string, data: {
  totalAmount: number; monthlyAmount: number; installmentFee?: number | null; downPayment?: number | null; startDate: string; description?: string; installmentsMade?: number;
  /** When the down payment is due (YYYY-MM-DD), and whether it is paid already: unpaid, it stays on the plan until a payment pays it. */
  downPaymentDue?: string | null; downPaymentPaid?: boolean;
  /** Where the leftover goes when the amount is not a whole number of installments: LAST, FIRST, OWN or an installment's number. */
  remainderOn?: string | null;
}) => api.post(`/utilities/${utilityAccountId}/payment-plan`, data).then(r => r.data);
export const updatePaymentPlan = (utilityAccountId: string, data: {
  applyPayment?: number; remainingBalance?: number; monthlyAmount?: number; installmentFee?: number | null;
  status?: string; description?: string;
  /** The down payment still due was paid outside a logged payment: off the plan now. */
  downPaymentPaid?: boolean;
  /** Ended before it was paid off: by the owner, or the provider (missed installments); on a date (YYYY-MM-DD). */
  cancel?: { by: 'OWNER' | 'PROVIDER'; reason?: string | null; on?: string | null };
  /** A cancelled plan back in force. */
  reinstate?: boolean;
}) => api.patch(`/utilities/${utilityAccountId}/payment-plan`, data).then(r => r.data);
/** The arrangement is still in force: the signs that the provider cancelled it are not asked about again (backend services/planCheck.ts). */
export const planStillOn = (utilityAccountId: string) =>
  api.post<{ ok: boolean }>(`/utilities/${utilityAccountId}/payment-plan/still-on`).then(r => r.data);
export const deletePaymentPlan = (utilityAccountId: string) =>
  api.delete(`/utilities/${utilityAccountId}/payment-plan`);

// The individual loans under one serviced account. Each call returns the
// parent loan with its components and refreshed totals.
export type LoanComponentInput = Partial<Omit<LoanComponent, 'id' | 'loanId' | 'sortOrder'>> & { label: string };
export const addLoanComponent = (loanId: string, data: LoanComponentInput) =>
  api.post<Loan>(`/loans/${loanId}/components`, data).then(r => r.data);
export const updateLoanComponent = (loanId: string, componentId: string, data: Partial<LoanComponentInput>) =>
  api.patch<Loan>(`/loans/${loanId}/components/${componentId}`, data).then(r => r.data);
export const deleteLoanComponent = (loanId: string, componentId: string) =>
  api.delete<Loan>(`/loans/${loanId}/components/${componentId}`).then(r => r.data);

// Loan linked to utility account
export const upsertUtilityLoan = (utilityAccountId: string, data: Record<string, unknown>) =>
  api.put(`/utilities/${utilityAccountId}/loan`, data).then(r => r.data);
// The account's bills checked against their PDFs now with the free readers: what changed and what was left.
export interface AccountRecheckLine { statementId: string; statementDate: string; outcome: 'fixed' | 'same' | 'not-read' | 'owner-edited' | 'email'; before?: { charge: number; carried: number | null }; after?: { charge: number; carried: number | null; total: number } }
export interface AccountRecheckResult {
  lines: AccountRecheckLine[]; fixed: number; ownerEdited: number; notRead: number; emailSplit: number; feesRemoved: number;
  loan: { balance: number | null; rate: number | null; payment: number | null; dueDay: number | null } | { none: string } | null;
}
/** A payment autopay takes (or took) on a bill: the bill's due date, the day it is drawn, the amount. */
export interface AutopayLine { statementId: string; dueDate: string; date: string; amount: number }
/**
 * Put an account on the provider's autopay (or take it off): each bill due from `since` is recorded paid on
 * its autopay day. `preview` says which bills that records now, saving nothing.
 */
/**
 * A bill from the start autopay leaves, and why: the owner marked it, deleted autopay's record of it,
 * logged payments already pay it, or the provider's next bill still carries it as past due (not taken).
 */
export interface AutopaySkip {
  statementId: string; dueDate: string; amount: number;
  reason: 'marked-paid' | 'marked-unpaid' | 'removed' | 'replaced' | 'returned' | 'no-amount' | 'carried' | 'covered';
  carriedBy?: { statementId: string; statementDate: string; pastDue: number };
}
/** `force`: bills the owner says autopay paid although they marked them unpaid or deleted the record. */
export const setUtilityAutopay = (id: string, body: { autopay: boolean; bankAccountId?: string | null; daysBefore?: number; since?: string | null; preview?: boolean; force?: string[] }) =>
  api.put<{ recorded: AutopayLine[]; skipped?: AutopaySkip[] }>(`/utilities/${id}/autopay`, body).then(r => r.data);
export const recheckAccount = (utilityAccountId: string, includeOwnerEdited = false) =>
  api.post<AccountRecheckResult>(`/utilities/${utilityAccountId}/recheck`, { includeOwnerEdited }, { timeout: 180_000 }).then(r => r.data);
export const deleteUtilityLoan = (utilityAccountId: string) =>
  api.delete(`/utilities/${utilityAccountId}/loan`);

// Bank Accounts
export const getBankAccounts = () =>
  api.get<BankAccount[]>('/bank-accounts').then(r => r.data);
export const createBankAccount = (data: Partial<BankAccount>) =>
  api.post<BankAccount>('/bank-accounts', data).then(r => r.data);
export const updateBankAccount = (id: string, data: Partial<BankAccount>) =>
  api.patch<BankAccount>(`/bank-accounts/${id}`, data).then(r => r.data);
export const deleteBankAccount = (id: string) =>
  api.delete(`/bank-accounts/${id}`);
export const recordBankBalance = (id: string, data: { balance: number; creditLimit?: number; asOfDate?: string; notes?: string }) =>
  api.post(`/bank-accounts/${id}/balance`, data).then(r => r.data);

// Pending outflows and the pay planner
/** Every uncleared pending item, both ways (cleared=true adds the recently cleared). */
export const getPendingMoney = (cleared = false) => api.get<PendingOutflow[]>('/bank-accounts/pending', { params: cleared ? { cleared: '1' } : {} }).then(r => r.data);
export const addPendingOutflow = (bankAccountId: string, data: { amount: number; description: string; kind?: PendingOutflowKind; direction?: 'IN' | 'OUT'; expectedDate?: string | null; loanId?: string | null; notes?: string | null }) =>
  api.post<PendingOutflow>(`/bank-accounts/${bankAccountId}/pending`, data).then(r => r.data);
export const updatePendingOutflow = (id: string, data: Partial<Pick<PendingOutflow, 'amount' | 'description' | 'kind' | 'expectedDate' | 'cleared' | 'notes' | 'bankAccountId'>>) =>
  api.patch<PendingOutflow>(`/bank-accounts/pending/${id}`, data).then(r => r.data);
export const deletePendingOutflow = (id: string) =>
  api.delete(`/bank-accounts/pending/${id}`);
/** Where to pay exactly these loan payments from (Payments by month → select several): each from one account, deposits or a transfer where one comes up short. */
export const planLoanPayments = (loans: { loanId: string; amount: number; dueDate: string }[], choices?: { payment: string; account: string }[], fundsHeld?: Record<string, number>) =>
  api.post<PayPlan>('/pay-plan/loans', { loans, choices, fundsHeld }).then(r => r.data);
/** Several loans' payments logged at once; one already on record is skipped with the one it matches. */
export const logLoanPaymentsBatch = (items: ({ loanId: string; date: string; amount: number; billAmount?: number; status?: 'PAID'; periodMonth?: string; method?: string | null; pendingFrom?: string | null })[]) =>
  api.post<{ logged: { loanId: string; id: string; amount: number }[]; skipped: { loanId: string; lender: string; why: string }[] }>('/loans/batch-payments', { items }).then(r => r.data);
/** Where to pay the bills and loan months picked on the Bills page from: each account's bills (and each loan's months) as one payment. */
export const planBillPayments = (bills: { accountId: string; amount: number; dueDate: string }[], loans: { loanId: string; amount: number; dueDate: string }[], choices?: { payment: string; account: string }[], fundsHeld?: Record<string, number>) =>
  api.post<PayPlan>('/pay-plan/bills', { bills, loans, choices, fundsHeld }).then(r => r.data);
/** Several accounts' bills logged paid at once, each account one payment (split over its bills); one already on record is skipped. */
export const logBillPaymentsBatch = (items: { utilityAccountId: string; parts: { statementId: string; amount: number }[]; paymentDate: string; paymentMethod?: string | null; bankAccountId?: string | null; notes?: string | null; pendingFrom?: string | null }[]) =>
  api.post<{ logged: { utilityAccountId: string; ids: string[]; amount: number }[]; skipped: { utilityAccountId: string; provider: string; why: string }[] }>('/payments/batch', { items }).then(r => r.data);
export const getPayPlan = (params?: { days?: number; cushion?: number; utilities?: boolean }) =>
  api.get<PayPlan>('/pay-plan', { params: { days: params?.days, cushion: params?.cushion, utilities: params?.utilities === false ? '0' : undefined } }).then(r => r.data);

// Other Income
export const createOtherIncome = (data: Partial<OtherIncome>) =>
  api.post<OtherIncome>('/other-income', data).then(r => r.data);
export const deleteOtherIncome = (id: string) =>
  api.delete(`/other-income/${id}`);

// Budget
export const getBudgetMonthly = (year: number, month: number, includePersonal = false) =>
  api.get<BudgetSummary>('/budget/monthly', { params: { year, month, includePersonal } }).then(r => {
    // A server not updated yet sends only what was collected in all.
    const whole = (total: number, expected: number): RentReceived => ({ rent: Math.min(total, expected), fees: 0, over: Math.max(0, total - expected), pastDue: 0, total, ahead: 0, pending: 0, credits: 0, early: 0 });
    const rent = r.data.rent;
    return { ...r.data, rent: { ...rent, rows: rent.rows.map(x => ({ ...x, received: x.received ?? whole(x.collected, x.expected) })), received: rent.received ?? whole(rent.collected, rent.expected), offRoll: rent.offRoll ?? [] } };
  });
export const getBudgetDelinquency = () =>
  api.get<{ tenants: DelinquencyTenant[]; totalArrears: number; totalExpectedCollection: number }>('/budget/delinquency').then(r => r.data);
export const getBudgetForecast = (months = 6) =>
  api.get<BudgetForecast>('/budget/forecast', { params: { months } }).then(r => r.data);

// AI portfolio query
// Ask Sollux with tools: answers from live data; proposed payments run only on Confirm.
export interface AgentAction { tool: string; input: Record<string, unknown>; summary: string }
export interface SolluxAttachment { key: string; name: string }
export const askSollux = (messages: { role: 'user' | 'assistant'; content: string; attachments?: SolluxAttachment[] }[], today: string) =>
  api.post<{ answer: string; actions: AgentAction[] }>('/ai/agent', { messages, today }, { timeout: 360000 }).then(r => r.data);
export const attachToSollux = (files: { name: string; data: string }[]) =>
  api.post<{ attachments: SolluxAttachment[] }>('/ai/agent/attachments', { files }, { timeout: 180000 }).then(r => r.data.attachments);
export const confirmSolluxAction = (a: AgentAction) =>
  api.post<{ result: string }>('/ai/agent/confirm', { tool: a.tool, input: a.input }).then(r => r.data);

// Plaid bank sync
export const createPlaidLinkToken = () =>
  api.post<{ link_token: string }>('/plaid/link-token').then(r => r.data);
export const exchangePlaidToken = (public_token: string, metadata: any) =>
  api.post('/plaid/exchange-token', { public_token, metadata }).then(r => r.data);
export const getPlaidItems = () =>
  api.get<PlaidItem[]>('/plaid/items').then(r => r.data);
export const deletePlaidItem = (id: string) =>
  api.delete(`/plaid/items/${id}`);
export const syncPlaidBalances = () =>
  api.post<{ synced: number; failed: number }>('/plaid/sync').then(r => r.data);

// Incoming P2P transactions (rent via Zelle/Venmo/PayPal/Cash App)
export const getIncomingTransactions = (status?: IncomingTransactionStatus) =>
  api.get<IncomingTransaction[]>('/transactions', { params: status ? { status } : undefined }).then(r => r.data);
export const syncIncomingTransactions = () =>
  api.post<{ itemsSynced: number; added: number; errors: string[]; autoApplied: number; mailboxes: number; emailJobId: string | null; startedAt: string }>('/transactions/sync').then(r => r.data);
export const incomingEmailSyncState = (jobId: string, since: string) =>
  api.get<{ done: boolean; failed: string | null; payments: { subject: string | null; detail: string | null; receivedAt: string }[] }>(`/transactions/sync/email/${jobId}`, { params: { since } }).then(r => r.data);
export const matchIncomingTransaction = (id: string, leaseId: string | null) =>
  api.patch<IncomingTransaction>(`/transactions/${id}`, { leaseId }).then(r => r.data);
/** One payment split across rent, a late fee, the security deposit and utilities (backend services/paymentSplit.ts). */
export interface SplitParts {
  rent?: { amount: number; month: string } | null;
  /** Pays down back rent first. */
  backRent?: { amount: number; month: string } | null;
  /** Rent for the month after `month`. */
  nextMonth?: { amount: number; month: string } | null;
  lateFee?: { amount: number; month: string } | null;
  /** Something else the tenant paid for (lib/rentChargeKinds.ts), charged to the month and paid. */
  others?: { kind: string; amount: number; note?: string | null; month: string }[] | null;
  deposit?: { amount: number } | null;
  utilities?: { amount: number; invoiceId?: string | null } | null;
}
export interface SplitFacts {
  month: string; rent: number; rentOwed: number; feeOwed: number; leaseFee: number | null;
  deposit: number | null; depositOwed: number; arrears: number;
  invoices: { id: string; label: string; outstanding: number; status: string }[];
}
export const getSplitFacts = (leaseId: string, month: string) =>
  api.get<SplitFacts>(`/leases/${leaseId}/split-facts`, { params: { month } }).then(r => r.data);
/** A transfer on Incoming payments split as the owner typed. */
export const applyIncomingSplit = (id: string, parts: SplitParts) =>
  api.post(`/transactions/${id}/apply`, { as: 'split', parts }).then(r => r.data);
/** Log payment split as the owner typed. */
export const logSplitPayment = (body: { leaseId: string; amount: number; paidDate: string; method: string; bankAccountId?: string | null; notes?: string | null; parts: SplitParts }) =>
  api.post<{ note: string }>('/rent-payments/split', body).then(r => r.data);
export const applyIncomingTransaction = (id: string, forMonth?: string, extraTo?: 'next' | 'arrears' | 'utilities', as?: 'rent' | 'utilities' | 'deposit', invoiceId?: string | null, depositAmount?: number) =>
  api.post<IncomingTransaction>(`/transactions/${id}/apply`, {
    ...(forMonth ? { forMonth } : {}), ...(extraTo ? { extraTo } : {}),
    ...(as === 'utilities' ? { as, ...(invoiceId ? { invoiceId } : {}) } : {}),
    ...(as === 'deposit' ? { as, ...(depositAmount != null ? { depositAmount } : {}) } : {}),
  }).then(r => r.data);
export const ignoreIncomingTransaction = (id: string) =>
  api.post<IncomingTransaction>(`/transactions/${id}/ignore`).then(r => r.data);
export const unignoreIncomingTransaction = (id: string) =>
  api.post<IncomingTransaction>(`/transactions/${id}/unignore`).then(r => r.data);
// Applied by mistake: what it logged is removed and it is back in the list, unmatched (routes/transactions.ts /undo).
export const undoIncomingTransaction = (id: string) =>
  api.post<IncomingTransaction & { removed: number; kept: number }>(`/transactions/${id}/undo`).then(r => r.data);

// Outgoing transactions (hardware-store expenses, utility bill payments)
export const getOutgoingTransactions = (opts: { status?: IncomingTransactionStatus | IncomingTransactionStatus[]; matchType?: string; days?: number } = {}) =>
  api.get<OutgoingTransaction[]>('/expense-transactions', {
    params: { ...(opts.status ? { status: ([] as string[]).concat(opts.status).join(',') } : {}), ...(opts.matchType ? { matchType: opts.matchType } : {}), ...(opts.days ? { days: opts.days } : {}) },
  }).then(r => r.data);
export const syncOutgoingTransactions = () =>
  api.post<{ itemsSynced: number; added: number; errors: string[] }>('/expense-transactions/sync').then(r => r.data);
export const matchOutgoingTransaction = (id: string, data: {
  propertyId?: string | null; category?: string | null; utilityAccountId?: string | null; statementId?: string | null; loanId?: string | null;
}) => api.patch<OutgoingTransaction>(`/expense-transactions/${id}`, data).then(r => r.data);
export const getLoanCandidates = (id: string) =>
  api.get<{ loanId: string; lender: string; property?: string | null; expected: number; likely: boolean }[]>(`/expense-transactions/${id}/loan-candidates`).then(r => r.data);
export const getUtilityCandidates = (id: string) =>
  api.get<UtilityCandidate[]>(`/expense-transactions/${id}/utility-candidates`).then(r => r.data);
/** A loan payment is logged for `periodMonth` (YYYY-MM) when given, else the month its memo names or its due date. */
export const applyOutgoingTransaction = (id: string, periodMonth?: string) =>
  api.post<OutgoingTransaction>(`/expense-transactions/${id}/apply`, periodMonth ? { periodMonth } : {}).then(r => r.data);
export const ignoreOutgoingTransaction = (id: string) =>
  api.post<OutgoingTransaction>(`/expense-transactions/${id}/ignore`).then(r => r.data);
export const restoreOutgoingTransaction = (id: string) =>
  api.post<OutgoingTransaction>(`/expense-transactions/${id}/restore`).then(r => r.data);

export interface PlaidItem {
  id: string;
  institutionName: string;
  institutionId: string;
  isActive: boolean;
  lastSyncedAt: string | null;
  accounts: Array<{
    id: string;
    name: string;
    last4: string | null;
    ownerLabel: string | null;
    accountType: string;
    isActive: boolean;
    watchForRentPayments?: boolean;
    watchForExpenses?: boolean;
    plaidAccountId?: string | null;
    balances: Array<{
      balance: number;
      available: number | null;
      creditLimit: number | null;
      asOfDate: string;
      source: string | null;
    }>;
  }>;
}

// Turnover — tenancy history, vacancy gaps and lost rent, derived from leases.
export const getTurnover = (params?: { propertyId?: string }) =>
  api.get<TurnoverReport>('/turnover', { params }).then(r => r.data);

// ── Cost settings ────────────────────────────────────────
// What counts as operating cost. Stored on the account, not the browser, so
// the figures agree wherever they are computed.
export interface CostSettings {
  includePenaltiesInOperating: boolean;
  includePaymentPlanInOperating: boolean;
}
export const getCostSettings = () =>
  api.get<CostSettings>('/settings').then(r => r.data);
export const updateCostSettings = (data: Partial<CostSettings>) =>
  api.patch<CostSettings>('/settings', data).then(r => r.data);

// ── Payment priorities ───────────────────────────────────
// What to pay first, and what lateness has cost. Separate from the utility
// endpoints deliberately: those report cost, these report exposure.
export interface AccountPriority {
  accountId: string;
  propertyId: string;
  propertyName: string;
  providerName: string;
  serviceLabel: string | null;
  category: string;
  balanceToCurrent: number;
  currentCharges: number;
  pastDue: number;
  paymentPlan: { monthlyAmount: number; installmentFee: number; remainingBalance: number; endDate: string | null; description: string | null; downPaymentDue?: { amount: number; due: string } | null } | null;
  onPlan: number;
  installmentBilled: boolean;
  totalAccountBalance: number | null;
  trueUp: { deferredThisBill: number; balance: number | null; date: string | null } | null;
  payThisMonth: number;
  dueDate: string | null;
  penaltyDate: string | null;
  penaltyDateIsEstimate: boolean;
  daysUntilPenalty: number | null;
  feeBehaviour: 'charges_every_time' | 'charges_sometimes' | 'never_charged' | 'unknown';
  billsWithFees: number;
  billsSeen: number;
  averageFee: number;
  totalFeesPaid: number;
  knownNextFee: number | null;
  feeSource: 'your_rule' | 'stated_on_bill' | 'history' | 'none';
  shutoffDate: string | null;
  daysUntilShutoff: number | null;
  typicalGraceDays: number | null;
  urgencyScore: number;
  reasons: string[];
}

export interface FeeSummary {
  totalFeesPaid: number;
  billsWithFees: number;
  byProvider: { providerName: string; propertyName: string; accountId: string; total: number; count: number }[];
  byMonth: { month: string; total: number }[];
}

export const getPaymentPriorities = (propertyId?: string) =>
  api.get<AccountPriority[]>('/priorities', { params: propertyId ? { propertyId } : {} }).then(r => r.data);
export const getFeeSummary = (months?: number) =>
  api.get<FeeSummary>('/priorities/fees', { params: months ? { months } : {} }).then(r => r.data);

// ── Charge analytics ─────────────────────────────────────
export interface ChargeLineSeries {
  label: string;
  isFee: boolean;
  months: { month: string; amount: number }[];
  total: number;
  average: number;
  latest: number | null;
  first: string | null;
  last: string | null;
  changePercent: number | null;
}
export interface ChargeAnalytics {
  accountId: string;
  providerName: string;
  monthsCovered: number;
  lines: ChargeLineSeries[];
  byMonth: { month: string; total: number; itemised: number }[];
  yearToDate: number;
  notable: string[];
}
export interface AgingReconciliation {
  reported: { current: number; days30: number; days60: number; days90plus: number } | null;
  reportedAsOf: string | null;
  derived: { current: number; days30: number; days60: number; days90plus: number };
  differences: { bucket: string; reported: number; derived: number; difference: number }[];
  findings: string[];
}
export const getChargeAnalytics = (accountId: string, months?: number) =>
  api.get<ChargeAnalytics>(`/analytics/charges/${accountId}`, { params: months ? { months } : {} }).then(r => r.data);
export const getAgingReconciliation = (accountId: string) =>
  api.get<AgingReconciliation>(`/analytics/aging/${accountId}`).then(r => r.data);

// Slim per-account billing history for the portfolio spend figures. The
// properties list carries one statement per account, which cannot produce an
// average.
export const getSpendData = () =>
  api.get<any[]>('/properties/spend-data').then(r => r.data);

// ── ClickUp ─────────────────────────────────────────────────────────────────
export interface ClickUpStatus {
  connected: boolean;
  user?: string | null;
  team?: { id: string; name: string | null } | null;
  space?: { id: string; name: string | null } | null;
  folder?: { id: string; name: string | null } | null;
  syncBills?: boolean;
  webhook?: boolean;
}
export interface ClickUpTask {
  id: string;
  name: string;
  description?: string;
  status: { status: string; type: string; color?: string };
  priority: { id: string; priority: string } | null;
  due_date: string | null;
  date_created: string;
  date_updated: string;
  date_closed: string | null;
  url: string;
  tags: { name: string }[];
  assignees: { id: number; username: string; initials?: string; profilePicture?: string | null }[];
}
export interface ClickUpTaskGroup { propertyId: string; propertyName: string; listId: string; tasks: ClickUpTask[] }

export const getClickUpStatus = () => api.get<ClickUpStatus>('/clickup/status').then(r => r.data);
export const connectClickUp = (token: string) =>
  api.post<{ connected: boolean; user: string; teams: { id: string; name: string }[]; warning?: string }>('/clickup/connect', { token }).then(r => r.data);
export const disconnectClickUp = () => api.delete('/clickup/disconnect');
export const getClickUpTeams = () => api.get<{ teams: { id: string; name: string }[] }>('/clickup/teams').then(r => r.data.teams);
export const getClickUpSpaces = (teamId: string) => api.get<{ spaces: { id: string; name: string }[] }>('/clickup/spaces', { params: { teamId } }).then(r => r.data.spaces);
export const getClickUpFolders = (spaceId: string) => api.get<{ folders: { id: string; name: string }[] }>('/clickup/folders', { params: { spaceId } }).then(r => r.data.folders);
export const setClickUpTarget = (t: { teamId: string; teamName: string; spaceId: string; spaceName: string; folderId: string; folderName: string }) =>
  api.put('/clickup/target', t).then(r => r.data);
export const updateClickUpSettings = (s: { syncBills: boolean }) => api.patch('/clickup/settings', s).then(r => r.data);
export const getClickUpTasks = (opts: { propertyId?: string; includeClosed?: boolean } = {}) =>
  api.get<{ groups: ClickUpTaskGroup[] }>('/clickup/tasks', { params: opts }).then(r => r.data.groups);
export const createClickUpTask = (t: { propertyId: string; name: string; description?: string; dueDate?: string | null; priority?: 1 | 2 | 3 | 4 | null }) =>
  api.post<ClickUpTask>('/clickup/tasks', t).then(r => r.data);
export const closeClickUpTask = (id: string, listId: string) => api.post(`/clickup/tasks/${id}/close`, { listId }).then(r => r.data);
export const syncClickUpBills = () =>
  api.post<{ created: number; updated: number; closed: number; skipped: string[] }>('/clickup/sync-bills').then(r => r.data);


// ─── Tenant utility reimbursement ───────────────────────────────────────────
export interface ReimbursementRule { category: string; mode: 'PERCENT' | 'FULL' | 'FLAT_MONTHLY'; value: number; label?: string }
export interface ReimbursementConfig {
  id: string; leaseId: string; enabled: boolean; rulesJson: ReimbursementRule[]; accountIdsJson: string[] | null;
  creditBalance: number | string; notes: string | null;
  payableTo?: string | null; paymentInstructions?: string | null;
}
/** Payment terms set by hand on an invoice: no due date means none is printed. */
export interface ReimbursementTerms { dueDate?: string | null; payableTo?: string | null; paymentInstructions?: string | null }
export interface ReimbursementInvoiceSummary {
  id: string; periodStart: string; periodEnd: string; subtotal: number | string; creditApplied: number | string;
  total: number | string; paidAmount: number | string; paidAt: string | null; status: string; createdAt: string;
  _count: { lines: number };
}
export interface ReimbursementLine {
  id?: string; key?: string; kind: 'STATEMENT' | 'FLAT'; category: string; label: string; statementId: string | null;
  periodStart: string | null; periodEnd: string | null; baseAmount: number | string; sharePercent: number | null;
  amount: number | string; sortKey: string;
  /** A bill from before the range that was never on an invoice (not on file yet when the last one was made). */
  leftOff?: boolean;
}
export interface ReimbursementDraft {
  from: string; to: string; lines: ReimbursementLine[]; subtotal: number; creditAvailable: number; creditApplied: number; total: number;
  alreadyBilled: { statementId: string; label: string; period: string; invoiceId: string }[];
}
export const getReimbursement = (leaseId: string) =>
  api.get<{ lease: any; config: ReimbursementConfig | null; invoices: ReimbursementInvoiceSummary[]; accounts: { id: string; providerName: string; serviceLabel: string | null; category: string; unitId: string | null }[] }>(`/reimbursements/lease/${leaseId}`).then(r => r.data);
export const saveReimbursement = (leaseId: string, body: { enabled: boolean; rules: ReimbursementRule[]; accountIds?: string[]; notes?: string | null }) =>
  api.put<ReimbursementConfig>(`/reimbursements/lease/${leaseId}`, body).then(r => r.data);
export const previewReimbursementInvoice = (leaseId: string, from: string, to: string, exclude: string[] = []) =>
  api.post<ReimbursementDraft>(`/reimbursements/lease/${leaseId}/preview`, { from, to, exclude }).then(r => r.data);
export const createReimbursementInvoice = (leaseId: string, from: string, to: string, exclude: string[] = [], terms?: ReimbursementTerms) =>
  api.post<{ id: string }>(`/reimbursements/lease/${leaseId}/invoices`, { from, to, exclude, terms }).then(r => r.data);
export const updateReimbursementInvoiceTerms = (id: string, terms: ReimbursementTerms) =>
  api.put(`/reimbursements/invoices/${id}/terms`, terms).then(r => r.data);
export const getReimbursementInvoice = (id: string) =>
  api.get<any>(`/reimbursements/invoices/${id}`).then(r => r.data);
export const recordReimbursementPayment = (id: string, amount: number, paidAt?: string, method?: string) =>
  api.post(`/reimbursements/invoices/${id}/payment`, { amount, paidAt, method }).then(r => r.data);
export const setReimbursementInvoiceStatus = (id: string, status: 'DRAFT' | 'SENT', notes?: string | null) =>
  api.patch(`/reimbursements/invoices/${id}`, { status, notes }).then(r => r.data);
export const deleteReimbursementInvoice = (id: string) =>
  api.delete(`/reimbursements/invoices/${id}`);

export interface Letterhead { name: string; address?: string | null; phone?: string | null; email?: string | null }
export const getLetterhead = () => api.get<Letterhead | null>('/reimbursements/letterhead').then(r => r.data);
export const saveLetterhead = (body: Letterhead) => api.put<Letterhead>('/reimbursements/letterhead', body).then(r => r.data);

// Rent reminders drafted by the collections assistant, for the owner to send.
export interface MessageDraftT {
  id: string; leaseId: string | null; kind: 'REMINDER' | 'FIRM'; toName: string | null; toEmail: string | null; toPhone: string | null;
  subject: string | null; body: string; sms: string | null; amountDue: number | null; status: string; createdAt: string;
}
export const getMessageDrafts = () => api.get<MessageDraftT[]>('/message-drafts').then(r => r.data);
export const draftRemindersNow = () => api.post<{ drafted: number; late: number }>('/message-drafts/draft-now').then(r => r.data);
export const markDraft = (id: string, action: 'sent' | 'dismiss') => api.post(`/message-drafts/${id}/${action}`);

// Schedule E worksheet: per property, cash basis.
export interface ScheduleELine { line: string; key: string; label: string }
export interface ScheduleEProperty { propertyId: string; name: string; address: string; lines: Record<string, number>; totalExpenses: number; net: number; capitalImprovements: number; finesExcluded: number; notes: string[] }
export interface ScheduleE { year: number; lines: ScheduleELine[]; properties: ScheduleEProperty[]; totals: Record<string, number>; totalExpenses: number; net: number }
export const getScheduleE = (year: number) => api.get<ScheduleE>('/tax-documents/schedule-e', { params: { year } }).then(r => r.data);
export const downloadScheduleECsv = (year: number) =>
  api.get('/tax-documents/schedule-e', { params: { year, format: 'csv' }, responseType: 'blob' }).then(r => r.data as Blob);

// Vault: records sealed in the browser; the server only holds ciphertext.
export interface VaultKeyInfo { setUp: boolean; salt?: string; iterations?: number; recoverySalt?: string; wrappedByPassphrase?: string; wrappedByRecovery?: string }
export interface VaultItemRow { id: string; kind: string; payload: string; createdAt: string; updatedAt: string }
export const getVaultKey = () => api.get<VaultKeyInfo>('/vault/key').then(r => r.data);
export const setupVault = (k: { salt: string; iterations: number; recoverySalt: string; wrappedByPassphrase: string; wrappedByRecovery: string }) => api.post('/vault/setup', k);
export const rekeyVault = (k: { salt: string; iterations: number; recoverySalt: string; wrappedByPassphrase: string; wrappedByRecovery: string; recovered?: boolean }) => api.put('/vault/key', k);
export const getVaultItems = () => api.get<VaultItemRow[]>('/vault/items').then(r => r.data);
export const createVaultItem = (kind: string, payload: string) => api.post<Omit<VaultItemRow, 'payload'>>('/vault/items', { kind, payload }).then(r => r.data);
export const updateVaultItem = (id: string, kind: string, payload: string) => api.put<Omit<VaultItemRow, 'payload'>>(`/vault/items/${id}`, { kind, payload }).then(r => r.data);
export const deleteVaultItem = (id: string) => api.delete(`/vault/items/${id}`);
export const vaultEvent = (action: 'UNLOCK' | 'UNLOCK_FAILED' | 'REVEAL' | 'COPY', itemId?: string) =>
  api.post<{ lockedUntil: string | null }>('/vault/events', { action, itemId }).then(r => r.data);
export const getVaultActivity = () => api.get<{ id: string; action: string; itemId: string | null; ip: string | null; userAgent: string | null; createdAt: string }[]>('/vault/activity').then(r => r.data);

// Shut-off, past-due and cancellation notices, tracked until resolved.
export interface ServiceNotice {
  id: string; kind: 'DISCONNECTION' | 'CANCELLATION' | 'PAST_DUE'; status: 'OPEN' | 'RESOLVED';
  provider: string | null; accountLast4: string | null; utilityAccountId: string | null; propertyId: string | null; property: string | null;
  noticeDate: string; cutoffDate: string | null; amountDemanded: number | null; summary: string | null;
  resolvedAt: string | null; resolvedReason: string | null;
  /** A payment arrangement made since the notice whose down payment is still due (routes/serviceNotices.ts). */
  arrangement?: { madeOn: string; downPayment: { amount: number; due: string } | null } | null;
  /** The kind of debt it is about, to say it that way (lib/noticeWords.ts). */
  accountKind?: 'MORTGAGE' | 'STUDENT_LOAN' | 'LOAN' | 'CREDIT_CARD' | 'HOA' | 'INSURANCE' | 'TAXES' | 'UTILITY';
  /** The day the account first went past due, from its bills. */
  pastDueSince?: string | null;
  /** The sender read is the owner's own name or company: the addressee read as the sender, or their own paper. */
  fromYou?: { name: string; why: 'entity' | 'address' | 'payable-to' | 'owner'; propertyId: string | null; property: string | null } | null;
  hasPdf?: boolean;
  /** Where it was read: an email, an upload, Drive, a portal. */
  source?: string | null;
}
export const serviceNoticePdfUrl = (id: string) => api.get<{ url: string }>(`/service-notices/${id}/pdf`).then(r => r.data.url);
/** Put an unmatched notice on its account. */
export const matchServiceNotice = (id: string, utilityAccountId: string) => api.patch(`/service-notices/${id}`, { utilityAccountId });
export const getServiceNotices = (status: 'OPEN' | 'RESOLVED' | 'ALL' = 'OPEN') =>
  api.get<ServiceNotice[]>('/service-notices', { params: { status } }).then(r => r.data);
export const resolveServiceNotice = (id: string, reason?: string) => api.post(`/service-notices/${id}/resolve`, { reason });
export const reopenServiceNotice = (id: string) => api.post(`/service-notices/${id}/reopen`);

// Which providers' bills reach Sollux from Gmail, and which bill emails were not extracted.
export interface CoverageMessage { id: string; receivedAt: string | null; subject: string | null; from: string | null; mailbox: string; outcome: string; detail: string | null }
export interface GmailCoverage {
  since: string;
  providers: {
    provider: string; status: 'not_extracted' | 'partial' | 'no_email' | 'ok'; filed: number; notExtractedCount: number; notExtracted: CoverageMessage[];
    accounts: { utilityAccountId: string; propertyId: string; property: string; lastBill: string | null; lastBillSource: string | null; overdue: boolean }[];
  }[];
  unmatched: { from: string; name: string; domain: string; count: number; latest: CoverageMessage }[];
}
export const getGmailCoverage = () => api.get<GmailCoverage>('/gmail/coverage').then(r => r.data);

// ─── Billing (routes/billing.ts) ────────────────────────────────────────────
export type PlanKey = 'STARTER' | 'PRO' | 'PORTFOLIO';
export interface BillingSummary {
  access: 'comp' | 'trial' | 'active' | 'lapsed';
  plan: PlanKey | 'COMP' | null;
  status: string | null;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  lapsedReason: 'trial_ended' | 'past_due' | 'canceled' | 'unpaid' | null;
  usage: { properties: number; propertyLimit: number | null };
  plans: { key: PlanKey; name: string; priceMonthly: number; maxProperties: number | null; blurb: string }[];
  trialDays: number;
  billingConfigured: boolean;
  canManage: boolean;
  hasCustomer: boolean;
}
export const getBilling = () => api.get<BillingSummary>('/billing').then(r => r.data);
export const startCheckout = (plan: PlanKey) => api.post<{ url: string }>('/billing/checkout', { plan }).then(r => r.data);
export const openBillingPortal = () => api.post<{ url: string }>('/billing/portal').then(r => r.data);

// ─── AI spend and the AI test run (routes/aiSpend.ts) ─────────────
export interface AiSpendFeature { feature: string; name: string; test: boolean; calls: number; cost: number; avgCost: number; fallbacks: number; cachedShare: number }
export interface AiSpend {
  month: string; spent: number; budget: number | null; scope?: 'app' | 'account'; primaryModel: string; fallbackModel: string | null; portalRecipes: number;
  features: AiSpendFeature[];
  recent: { createdAt: string; feature: string; name: string; model: string; costUsd: number; fellBack: boolean; test: boolean; inputTokens: number; outputTokens: number; cacheReadTokens: number }[];
  /** The last 24 hours by feature, and each of the last 14 days (tests left out). */
  lastDay?: { feature: string; name: string; calls: number; cost: number }[];
  byDay?: { day: string; cost: number; calls: number }[];
}
export interface AiTestResult { key: string; name: string; status: 'pending' | 'running' | 'ok' | 'problem' | 'skipped'; detail?: string; cost?: number; calls?: number; models?: string[]; fellBack?: boolean; ms?: number }
export interface AiTestState { checks: { key: string; name: string }[]; run: { startedAt: string; finishedAt?: string; results: AiTestResult[] } | null; apiKey: boolean }
export interface PortalRunStatus {
  state: 'queued' | 'running' | 'done' | 'failed'; stuck: boolean; progress: string | null; error: string | null;
  createdAt: string; startedAt: string | null; completedAt: string | null; statementsFound: number; costUsd: number | null;
}
export interface PortalTestAccount {
  id: string; providerName: string; last4: string | null; place: string; lastSyncStatus: string | null; lastSyncError: string | null; lastAgentRunAt: string | null;
  propertyId: string; hasCredentials: boolean; lookupName: string | null; lookupCustomerId?: string | null; website: string | null;
  /** What stands between it and a fetch: a portal login, the name on the bill (lookup page), or nothing to fetch (paid from escrow). */
  needs: 'login' | 'name' | 'escrow' | null;
  recipe: { successes: number; failures: number; updatedAt: string } | null;
  syncEnabled: boolean; mfaPrompt: string | null; mfaRequestedAt: string | null; codeFrom?: CodeFrom | null; codeFromSetBy?: string | null; run: PortalRunStatus | null;
}
export const getAiSpend = () => api.get<AiSpend>('/ai-spend').then(r => r.data);
export const setAiBudget = (monthly: number | null) => api.put<{ budget: number | null }>('/ai-spend/budget', { monthly }).then(r => r.data);
export const getAiTest = () => api.get<AiTestState>('/ai-spend/test').then(r => r.data);
export const startAiTest = (only?: string) => api.post('/ai-spend/test', only ? { only } : {}).then(r => r.data);
export interface QueueSnapshot { waiting: number; active: { account: string; since: string | null; kind: string }[] }
export interface WorkerStatus { state: 'ok' | 'busy' | 'paused' | 'stopped' | 'never'; name: string | null; lastSeen: string | null; active: number; message: string }
/** Where an account's statement stands for a month (Settings → AI usage → This month's statements). */
export type FetchMonthState = 'got' | 'coming' | 'due' | 'late' | 'not-this-month' | 'no-history';
export interface FetchMonthAccount {
  id: string; providerName: string; last4: string | null; place: string; propertyId: string; category: string; personal: boolean;
  state: FetchMonthState; expectedOn: string | null;
  got: { statementId: string; statementDate: string; amountDue: number | null; via: 'portal' | 'email' | 'upload' | 'typed'; addedAt: string } | null;
  fetchable: boolean; syncEnabled: boolean; running: boolean; waitingForCode: boolean;
  lastTry: { at: string; ok: boolean; found: number; error: string | null } | null;
  triesSinceDue: number; nextTry: string | null; why: string;
}
export interface FetchMonth {
  month: string; months: string[]; schedule: { lastRunAt: string | null; everyHours: number };
  counts: Record<FetchMonthState, number>; accounts: FetchMonthAccount[]; workers: WorkerStatus;
}
export const getFetchMonth = (month?: string) => api.get<FetchMonth>('/ai-spend/fetch-month', { params: month ? { month } : {} }).then(r => r.data);
/** Fetch now for these accounts, else every one due or late this month; one run per login. */
export const fetchMonthMissing = (ids?: string[]) => api.post<{ queued: number; accounts: number }>('/ai-spend/fetch-month/fetch', ids ? { ids } : {}).then(r => r.data);
export const getPortalTests = () => api.get<{ lookupFill?: { total: number; done: number; filled: number } | null; accounts: PortalTestAccount[]; sharedRecipes: { host: string; successes: number; failures: number }[]; monthCalls: number; monthCost: number; workers: WorkerStatus; queue: QueueSnapshot | null }>('/ai-spend/test/portal').then(r => r.data);
/** Fill the customer number, name on the bill and pay-online address from the bills already on file. */
export const fillLookupFromBills = () => api.post<{ started: boolean; count: number | null }>('/ai-spend/test/portal/fill-lookup').then(r => r.data);
export const testPortal = (accountId: string) => api.post(`/ai-spend/test/portal/${accountId}`).then(r => r.data);


// ─── Rent collection, the tenant portal, repairs ──────────────────
export type PayMethod = 'card' | 'us_bank_account';
export interface Fees { charge: number; tenantFee: number; ownerReceives: number; stripeFee: number }
export interface RentCollectionStatus {
  configured: boolean; connected: boolean; chargesEnabled: boolean; payoutsEnabled: boolean; needsInfo: boolean; error?: string; canManage: boolean;
  example: { rent: number; card: Fees; bank: Fees }; tenants: { invited: number; joined: number; autopay: number };
  /** What the tenant portal needs before tenants use it, checked live on the server. */
  setup?: { key: string; label: string; ok: boolean; detail: string }[];
}
export interface PortalInviteCandidate { id: string; fullName: string; email: string | null; place: string }
export const getInviteAll = () => api.get<{ tenants: PortalInviteCandidate[]; emailConfigured: boolean }>('/rent-collection/invite-all').then(r => r.data);
export const inviteAll = (tenantIds: string[]) => api.post<{ invited: (PortalInviteCandidate & { link: string; emailed: boolean })[] }>('/rent-collection/invite-all', { tenantIds }).then(r => r.data);
export const getRentCollection = () => api.get<RentCollectionStatus>('/rent-collection').then(r => r.data);
export const connectRentPayouts = () => api.post<{ url: string }>('/rent-collection/connect').then(r => r.data);
export const openPayoutsDashboard = () => api.post<{ url: string }>('/rent-collection/dashboard').then(r => r.data);
export interface PortalInvite { invited: boolean; joined: boolean; autopay?: boolean; invitedAt?: string; acceptedAt?: string | null; email?: string | null; link?: string | null }
export const getPortalInvite = (tenantId: string) => api.get<PortalInvite>(`/rent-collection/tenants/${tenantId}/invite`).then(r => r.data);
export const sendPortalInvite = (tenantId: string, body: { email?: string; resetSignIn?: boolean } = {}) => api.post<{ link: string; emailed: boolean; email: string | null }>(`/rent-collection/tenants/${tenantId}/invite`, body).then(r => r.data);
export const revokePortalInvite = (tenantId: string) => api.delete(`/rent-collection/tenants/${tenantId}/invite`).then(r => r.data);

export interface RepairRow {
  id: string; title: string; category: string; urgency: 'EMERGENCY' | 'URGENT' | 'ROUTINE'; status: string; createdAt: string; scheduledFor: string | null; completedAt: string | null;
  cost?: number | null; photos?: number; updates?: number; createdBy?: string; propertyId?: string; property?: string; unit?: string | null; tenant?: string | null;
}
export interface RepairUpdate { id: string; author: 'OWNER' | 'TENANT'; body: string; createdAt: string }
export interface RepairDetail extends RepairRow {
  description: string; permissionToEnter: boolean; availability: string | null; vendor?: string | null; expenseId?: string | null; tenantId?: string | null;
  photos: string[] | any; updates: RepairUpdate[] | any; tenant?: any;
}
export interface PhotoUpload { name: string; data: string }
export const getRepairs = (status = 'active') => api.get<RepairRow[]>('/maintenance', { params: { status } }).then(r => r.data);
export const getRepair = (id: string) => api.get<RepairDetail>(`/maintenance/${id}`).then(r => r.data);
export const createRepair = (body: { propertyId: string; unitId?: string | null; tenantId?: string | null; title: string; description: string; category: string; urgency: string; photos?: PhotoUpload[] }) => api.post<{ id: string }>('/maintenance', body).then(r => r.data);
export const updateRepair = (id: string, body: { status?: string; urgency?: string; scheduledFor?: string | null; vendor?: string | null; cost?: number | null; note?: string }) => api.patch(`/maintenance/${id}`, body).then(r => r.data);
export const addRepairNote = (id: string, body: string) => api.post(`/maintenance/${id}/updates`, { body }).then(r => r.data);
export const logRepairExpense = (id: string, amount?: number) => api.post<{ expenseId: string }>(`/maintenance/${id}/expense`, amount ? { amount } : {}).then(r => r.data);

// The tenant's own side (routes/portal.ts)
export interface PortalLease {
  id: string; rent: number; dueDay: number; startDate: string | null; endDate: string | null; leaseType: string; hasDocument: boolean; lateFee: number | string | null; graceDays: number | null;
  address: string; city: string; balance: { periodDate: string; thisMonth: number; arrears: number; total: number; pending: number };
}
export interface PortalMe {
  tenant: { fullName: string; email: string | null; phone: string | null } | null; landlord: string; onlinePayments: boolean;
  autopay: { on: boolean; label: string | null; method: string | null }; leases: PortalLease[];
}
export interface PortalPayment { id: string; amount: number; paidDate: string; periodDate: string; method: string; status: 'PENDING' | 'RECEIVED'; tenantFee: number | null; online: boolean }
export const claimPortalInvite = (token: string) => api.post('/portal/claim', { token }).then(r => r.data);
export const getPortalMe = () => api.get<PortalMe>('/portal/me').then(r => r.data);
export const getPortalFees = (amount: number) => api.get<{ card: Fees; bank: Fees }>('/portal/fees', { params: { amount } }).then(r => r.data);
export const getPortalPayments = () => api.get<PortalPayment[]>('/portal/payments').then(r => r.data);
export const payRent = (body: { leaseId: string; amount: number; method: PayMethod }) => api.post<{ url: string }>('/portal/pay', body).then(r => r.data);
/** Who gives a login's verification code: OWNER (you type it — not fetched at night), EMAIL (Sollux reads it), null to learn it. */
export type CodeFrom = 'OWNER' | 'EMAIL';
export const setCodeFrom = (accountId: string, codeFrom: CodeFrom | null) =>
  api.put<{ codeFrom: CodeFrom | null; codeFromSetBy: string | null }>(`/utilities/${accountId}/code-from`, { codeFrom }).then(r => r.data);
export const setupAutopay = (method: PayMethod) => api.post<{ url: string }>('/portal/autopay', { method }).then(r => r.data);
export const stopAutopay = () => api.delete('/portal/autopay').then(r => r.data);
export const getPortalLeaseDocument = (leaseId: string) => api.get<{ url: string }>(`/portal/leases/${leaseId}/document`).then(r => r.data);
export const getPortalRepairs = () => api.get<RepairRow[]>('/portal/requests').then(r => r.data);
export const getPortalRepair = (id: string) => api.get<RepairDetail>(`/portal/requests/${id}`).then(r => r.data);
export const createPortalRepair = (body: { leaseId: string; title: string; description: string; category: string; urgency: string; permissionToEnter: boolean; availability?: string; photos: PhotoUpload[] }) => api.post<{ id: string; photosSaved: number; photosFailed: number }>('/portal/requests', body).then(r => r.data);
export const addPortalRepairNote = (id: string, body: string) => api.post(`/portal/requests/${id}/updates`, { body }).then(r => r.data);

// ─── The Sollux connector: portal fetches through a Chrome on the owner's computer ──
export interface ConnectorDevice { id: string; name: string; createdAt: string; lastSeenAt: string | null; agent: string | null; online: boolean }
/** Each time a computer was cut off from Sollux and why, beside Sollux's server starts (backend lib/connectorLog.ts). */
export interface ConnectorHistory {
  dropsLastHour: number; dropsLastDay: number; restartsLastHour: number; medianUpSec: number | null; likely: string | null;
  /** A second copy of the connector turned away in the last day (the one connected kept its connection). */
  secondCopyAt: string | null;
  recent: ({ kind: 'drop'; at: string; device: string; why: string; code: number; upForSec: number } | { kind: 'start'; at: string })[];
}
export const getConnector = () => api.get<{ devices: ConnectorDevice[]; history: ConnectorHistory | null }>('/connector').then(r => r.data);
export const createConnectorDevice = (name: string) => api.post<{ id: string; name: string; token: string }>('/connector', { name }).then(r => r.data);
export const removeConnectorDevice = (id: string) => api.delete(`/connector/${id}`).then(r => r.data);
/** The API's own address (no /api), which the connector on the owner's computer dials. */
export const apiOrigin = () => {
  const base = (import.meta.env.VITE_API_URL as string | undefined) || '/api';
  return new URL(base, window.location.origin).toString().replace(/\/api\/?$/, '').replace(/\/+$/, '');
};

/** Who rent is payable to on 3-day notices (the account's own details). */
export interface RentPayableTo { name: string; phone: string; email: string; address: string; hours?: string; signer?: string }
export const getRentPayableTo = () => api.get<{ payableTo: RentPayableTo | null }>('/account/payable-to').then(r => r.data.payableTo);
export const saveRentPayableTo = (p: RentPayableTo) => api.put<{ payableTo: RentPayableTo }>('/account/payable-to', p).then(r => r.data.payableTo);

// ─── Address suggestions (routes/address.ts) ─────────────
export interface AddressParts { line1: string; city: string; state: string; zip: string; county: string; label: string }
export interface AddressSuggestion { label: string; placeId?: string; parts?: AddressParts }
export const suggestAddresses = (q: string, session: string, signal?: AbortSignal) =>
  api.get<{ suggestions: AddressSuggestion[] }>('/address/suggest', { params: { q, session }, signal }).then(r => r.data.suggestions);
export const getAddressDetails = (placeId: string, session: string) =>
  api.get<AddressParts>('/address/details', { params: { placeId, session } }).then(r => r.data);

// ─── Provider suggestions (routes/providers.ts) ──────────
export interface ProviderSuggestion {
  name: string;
  category: import('../types').UtilityCategory;
  /** yours: an account you have; catalog: a company Sollux knows; county: this property's tax collector; nearby: found on the map. */
  source: 'yours' | 'catalog' | 'county' | 'nearby';
  detail?: string;
  slug?: string;
  /** Its website or sign-in page, when Sollux knows it for sure. */
  site?: string;
}
export const suggestProviders = (q: string, propertyId: string | undefined, signal?: AbortSignal) =>
  api.get<{ suggestions: ProviderSuggestion[] }>('/providers/suggest', { params: { q, propertyId }, signal }).then(r => r.data.suggestions);

// ─── Back rent from a known figure (routes/leases.ts, lib/arrearsAsOf.ts) ──
/** `thisMonth`: this month's rent still owed, counted on its own beside back rent. */
export interface ArrearsAsOf { balance: number; current: number; lastRolled: string | null; saved: boolean; thisMonth: number; lines: { kind: 'payment' | 'month'; label: string; date: string; amount: number }[] }
/** `total`: the amount is what he owes in all today, this month included; else a figure for rent through a month, as of a date. */
export const arrearsAsOf = (leaseId: string, body: { amount: number; total?: boolean; through?: string; asOf?: string; save?: boolean }) =>
  api.post<ArrearsAsOf>(`/leases/${leaseId}/arrears-as-of`, body).then(r => r.data);
/** A tenant's utility payment on one invoice, with where it was deposited and a note (matched to the invoice's lines). */
export const payUtilityInvoice = (id: string, body: { amount: number; paidAt: string; method: string; bankAccountId?: string | null; notes?: string | null }) =>
  api.post(`/reimbursements/invoices/${id}/payment`, body).then(r => r.data);

// ── Credit health (payment history, card costs, credit insights) ──
export type CardPayStatus = 'ON_TIME' | 'LATE' | 'PAST_DUE' | 'DUE' | 'NOT_LOGGED' | 'NONE_DUE';
export interface CardPayRow { statementId: string; closingDate: string; dueDate: string | null; minimum: number; status: CardPayStatus; paidOn: string | null; paidByDue: number; daysLate: number | null; reported: null | '30' | '60' | '90+'; pastDueAtStatement: { date: string; days: number } | null; lateFee: number; lateFeeWaivedOn: string | null; note: string | null }
export interface CardCostMonth { month: string; interest: number; lateFees: number; otherFees: number; refunds: number }
export interface CardHealthT {
  history: CardPayRow[];
  lateEvents: { date: string; fee: number; waived: boolean; waivedOn: string | null; forDueDate: string | null; onFile: boolean }[];
  returned: { paidOn: string; returnedOn: string; amount: number }[];
  costs: CardCostMonth[];
  last12: { interest: number; lateFees: number; otherFees: number; refunds: number; net: number; onTime: number; late: number; worstDaysLate: number; reported: number };
  allTime: { interest: number; lateFees: number; otherFees: number; refunds: number; net: number };
  daysPastDue: number; daysUntil30: number | null; onTimeStreak: number;
}
export interface CardInsightT { kind: string; severity: 'ALERT' | 'WARNING' | 'INFO'; cardId: string | null; cardName: string | null; title: string; detail: string; action: string; perYear: number | null; script?: string | null }
export interface CreditSnapshotT {
  utilization: number | null; debt: number; limits: number; onTime12: number; late12: number; worstDaysLate12: number; reported12: number; cardsPastDue: number; cardsOver30: number; feesAndInterest12: number;
  paymentHistory: 'GOOD' | 'FAIR' | 'POOR' | 'UNKNOWN'; utilizationBand: 'EXCELLENT' | 'GOOD' | 'HIGH' | 'VERY_HIGH' | 'UNKNOWN';
}
export interface CreditHealthT { snapshot: CreditSnapshotT; insights: CardInsightT[]; cards: { id: string; name: string; last4: string | null; status: string; utilization: number | null; balance: number; limit: number | null; health: CardHealthT }[] }
export const getCreditHealth = (member?: string) => api.get<CreditHealthT>('/credit-cards/health', { params: member ? { member } : {} }).then(r => r.data);
export const getCardHealth = (id: string) => api.get<CardHealthT>(`/credit-cards/${id}/health`).then(r => r.data);

// ── Cash & payment-app balances (backend services/wallets.ts) ──
export type WalletKind = 'CASH' | 'CHECK' | 'VENMO' | 'CASH_APP' | 'PAYPAL' | 'APPLE_CASH';
export type WalletMovementType = 'TO_BANK' | 'FROM_BANK' | 'SPENT' | 'TO_WALLET' | 'FROM_WALLET' | 'ADJUSTMENT' | 'OTHER_IN';
export interface WalletEntryT {
  id: string; date: string; amount: number; kind: 'RENT' | 'CHECK_DEPOSIT' | WalletMovementType; description: string; bankAccountId?: string | null; bankAccountName?: string | null; source?: string | null; movementId?: string | null;
  /** A rent check: its payment, number, and when and where it was deposited. */
  rentPaymentId?: string | null; checkNumber?: string | null; method?: string | null; deposited?: { date: string; bankAccountName: string | null } | null;
  /** The owner's note of what it was for (a movement's note; a rent payment's notes). */
  note?: string | null;
  /** What money in or spending was for (WalletCategoryT ids), and the property spending was for. */
  category?: string | null; categoryLabel?: string | null; propertyId?: string | null; propertyName?: string | null;
  /** The day it counts by (a check's deposit: the day the check came in), and whether it is in the balance — not before the wallet's start. */
  countsFrom: string; counted: boolean;
}
/** A kind of money in or spending; an income kind with otherIncome makes an other-income record, a spending kind with expense a property expense. */
export interface WalletCategoryT { id: string; label: string; otherIncome?: string; expense?: string }
/** A check or money order received and not deposited yet. */
export interface CheckOnHandT { rentPaymentId: string | null; movementId: string | null; date: string; amount: number; checkNumber: string | null; description: string; manual: boolean }
export interface WalletT { id: string; kind: WalletKind; label: string; startedAt: string; openingBalance: number; rentIn: number; movedIn: number; movedOut: number; balance: number; entries: WalletEntryT[]; onHand?: CheckOnHandT[] }
export interface WalletsT { wallets: WalletT[]; total: number; categories: { income: WalletCategoryT[]; spending: WalletCategoryT[] } }
export const getWallets = () => api.get<WalletsT>('/wallets').then(r => r.data);
export const updateWallet = (id: string, data: { openingBalance?: number; startedAt?: string }) => api.patch<WalletsT>(`/wallets/${id}`, data).then(r => r.data);
/** Start fresh from a day: each wallet given counts from it with the balance it had then; what came before stays as history. */
export const startWalletsFresh = (date: string, wallets: { walletId: string; openingBalance: number }[]) => api.post<WalletsT>('/wallets/start', { date, wallets }).then(r => r.data);
/** Correct an entry: what it was for, the property, the wording, date or amount. */
export const updateWalletMovement = (mid: string, data: { category?: string | null; propertyId?: string | null; description?: string | null; note?: string | null; date?: string; amount?: number; bankAccountId?: string | null }) =>
  api.patch<WalletsT>(`/wallets/movements/${mid}`, data).then(r => r.data);
export const addWalletMovement = (id: string, data: { date: string; amount: number; type: WalletMovementType; bankAccountId?: string | null; toWalletId?: string | null; description?: string | null; category?: string | null; propertyId?: string | null; note?: string | null }) =>
  api.post<WalletsT>(`/wallets/${id}/movements`, data).then(r => r.data);
/** A note on rent received by cash, check or an app (the payment's own notes; its check number is kept). */
export const noteWalletRent = (rentPaymentId: string, note: string | null) => api.patch<WalletsT>(`/wallets/rent/${rentPaymentId}/note`, { note }).then(r => r.data);
export const deleteWalletMovement = (mid: string) => api.delete<WalletsT>(`/wallets/movements/${mid}`).then(r => r.data);
/** Checks taken to the bank: marked deposited into the account on the date (one deposit slip). */
export const depositChecks = (rentPaymentIds: string[], bankAccountId: string, date: string, movementIds: string[] = []) => api.post<WalletsT>('/wallets/checks/deposit', { rentPaymentIds, movementIds, bankAccountId, date }).then(r => r.data);
export const undoCheckDeposit = (rentPaymentId: string) => api.post<WalletsT>(`/wallets/checks/${rentPaymentId}/undeposit`).then(r => r.data);

/** Cards that look like one account filed more than once (backend lib/cardDuplicates). */
export interface CardDuplicateGroup { keepId: string; cardIds: string[]; names: string[]; reason: string; differentOwners: boolean }
export const getCardDuplicates = () => api.get<CardDuplicateGroup[]>('/credit-cards/duplicates').then(r => r.data);
export const mergeCardGroup = (keepId: string, cardIds: string[]) => api.post<{ keepId: string; statementsMoved: number }>('/credit-cards/merge-group', { keepId, cardIds }).then(r => r.data);
