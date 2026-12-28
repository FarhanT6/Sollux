export type SubscriptionTier = 'STARTER' | 'PRO' | 'PORTFOLIO' | 'COMP' | 'BASIC' | 'BUSINESS';
export type PropertyType =
  | 'PRIMARY' | 'RENTAL' | 'INVESTMENT' | 'COMMERCIAL' | 'MIXED_USE'
  | 'RESIDENTIAL_SINGLE' | 'RESIDENTIAL_MULTI' | 'LAND' | 'GOLF_COURSE' | 'OTHER';
export type PropertyStatus = 'ACTIVE' | 'SOLD' | 'UNDER_CONTRACT' | 'INACTIVE';
export type UtilityCategory =
  | 'ELECTRIC' | 'GAS' | 'WATER' | 'SEWER' | 'TRASH'
  | 'SOLAR' | 'INTERNET' | 'PHONE' | 'INSURANCE' | 'HOA' | 'TAXES' | 'LOAN' | 'CREDIT_CARD' | 'OTHER';
export type InsightType = 'ANOMALY' | 'SAVINGS' | 'REMINDER' | 'INFO' | 'OUTAGE';
export type InsightSeverity = 'INFO' | 'WARNING' | 'ALERT';
export type PaymentStatus = 'PAID' | 'PENDING' | 'FAILED' | 'PARTIAL';
export type BillStatus = 'UNPAID' | 'PAID' | 'ON_PAYMENT_PLAN' | 'PAST_DUE';
export type SyncStatus = 'SUCCESS' | 'FAILED' | 'PENDING' | 'PARTIAL';
export type LeaseType = 'FIXED_TERM' | 'MONTH_TO_MONTH';
export type LeaseStatus = 'ACTIVE' | 'ENDED' | 'PENDING' | 'TERMINATED';
export type RentPaymentMethod =
  | 'CASH' | 'CHECK' | 'ZELLE' | 'ACH' | 'MONEY_ORDER' | 'CARD'
  | 'VENMO' | 'PAYPAL' | 'CASH_APP' | 'APPLE_CASH' | 'BANK_DEPOSIT'
  | 'SECTION_8' | 'RENTAL_ASSISTANCE' | 'CREDIT' | 'OTHER';

/**
 * Credits toward rent (backend lib/rentCredits): what the tenant is credited for.
 * A cost the tenant paid for the property is rent income plus that expense;
 * a concession or a carried overpayment is not income.
 */
export type CreditReason = 'REPAIR' | 'MATERIALS' | 'UTILITY_BILL' | 'YARD_WORK' | 'OTHER_EXPENSE' | 'DEPOSIT' | 'CONCESSION' | 'OVERPAYMENT' | 'OTHER';
export const CREDIT_REASONS: { key: CreditReason; label: string; short: string; expense: string | null; income: boolean }[] = [
  { key: 'REPAIR', label: 'A repair the tenant paid for', short: 'Repair', expense: 'Repairs & maintenance', income: true },
  { key: 'MATERIALS', label: 'Materials / supplies the tenant bought', short: 'Materials', expense: 'Supplies', income: true },
  { key: 'UTILITY_BILL', label: 'A utility bill the tenant paid', short: 'Utility bill', expense: 'Utilities', income: true },
  { key: 'YARD_WORK', label: 'Yard work / landscaping', short: 'Yard work', expense: 'Landscaping', income: true },
  { key: 'OTHER_EXPENSE', label: 'Another property cost the tenant paid', short: 'Property cost', expense: 'Other', income: true },
  { key: 'DEPOSIT', label: 'Security deposit applied to rent', short: 'Deposit applied', expense: null, income: true },
  { key: 'CONCESSION', label: 'Concession / discount (move-in special, goodwill)', short: 'Concession', expense: null, income: false },
  { key: 'OVERPAYMENT', label: 'Earlier overpayment carried forward', short: 'Overpayment carried', expense: null, income: false },
  { key: 'OTHER', label: 'Other', short: 'Other', expense: null, income: false },
];
export const creditLabel = (r?: string | null) => CREDIT_REASONS.find(x => x.key === r)?.short ?? 'Credit';

// Committed but not yet disbursed vs. actually in hand. Pending money never
// counts toward a month's rent or pays down arrears.
export type RentPaymentStatus = 'PENDING' | 'RECEIVED';

// Ordered for the payment dropdown — most-used first, OTHER last.
export const RENT_PAYMENT_METHODS: RentPaymentMethod[] = [
  'ZELLE', 'CHECK', 'CASH', 'ACH', 'BANK_DEPOSIT', 'SECTION_8', 'RENTAL_ASSISTANCE',
  'VENMO', 'CASH_APP', 'PAYPAL', 'APPLE_CASH', 'MONEY_ORDER', 'CARD', 'OTHER',
];

// Methods where the money lands in one of the owner's accounts, so it is worth
// recording which. Cash and the P2P apps sit in their own balances until they
// are moved, so asking there would be noise.
export const BANK_LINKED_METHODS: RentPaymentMethod[] = [
  'BANK_DEPOSIT', 'CHECK', 'ACH', 'MONEY_ORDER', 'ZELLE', 'SECTION_8', 'RENTAL_ASSISTANCE',
];

export const RENT_PAYMENT_METHOD_LABELS: Record<RentPaymentMethod, string> = {
  ZELLE:        'Zelle',
  CHECK:        'Check',
  CASH:         'Cash',
  ACH:          'ACH / bank transfer',
  BANK_DEPOSIT: 'Deposited into bank',
  SECTION_8: 'Section 8 (housing authority)',
  RENTAL_ASSISTANCE: 'Rental assistance',
  VENMO:        'Venmo',
  CASH_APP:     'Cash App',
  PAYPAL:       'PayPal',
  APPLE_CASH:   'Apple Cash',
  MONEY_ORDER:  'Money order',
  CREDIT:       'Credit (no money received)',
  CARD:         'Card',
  OTHER:        'Other',
};
export type LoanType = 'MORTGAGE' | 'HELOC' | 'AUTO' | 'PERSONAL' | 'STUDENT' | 'INSTALLMENT_PLAN' | 'CREDIT_LINE' | 'SELLER_FINANCING' | 'DSCR' | 'COMMERCIAL' | 'HARD_MONEY' | 'OTHER';
export type InsuranceType = 'PROPERTY' | 'LIABILITY' | 'FLOOD' | 'UMBRELLA' | 'OTHER';
export type PremiumFrequency = 'MONTHLY' | 'ANNUAL' | 'SEMI_ANNUAL';
export type TaxStatus = 'UNPAID' | 'PAID' | 'PARTIALLY_PAID' | 'DELINQUENT';
export type LegalStatus =
  | 'OPEN' | 'PENDING_FILING' | 'FILED' | 'IN_LITIGATION' | 'DISCOVERY'
  | 'AWAITING_HEARING' | 'JUDGMENT' | 'APPEAL' | 'COLLECTIONS'
  | 'ON_HOLD' | 'SETTLED' | 'DISMISSED' | 'CLOSED';
export type ExpenseCategory =
  | 'UTILITIES' | 'REPAIRS_MAINTENANCE' | 'LANDSCAPING' | 'PROPERTY_MANAGEMENT'
  | 'LEGAL' | 'INSURANCE' | 'PROPERTY_TAX' | 'HOA' | 'MORTGAGE_DEBT_SERVICE'
  | 'CAPITAL_IMPROVEMENT' | 'SUPPLIES' | 'TRAVEL' | 'ADVERTISING' | 'OTHER'
  | 'HANDYMAN' | 'PERMITS' | 'CITATIONS_FINES'
  | 'AUTO_LOAN' | 'AUTO_INSURANCE' | 'CREDIT_CARD' | 'MEDICAL' | 'PHONE'
  | 'STUDENT_LOAN' | 'LIFE_INSURANCE' | 'SUBSCRIPTIONS';

export const PERSONAL_EXPENSE_CATEGORIES: ExpenseCategory[] = [
  'AUTO_LOAN', 'AUTO_INSURANCE', 'CREDIT_CARD', 'MEDICAL', 'PHONE',
  'STUDENT_LOAN', 'LIFE_INSURANCE', 'SUBSCRIPTIONS', 'OTHER',
];

export interface User {
  id: string;
  email: string;
  fullName: string;
  phone?: string;
  subscriptionTier: SubscriptionTier;
  createdAt: string;
}

export interface Property {
  id: string;
  userId: string;
  nickname?: string;
  address: string;
  addressLine2?: string;
  city: string;
  county?: string;
  state: string;
  zip: string;
  country: string;
  region?: string;
  type: PropertyType;
  status: PropertyStatus;
  acquisitionDate?: string;
  acquisitionPrice?: number;
  ownerEntity?: string;
  notes?: string;
  estimatedValue?: number;
  landValue?: number;
  valuationDate?: string;
  valuationNotes?: string;
  lotSqft?: number;
  parcelGroupName?: string;
  apn?: string | null;
  createdAt: string;
  utilityAccounts?: UtilityAccount[];
  insights?: AIInsight[];
  units?: Unit[];
  _count?: { insights: number };
}

export interface Unit {
  id: string;
  propertyId: string;
  property?: Pick<Property, 'id' | 'address' | 'nickname'>;
  unitLabel: string;
  bedrooms?: number;
  bathrooms?: number;
  sqft?: number;
  notes?: string;
  // Active leases only by default; every tenancy the unit has had when
  // fetched with history=true.
  leases?: Lease[];
}

export interface Tenant {
  id: string;
  userId: string;
  fullName: string;
  email?: string;
  phone?: string;
  address?: string;
  notes?: string;
  createdAt: string;
  leaseTenants?: LeaseTenant[];
}

export interface LeaseTenant {
  id: string;
  leaseId: string;
  tenantId: string;
  tenant: Tenant;
  lease?: Lease;
  isPrimary: boolean;
}

export interface Lease {
  id: string;
  unitId: string;
  unit?: Unit & { property?: Pick<Property, 'id' | 'address' | 'nickname'> };
  startDate: string | null;
  endDate?: string;
  rentAmount: number;
  section8Amount?: number;
  securityDeposit?: number;
  leaseType: LeaseType;
  status: LeaseStatus;
  documentUrl?: string;
  notes?: string;
  arrearsBalance: number;
  arrearsCaughtUpThrough?: string;
  rentDueDay?: number | null;
  nextIncreaseDate?: string | null;
  nextIncreaseAmount?: number | null;
  nextIncreasePercent?: number | null;
  nextIncreaseNote?: string | null;
  lateFeeAmount?: number | null;
  lateFeePercent?: number | null;
  lateFeeGraceDays?: number | null;
  /** Rent for the part month (the start month, or the month after with proratedNextMonth); null = prorated by days. */
  firstMonthRent?: number | null;
  /** The move-in month is charged in full and the part month is the month after it. */
  proratedNextMonth?: boolean;
  /** Charge the late fee automatically when the month is late. */
  autoLateFee?: boolean;
  /** Where a payment goes first unless chosen on the payment. */
  paymentsApplyTo?: PaymentApplyTo;
  rentCharges?: RentCharge[];
  /** What was read from the lease agreement beyond the fields above. */
  termsJson?: import('../api/client').LeaseDetails | null;
  businessName?: string | null;
  createdAt: string;
  leaseTenants?: LeaseTenant[];
  rentPayments?: RentPayment[];
  deposits?: LeaseDeposit[];
  rentNotices?: RentNotice[];
  rentChanges?: RentChange[];
  scheduledIncreases?: ScheduledRentIncrease[];
  utilityCharges?: LeaseUtilityCharge[];
  paymentAliases?: LeasePaymentAlias[];
}

// Security-deposit money received on a lease. Not rent: never counted as
// income anywhere. Lease.securityDeposit is what the lease calls for.
export interface LeaseDeposit {
  id: string;
  leaseId: string;
  amount: number;
  paidDate: string;
  method: RentPaymentMethod;
  bankAccountId?: string | null;
  bankAccount?: Pick<BankAccount, 'id' | 'name' | 'bank' | 'last4' | 'accountType' | 'ownerLabel' | 'cardNetwork'> | null;
  notes?: string | null;
  createdAt: string;
}

// A name this lease's rent may arrive under — a spouse, a relative, an
// employer, a housing authority. Matched against bank transaction descriptors.
export interface LeasePaymentAlias {
  id: string;
  leaseId: string;
  name: string;
  note?: string | null;
  createdAt: string;
}

// Portion of the tenant's monthly payment that reimburses a utility.
// rentAmount is the TOTAL they pay; base rent = rentAmount - sum(amount).
export interface LeaseUtilityCharge {
  id: string;
  leaseId: string;
  category: string;
  amount: number;
  note?: string | null;
  createdAt: string;
}

export interface RentChange {
  id: string;
  leaseId: string;
  effectiveDate: string;
  previousAmount?: number | null;
  newAmount: number;
  note?: string | null;
  createdAt: string;
}

export interface ScheduledRentIncrease {
  id: string;
  leaseId: string;
  effectiveDate: string;
  newAmount?: number | null;
  percent?: number | null;
  percentMax?: number | null;
  note?: string | null;
  applied: boolean;
  createdAt: string;
}

/** HISTORY: logged for the record only — the back-rent balance is left as it is. */
export type PaymentApplyTo = 'CURRENT' | 'ARREARS' | 'HISTORY';

/** A charge on one month: its late fee, or something else the tenant paid for (lib/rentChargeKinds.ts). */
export interface RentCharge {
  id: string;
  leaseId: string;
  periodDate: string;
  kind: string;
  amount: number;
  note?: string | null;
  chargedOn?: string | null;
  createdAt: string;
}

export interface RentPayment {
  id: string;
  leaseId: string;
  periodDate: string;
  amount: number;
  appliedToArrears: number;
  paidDate: string;
  method: RentPaymentMethod;
  status: RentPaymentStatus;
  expectedDate?: string | null;
  bankAccountId?: string | null;
  bankAccount?: Pick<BankAccount, 'id' | 'name' | 'bank' | 'last4' | 'accountType' | 'ownerLabel' | 'cardNetwork'> | null;
  /** A check or money order deposited later (Cash, checks & apps): the day it went in. */
  depositedAt?: string | null;
  notes?: string;
  /** Where the owner sent this payment first; null = the tenant's setting. */
  applyTo?: PaymentApplyTo | null;
  /** A credit toward rent: what it was for (CREDIT_REASON_LABELS) and the property expense recorded with it. */
  creditFor?: CreditReason | null;
  expenseId?: string | null;
  notIncome?: boolean;
  createdAt: string;
  lease?: Lease & { unit?: Unit & { property?: Pick<Property, 'id' | 'address' | 'nickname'> } };
}

export interface RentNotice {
  id: string;
  leaseId: string;
  noticeDate: string;
  lineItems: { amount: number; dueDate: string }[];
  totalDue: number;
  signedByName: string;
  signedByPhone?: string;
  signedByEmail?: string;
  signedByAddress?: string;
  createdAt: string;
  lease?: Lease & { unit?: Unit & { property?: Property }; leaseTenants?: LeaseTenant[] };
  /** What the notice says, as served (GET /api/notices/:id). */
  content?: import('../api/client').NoticeContent | null;
  /** The form's own file name, without the extension. */
  fileName?: string | null;
}

export interface Expense {
  id: string;
  propertyId?: string | null;
  category: ExpenseCategory;
  amount: number;
  date: string;
  vendor?: string;
  description?: string;
  isCapEx: boolean;
  isPersonal: boolean;
  /** The household member it belongs to (Personal → people); null is the owner. */
  memberId?: string | null;
  documentUrl?: string;
  createdAt: string;
  property?: Pick<Property, 'id' | 'address' | 'nickname'>;
  // 'utility' rows are read-only — merged in from scraped/imported utility
  // statements, not a real Expense record. Edit/delete at the source
  // (the utility account) instead of here.
  source?: 'manual' | 'utility';
  editable?: boolean;
  utilityAccountId?: string;
}

export interface PrepaymentPenaltyTier {
  startMonth: number;
  endMonth: number;
  rate: number;
}

export interface PrepaymentPenalty {
  enabled: boolean;
  periodMonths: number;
  tiers: PrepaymentPenaltyTier[];
}

export interface ReconciliationLineItem {
  type: 'RENT' | 'LOAN_PAYMENT' | 'EXPENSE' | 'OTHER';
  targetId?: string | null;
  targetLabel?: string | null;
  description?: string | null;
  amount: number;
  direction: 'CREDIT' | 'DEBIT';
  date?: string | null; // YYYY-MM-DD — the date this line actually hit the account; falls back to statementDate
}

export interface ReconciliationProfile {
  id: string;
  name: string;
  propertyId?: string | null;
  property?: Pick<Property, 'id' | 'address' | 'nickname'> | null;
  leaseId?: string | null;
  managementFeeCategory?: string | null;
  loanIds: string[];
  notes?: string | null;
  /** The addresses the manager emails statements from (comma separated). */
  emailFrom?: string | null;
  createdAt: string;
}

export interface ReconciliationStatement {
  id: string;
  profileId: string;
  profile?: { id: string; name: string; emailFrom?: string | null };
  statementDate: string;
  /** 'email' when fetched from the owner's email; it records itself, and draftJson keeps the read for lines left to review. */
  source?: string | null;
  receivedAt?: string | null;
  draftJson?: (import('../api/client').ManagerStatementDraft & { needsLook?: number }) | null;
  documentS3Key?: string | null;
  documentUrl?: string | null;
  lineItems: ReconciliationLineItem[];
  netAmount: number;
  /** UNDONE: what it recorded was removed. NOT_A_STATEMENT: an emailed PDF that is not a statement (nothing recorded). */
  status: 'DRAFT' | 'APPLIED' | 'UNDONE' | 'NOT_A_STATEMENT';
  appliedAt?: string | null;
  createdRecordIds?: { rentPaymentIds: string[]; loanPaymentIds: string[]; expenseIds: string[] } | null;
  notes?: string | null;
  createdAt: string;
}

export type DocumentCategory =
  | 'UTILITY' | 'INSURANCE' | 'TAX' | 'LEGAL' | 'HOA' | 'EXPENSE_RECEIPT' | 'LEASE'
  | 'APPLICATION' | 'IDENTITY' | 'SCREENING' | 'MAINTENANCE'
  | 'CONTRACT' | 'COURT_FILING' | 'CORRESPONDENCE' | 'OTHER';

export interface Document {
  id: string;
  propertyId?: string | null;
  property?: Pick<Property, 'id' | 'address' | 'nickname'> | null;
  category: DocumentCategory;
  title: string;
  s3Key: string;
  s3Url?: string | null;
  pageCount: number;
  sourceType: string;
  linkedType?: string | null;
  linkedId?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface DocumentClassification {
  category: DocumentCategory;
  title: string;
  address: string | null;
  vendor: string | null;
  documentDate: string | null;
}

export interface DocumentMatch {
  confidence: 'high' | 'medium' | 'low' | 'none';
  propertyId: string | null;
  propertyName: string | null;
}

export const DOCUMENT_CATEGORY_LABELS: Record<DocumentCategory, string> = {
  UTILITY: 'Utility',
  INSURANCE: 'Insurance',
  TAX: 'Tax',
  LEGAL: 'Legal',
  HOA: 'HOA',
  EXPENSE_RECEIPT: 'Expense receipt',
  LEASE: 'Lease agreement',
  APPLICATION: 'Application',
  IDENTITY: 'Identity / ID',
  SCREENING: 'Screening',
  MAINTENANCE: 'Maintenance',
  CONTRACT: 'Contract',
  COURT_FILING: 'Court filing',
  CORRESPONDENCE: 'Correspondence',
  OTHER: 'Other / Misc',
};

export type IncomingTransactionStatus = 'UNMATCHED' | 'SUGGESTED' | 'APPLIED' | 'IGNORED';
export type PaymentChannel = 'ZELLE' | 'VENMO' | 'PAYPAL' | 'CASH_APP' | 'APPLE_CASH' | 'OTHER';

export interface IncomingTransaction {
  id: string;
  /** YYYY-MM: the rent month Apply records it for (the memo's month, or next month when sent on the 25th or later). */
  forMonth?: string;
  /** Why it waits (an overpayment with back rent or utilities owed), or what was done with the extra. */
  reviewNote?: string | null;
  /** How much of it could be a security deposit: `suggested` for a lease started in the last 90 days with no deposit on record, paying more than the month still owes. */
  deposit?: { suggested: boolean; amount: number; rentDue: number; arrears?: number } | null;
  /** The lease's open utility invoice this could pay; `suggested` when the memo says utilities or the amount is the invoice's. */
  utilities?: {
    invoiceId: string | null; outstanding: number; label: string; exact: boolean; suggested: boolean;
    /** Every invoice on the lease, paid ones too (picking a paid one replaces the payment that closed it). */
    invoices: { id: string; label: string; total: number; paid: number; outstanding: number; status: string }[];
  } | null;
  bankAccountId: string | null;
  bankAccount?: { id: string; name: string; bank?: string | null; last4?: string | null } | null;
  amount: number;
  date: string;
  name: string;
  /** bank = the bank feed; email = read from a "you sent money" Zelle / Venmo / Cash App / PayPal email */
  source?: 'bank' | 'email';
  confirmation?: string | null;
  memo?: string | null;
  depositLast4?: string | null;
  channel?: PaymentChannel | null;
  matchedLeaseId?: string | null;
  matchedLease?: {
    id: string;
    unit: { unitLabel: string; property: { id: string; address: string; nickname?: string | null } };
    leaseTenants: { tenant: { fullName: string } }[];
  } | null;
  status: IncomingTransactionStatus;
  rentPaymentId?: string | null;
  createdAt: string;
}

export type OutgoingMatchType = 'HARDWARE' | 'UTILITY' | 'LOAN';

export interface UtilityCandidate {
  utilityAccountId: string;
  propertyId: string;
  propertyLabel: string;
  providerName: string;
  statementId: string;
  statementDate: string;
  amountDue: number;
  diff: number;
  withinTolerance: boolean;
}

export interface OutgoingTransaction {
  id: string;
  bankAccountId: string | null;
  bankAccount?: { id: string; name: string; bank?: string | null; last4?: string | null } | null;
  amount: number;
  date: string;
  name: string;
  /** bank = the bank feed; email = read from a "you sent money" Zelle / Venmo / Cash App / PayPal email */
  source?: 'bank' | 'email';
  confirmation?: string | null;
  memo?: string | null;
  depositLast4?: string | null;
  matchType?: OutgoingMatchType | null;
  propertyId?: string | null;
  property?: Pick<Property, 'id' | 'address' | 'nickname'> | null;
  utilityAccountId?: string | null;
  utilityAccount?: { id: string; providerName: string } | null;
  category?: ExpenseCategory | null;
  statementId?: string | null;
  loanId?: string | null;
  loan?: { id: string; lender: string; expected?: number | null } | null;
  /** An applied loan payment: the month (YYYY-MM) it was logged for. */
  loggedFor?: string | null;
  status: IncomingTransactionStatus;
  appliedType?: string | null;
  appliedId?: string | null;
  createdAt: string;
}

export interface LoanExtension {
  id: string;
  loanId: string;
  months: number;
  previousMaturityDate?: string | null;
  newMaturityDate: string;
  notes?: string | null;
  extendedAt: string;
}

export interface IndexRate {
  id: string;
  indexName: string;
  rate: number;
  effectiveDate: string;
  notes?: string | null;
  createdAt: string;
}

export type LoanPaymentMethod = 'AUTOPAY' | 'ONLINE' | 'CHECK' | 'CHECK_DROPPED' | 'ZELLE' | 'BANK_DEPOSIT' | 'CASH' | 'WIRE' | 'DEDUCTED' | 'OTHER';

export interface Loan {
  /** Billed through this utility account (premium financing, solar, an installment contract). */
  utilityAccountId?: string | null;
  id: string;
  propertyId?: string;
  userId: string;
  loanType: LoanType;
  lender: string;
  accountLast4?: string;
  accountNumber?: string | null; // full number, only populated on GET /loans/:id
  originalAmount?: number;
  /** Paid up front at signing; amount financed = originalAmount − downPayment. */
  downPayment?: number | null;
  interestRate?: number;
  originationDate?: string;
  /** When the first payment is not the month after origination (backend lib/loanStart.ts). */
  firstPaymentDate?: string | null;
  maturityDate?: string;
  monthlyPayment?: number;
  balloonPaymentAmount?: number;
  escrowAmount?: number;
  currentBalance?: number;
  dueDay?: number;
  gracePeriodDays?: number;
  paymentType?: string;
  paymentStructureChangedAt?: string | null;
  rateType?: 'FIXED' | 'VARIABLE';
  rateIndex?: string | null;
  rateMargin?: number | null; // signed: -1.0 = "1% below index", +2.0 = "2% above index"
  rateAdjustmentMonths?: number | null;
  nextRateAdjustment?: string | null;
  prepaymentPenaltyJson?: PrepaymentPenalty | null;
  notes?: string;
  isPersonal: boolean;
  /** The household member a personal loan belongs to; null is the owner. */
  memberId?: string | null;
  isActive: boolean;
  // The owner's account this loan is usually paid from (pay planner).
  payFromBankAccountId?: string | null;
  // How the lender gets paid.
  paymentMethods?: LoanPaymentMethod[];
  paymentInstructions?: string | null;
  mailingAddress?: string | null;
  payeeBankName?: string | null;
  payeeAccountLast4?: string | null; // the lender's account, last four only
  paymentUrl?: string | null;
  createdAt: string;
  property?: Pick<Property, 'id' | 'address' | 'nickname'>;
  loanPayments?: LoanPayment[];
  /** A loan billed through an account: each payment as its statements printed it (services/loanStatements.ts). */
  statementPayments?: { payments: { date: string; amount: number; principal: number | null; interest: number | null; escrow: number | null; fees: number | null; balance: number | null; statementDate: string }[]; ytdInterest: number | null; ytdAsOf: string | null };
  loanExtensions?: LoanExtension[];
  /** The individual loans a servicer bills together under this account
   *  (student loans: subsidized + unsubsidized). When any exist, the
   *  parent's amounts are their totals. */
  components?: LoanComponent[];
  interestPaidToDate?: number;
  totalInterestLifetime?: number | null;
  /** Paid off (a refinance, paid in full, sold): the day, what it took, why (REFINANCED | PAID_OFF | SOLD). */
  paidOffAt?: string | null;
  payoffAmount?: number | null;
  endReason?: string | null;
  /** The other properties it is secured by (cross-collateral), released ones with their day. */
  collateral?: LoanCollateral[];
  /** The refinance that paid it off and the one that made it (GET /loans/:id). */
  refinances?: LoanRefinanceView[];
}

export interface LoanCollateral {
  id: string;
  propertyId: string;
  property: Pick<Property, 'id' | 'address' | 'nickname'>;
  releasedAt: string | null;
  releaseNote: string | null;
}

export interface LoanRefinanceView {
  id: string;
  date: string;
  role: 'made' | 'paid-off';
  newLoan: { id: string; lender: string; amount: number; created: boolean };
  paidOff: { loanId: string; lender: string; payoff: number }[];
  uses: { kind: string; label: string | null; amount: number; property: string | null; recorded: boolean }[];
  kept: string[];
  released: string[];
  notes: string | null;
}

export interface LoanComponent {
  id: string;
  loanId: string;
  label: string;              // "Group AA"
  loanKind?: string | null;   // "Direct Subsidized"
  originalAmount?: number | null;
  currentBalance?: number | null;
  interestRate?: number | null;
  monthlyPayment?: number | null;
  accruedInterest?: number | null;
  originationDate?: string | null;
  maturityDate?: string | null;
  notes?: string | null;
  sortOrder: number;
}

export interface LoanPayment {
  id: string;
  loanId: string;
  date: string;
  billAmount?: number;
  amount: number;
  lateFee?: number;
  status: BillStatus;
  principal?: number;
  interest?: number;
  escrow?: number;
  balanceAfter?: number;
  confirmationNumber?: string;
  notes?: string;
  /** The month it covers, first of the month; null → the month it was paid. */
  periodDate?: string | null;
  method?: LoanPaymentMethod | null;
}

export interface InsurancePolicy {
  id: string;
  propertyId: string;
  utilityAccountId?: string | null;
  carrier: string;
  policyNumber?: string;
  policyType: InsuranceType;
  premiumAmount: number;
  premiumFrequency: PremiumFrequency;
  effectiveDate?: string;
  expirationDate?: string;
  documentUrl?: string;
  notes?: string;
  isPersonal: boolean;
  isActive: boolean;
  property?: Pick<Property, 'id' | 'address' | 'nickname'>;
}

export interface TaxAssessment {
  id: string;
  propertyId: string;
  taxYear: string;
  assessedValue?: number;
  annualTaxAmount: number;
  installment1Due?: string;
  installment2Due?: string;
  installment1Paid?: string;
  installment2Paid?: string;
  status: TaxStatus;
  notes?: string;
  apn?: string | null;
  taxingAuthority?: string | null;
  installment1Amount?: number | string | null;
  installment2Amount?: number | string | null;
  escrowLoanId?: string | null;
  hasDocument?: boolean;
  installment1Delinquent?: string | null;
  installment2Delinquent?: string | null;
  billNumber?: string | null;
  landValue?: number | string | null;
  improvementValue?: number | string | null;
  marketValue?: number | string | null;
  exemptionsValue?: number | string | null;
  exemptionsNote?: string | null;
  baseYear?: string | null;
  taxRate?: number | string | null;
  specialAssessments?: SpecialAssessment[] | null;
  /** The late penalty and cost charged on each installment, paid or owed. */
  installment1Penalty?: number | string | null;
  installment2Penalty?: number | string | null;
  penaltiesOwed?: number | string | null;
  balanceOwed?: number | string | null;
  sourceUrl?: string | null;
  /** Where on the county's site a lookup read this year ("current bill page", "defaulted bill"). */
  sourceNote?: string | null;
  lookedUpAt?: string | null;
  /** The state's rules applied to this year (server-computed). */
  computed?: {
    calendar: { yearLabel: string; notes: string[] } | null;
    installments: { n: 1 | 2; amount: number | null; due: string | null; delinquentAfter: string | null; paid: string | null; state: 'paid' | 'upcoming' | 'due' | 'delinquent'; penalty: number;
      /** Paid after its date: the penalty on file, and what the state's rule adds. */
      paidLate?: { penalty: number | null; byRule: number } }[];
    discount: { by: string; rate: number } | null;
  };
  property?: Pick<Property, 'id' | 'address' | 'nickname'> & { city?: string; state?: string; county?: string | null };
}

export interface SpecialAssessment { name: string; amount: number; phone?: string | null; cfd?: boolean }

export interface TaxCalendarInfo {
  state: string; yearLabel: string; notes: string[];
  installments: { n: 1 | 2; due: string; delinquentAfter: string; penaltyRate: number; cost: number }[];
  discounts?: { by: string; rate: number }[];
}
export interface TaxTimeline {
  defaultDate: string | null; powerToSell: string | null; powerToSellCommercial: string | null;
  certificateSale: string | null; deedEligible: string | null; certificateExpires: string | null; notes: string[];
}
export type TaxDefaultStatus = 'OPEN' | 'PLAN' | 'REDEEMED' | 'SOLD';
export interface TaxDefault {
  id: string; propertyId: string; taxYear: string; status: TaxDefaultStatus;
  defaultNumber?: string | null; defaultDate?: string | null;
  taxAmount?: number | string | null; penalties?: number | string | null; costs?: number | string | null;
  amountToRedeem?: number | string | null; redeemGoodThrough?: string | null; powerToSellDate?: string | null;
  payPlan?: { started?: string | null; installment?: number | null; nextDue?: string | null; remaining?: number | null; balance?: number | null } | null;
  certificateNumber?: string | null; certificateHolder?: string | null; certificateRate?: number | string | null; certificateIssued?: string | null;
  redeemedOn?: string | null; notes?: string | null; sourceUrl?: string | null; lookedUpAt?: string | null;
  /** Later unpaid years this default's redemption also pays (California adds each to the parcel's default). */
  coversYears?: string[] | null;
  property?: { id: string; address: string; nickname?: string | null; state?: string | null; county?: string | null; type?: string };
  computed?: {
    timeline: TaxTimeline | null;
    redemption: { total: number; parts: { label: string; amount: number }[]; asOf: string; months: number } | null;
    stated: number | null;
    powerToSell: string | null;
    commercial: boolean;
  };
}

// ─── Compliance: citations, orders to comply, permits, inspections ─────────
export type ComplianceKind = 'CITATION' | 'NOTICE' | 'PERMIT' | 'INSPECTION';
export type ComplianceStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'APPEALED' | 'CLOSED';
export interface ComplianceViolation { code?: string | null; description?: string | null; correction?: string | null; fine?: number | null }
export interface ComplianceItem {
  id: string; propertyId: string; kind: ComplianceKind; title: string;
  agency?: string | null; caseNumber?: string | null; referenceNumber?: string | null;
  level?: 'WARNING' | 'FIRST' | 'SECOND' | 'THIRD' | 'FOURTH' | null;
  issuedDate?: string | null; violationDate?: string | null; dueDate?: string | null; paymentDueDate?: string | null; resolvedDate?: string | null;
  fineAmount?: number | string | null; apn?: string | null; escalation?: string | null;
  status: ComplianceStatus; violations?: ComplianceViolation[] | null;
  contactName?: string | null; contactPhone?: string | null; contactEmail?: string | null; notes?: string | null;
  documents?: { key: string; name: string }[] | null;
  property?: { id: string; address: string; nickname?: string | null; city?: string; state?: string };
  expenses?: { id: string; amount: number | string; date: string; category: ExpenseCategory; vendor?: string | null; description?: string | null }[];
  paid?: number; owed?: number | null;
}
export const COMPLIANCE_KIND_LABELS: Record<ComplianceKind, string> = { CITATION: 'Citation', NOTICE: 'Notice / order', PERMIT: 'Permit', INSPECTION: 'Inspection' };
export const COMPLIANCE_STATUS_LABELS: Record<ComplianceStatus, string> = { OPEN: 'Open', IN_PROGRESS: 'In progress', RESOLVED: 'Resolved', APPEALED: 'Appealed', CLOSED: 'Closed' };
export const CITATION_LEVEL_LABELS: Record<string, string> = { WARNING: 'Warning', FIRST: '1st citation', SECOND: '2nd citation', THIRD: '3rd citation', FOURTH: '4th citation' };

// ─── Development projects and money sent to them ───────────────────────────
export interface ProjectTotals {
  sentUsd: number; feesUsd: number; totalCostUsd: number; receivedLocal: number; transfersWithoutRate: number;
  averageRate: number | null; budgetUsedPct: number | null;
  byPurpose: Record<string, { usd: number; local: number; count: number }>; lastTransfer: string | null;
}
export interface ProjectTransfer {
  id: string; projectId: string; date: string; amountUsd: number | string; feeUsd?: number | string | null;
  exchangeRate?: number | string | null; amountLocal?: number | string | null; amountLocalComputed?: number | null;
  method?: string | null; recipient?: string | null; purpose?: string | null; bankAccountId?: string | null; bankAccountName?: string | null;
  reference?: string | null; notes?: string | null; hasDocument?: boolean;
}
export interface DevelopmentProject {
  id: string; name: string; country?: string | null; city?: string | null; address?: string | null; description?: string | null;
  localCurrency: string; budgetUsd?: number | string | null; budgetLocal?: number | string | null; floors?: number | null;
  status: 'PLANNING' | 'ACTIVE' | 'ON_HOLD' | 'COMPLETE'; startDate?: string | null; targetDate?: string | null; notes?: string | null;
  transferCount?: number; transfers?: ProjectTransfer[]; totals: ProjectTotals;
}
export const TRANSFER_PURPOSE_LABELS: Record<string, string> = {
  LAND: 'Land', DESIGN_PERMITS: 'Design & permits', FOUNDATION: 'Foundation', STRUCTURE: 'Structure / frame',
  MATERIALS: 'Materials', LABOR: 'Labor', FINISHING: 'Finishing', UTILITIES: 'Utilities & connections', OTHER: 'Other',
};

export interface Improvement {
  id: string;
  propertyId: string;
  description: string;
  category?: string;
  cost: number;
  contractor?: string;
  startDate?: string;
  completionDate?: string;
  documentUrl?: string;
  notes?: string;
  /** Not on the county's record (the assessor does not show it): the property report values it both ways. */
  notOnRecord?: boolean;
  /** Done with a permit, without one, or not known (null). */
  permitted?: boolean | null;
  addedSqft?: number | null;
  addedBedrooms?: number | null;
  addedBathrooms?: number | null;
  addedUnits?: number | null;
  property?: Pick<Property, 'id' | 'address' | 'nickname'>;
}

export interface LegalEvent {
  id: string;
  legalMatterId: string;
  date: string;
  eventType: string;
  title: string;
  notes?: string | null;
  outcome?: string | null;
  isCompleted: boolean;
  createdAt: string;
}

export interface LegalFee {
  id: string;
  legalMatterId: string;
  date: string;
  category: string;
  description?: string | null;
  amount: number;
  hours?: number | null;
  hourlyRate?: number | null;
  payee?: string | null;
  invoiceNumber?: string | null;
  isPaid: boolean;
  paidDate?: string | null;
  bankAccountId?: string | null;
  notes?: string | null;
  createdAt: string;
}

export interface LegalMatter {
  id: string;
  propertyId?: string | null;
  leaseId?: string | null;
  userId: string;
  title: string;
  matterType: string;
  status: LegalStatus;
  priority?: string | null;
  filedDate?: string | null;
  closedDate?: string | null;
  nextHearingDate?: string | null;
  responseDueDate?: string | null;
  statuteDeadline?: string | null;
  attorney?: string | null;
  attorneyFirm?: string | null;
  attorneyEmail?: string | null;
  attorneyPhone?: string | null;
  court?: string | null;
  jurisdiction?: string | null;
  judge?: string | null;
  caseNumber?: string | null;
  opposingParty?: string | null;
  opposingCounsel?: string | null;
  claimAmount?: number | null;
  judgmentAmount?: number | null;
  amountCollected?: number | null;
  settlementAmount?: number | null;
  outcome?: string | null;
  description?: string | null;
  notes?: string | null;
  documentUrl?: string | null;
  createdAt: string;
  property?: Pick<Property, 'id' | 'address' | 'nickname'> | null;
  lease?: {
    id: string;
    unit?: { unitLabel: string; property?: Pick<Property, 'id' | 'address' | 'nickname'> };
    leaseTenants?: { tenant: { id: string; fullName: string } }[];
  } | null;
  events?: LegalEvent[];
  fees?: LegalFee[];
  documents?: Document[];
}

export interface LegalSummary {
  totalMatters: number;
  openMatters: number;
  byType: Record<string, number>;
  totalFees: number;
  unpaidFees: number;
  claimExposure: number;
  judgmentsAwarded: number;
  judgmentsCollected: number;
  overdueDeadlines: number;
  upcoming: { matterId: string; title: string; kind: string; date: string }[];
}

// Free text in the database — this is the canonical list the UI offers, so a
// state-specific or unusual matter can still be typed in.
export const LEGAL_MATTER_TYPES: string[] = [
  'Eviction', 'Unlawful detainer', 'Notice to quit', 'Rent collection',
  'Lease dispute', 'Security deposit dispute', 'Habitability claim',
  'Lawsuit (defendant)', 'Lawsuit (plaintiff)', 'Small claims',
  'Contract dispute', 'Construction defect', 'Insurance claim / dispute',
  'Personal injury', 'Property damage', 'Code violation', 'HOA dispute',
  'Boundary / easement', 'Title dispute', 'Lien / mechanics lien',
  'Foreclosure', 'Bankruptcy (tenant)', 'Zoning / permitting',
  'Fair housing complaint', 'Collections / judgment enforcement', 'Other',
];

export const LEGAL_STATUS_LABELS: Record<string, string> = {
  OPEN: 'Open', PENDING_FILING: 'Pending filing', FILED: 'Filed',
  IN_LITIGATION: 'In litigation', DISCOVERY: 'Discovery',
  AWAITING_HEARING: 'Awaiting hearing', JUDGMENT: 'Judgment',
  APPEAL: 'On appeal', SETTLED: 'Settled', DISMISSED: 'Dismissed',
  COLLECTIONS: 'Collections', ON_HOLD: 'On hold', CLOSED: 'Closed',
};

// Ordered roughly by how a matter progresses, so the dropdown reads as a path.
export const LEGAL_STATUSES: string[] = [
  'OPEN', 'PENDING_FILING', 'FILED', 'IN_LITIGATION', 'DISCOVERY',
  'AWAITING_HEARING', 'JUDGMENT', 'APPEAL', 'COLLECTIONS', 'ON_HOLD',
  'SETTLED', 'DISMISSED', 'CLOSED',
];

export const LEGAL_CLOSED_STATUSES = ['CLOSED', 'SETTLED', 'DISMISSED'];

export const LEGAL_EVENT_TYPES: string[] = [
  'FILING', 'SERVICE', 'HEARING', 'MOTION', 'DISCOVERY', 'MEDIATION',
  'JUDGMENT', 'APPEAL', 'SETTLEMENT', 'LOCKOUT', 'NOTICE', 'CORRESPONDENCE', 'OTHER',
];

export const LEGAL_EVENT_LABELS: Record<string, string> = {
  FILING: 'Filing', SERVICE: 'Service of process', HEARING: 'Hearing',
  MOTION: 'Motion', DISCOVERY: 'Discovery', MEDIATION: 'Mediation',
  JUDGMENT: 'Judgment', APPEAL: 'Appeal', SETTLEMENT: 'Settlement',
  LOCKOUT: 'Lockout / writ', NOTICE: 'Notice served', CORRESPONDENCE: 'Correspondence',
  OTHER: 'Other',
};

export const LEGAL_FEE_CATEGORIES: string[] = [
  'RETAINER', 'HOURLY', 'FLAT_FEE', 'FILING_FEE', 'SERVICE_FEE',
  'COURT_COST', 'EXPERT', 'TRANSCRIPT', 'SETTLEMENT', 'JUDGMENT_PAID', 'OTHER',
];

export const LEGAL_FEE_LABELS: Record<string, string> = {
  RETAINER: 'Retainer', HOURLY: 'Hourly billing', FLAT_FEE: 'Flat fee',
  FILING_FEE: 'Court filing fee', SERVICE_FEE: 'Process service',
  COURT_COST: 'Court costs', EXPERT: 'Expert / witness', TRANSCRIPT: 'Transcript',
  SETTLEMENT: 'Settlement paid', JUDGMENT_PAID: 'Judgment paid', OTHER: 'Other',
};

export const LEGAL_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];

export const LEGAL_DOC_CATEGORIES = ['LEGAL', 'CONTRACT', 'COURT_FILING', 'CORRESPONDENCE', 'IDENTITY', 'OTHER'];

export interface PropertyPnL {
  propertyId: string;
  propertyName: string;
  /** Scheduled rent from the leases (the rent roll), pro-rated by months. */
  rentalIncome: number;
  /** Rent payments actually recorded in the period. */
  rentCollected?: number;
  rentRollMonthly?: number;
  rentMonths?: number;
  operatingExpenses: number;
  insuranceExpense: number;
  propertyTaxExpense: number;
  noi: number;
  debtService: number;
  cashFlow: number;
}

export interface MonthlyPnL {
  month: string;
  label: string;
  rentalIncome: number;
  rentCollected?: number;
  operatingExpenses: number;
  insuranceExpense: number;
  propertyTaxExpense: number;
  noi: number;
  debtService: number;
  cashFlow: number;
}

export interface UtilityAccount {
  /** The owner's own bill, kept for fetching and paying but not a cost of the property (the Bills page's Personal section). */
  isPersonal?: boolean;
  /** The household member a personal bill belongs to; null is the owner. */
  memberId?: string | null;
  id: string;
  propertyId: string;
  providerName: string;
  providerSlug: string;
  accountNumber?: string;
  loginUrl?: string;
  // The name the bill is addressed to, for a lookup page (account number + name, no sign-in).
  lookupName?: string | null;
  /** The customer ID a bill lookup page asks for beside the account number (Tyler Munis). */
  lookupCustomerId?: string | null;
  /** The mailing ZIP a lookup page asks for with the policy number (California FAIR Plan). */
  lookupZip?: string | null;
  // The website is a bill lookup page: no login, the name on the bill instead.
  lookupPage?: boolean;
  /** What the lookup page asks for beside the account number, and where it is. */
  lookupKind?: 'customer' | 'name' | 'zip' | null;
  lookupUrl?: string | null;
  category: UtilityCategory;
  // Which unit this meter serves, if it serves one. serviceLabel covers the
  // rest — "House meter", "Laundry room" — so several meters for one utility
  // on the same property can be told apart.
  unitId?: string | null;
  unit?: { id: string; unitLabel: string } | null;
  serviceLabel?: string | null;
  notes?: string;
  // How often this account bills, and what one bill looks like. A bill that
  // doesn't arrive monthly must not be counted at full value in one month.
  billingCadence?: BillingCadence;
  termMonths?: number | null;
  expectedAmount?: number | string | null;
  /** Net-metering (solar) account: charges settle once a year at the true-up. */
  hasTrueUp?: boolean;
  trueUpDate?: string | null;
  /** Paid by the lender from the mortgage escrow: the loan that carries it.
   *  Its bills read as paid and are left out of what is owed or spent. */
  escrowLoanId?: string | null;
  escrowLoan?: { id?: string; lender: string; loanType?: string; monthlyPayment?: number | string | null; escrowAmount?: number | string | null } | null;
  /** The share of each mortgage payment that goes toward this account. */
  escrowMonthlyAmount?: number | string | null;
  syncEnabled: boolean;
  hasCredentials?: boolean;
  isActive: boolean;
  lastSyncedAt?: string;
  lastSyncStatus?: SyncStatus;
  lastSyncError?: string;
  createdAt: string;
  statements?: Statement[];
  payments?: Payment[];
}

export type BillingCadence =
  | 'MONTHLY' | 'QUARTERLY' | 'SEMI_ANNUAL' | 'ANNUAL'
  | 'TERM' | 'ONE_TIME' | 'IRREGULAR';

export interface Statement {
  id: string;
  utilityAccountId: string;
  /** YYYY-MM it is named and placed under (backend lib/billMonths.ts), where the server sent it. */
  billMonth?: string | null;
  billNth?: number | null;
  statementDate: string;
  // A deposit taken at the start of a term rather than a period's charge —
  // on file, but excluded from monthly totals and averages.
  isDownPayment?: boolean;
  /** An installment from a policy's payment schedule, ahead of its bill. */
  isScheduled?: boolean;
  // An arrears installment charged inside this bill: repayment of old debt,
  // not this period's service. Excluded from operating cost by default.
  paymentPlanAmount?: number | string | null;
  /** The owner's word over every paid inference: 'UNPAID' keeps the bill open. */
  paidOverride?: 'UNPAID' | 'PAID' | null;
  /** Net metering: the part of this period's charge deferred to the annual
   *  true-up, the deferred balance after this bill, and the true-up date.
   *  Payable now = amountDue − trueUpDeferred + pastDueCarried. */
  trueUpDeferred?: number | string | null;
  trueUpBalance?: number | string | null;
  trueUpDate?: string | null;
  dueDate?: string;
  billingPeriodStart?: string;
  billingPeriodEnd?: string;
  amountDue?: number;
  amountPaid?: number;
  balance?: number;
  chargesExcludingFees?: number;
  penaltiesFees?: number;
  pastDueCarried?: number;
  notes?: string;
  usageValue?: number;
  usageUnit?: string;
  ratePlan?: string;
  pdfS3Key?: string;
  createdAt: string;
  rawDataJson?: Record<string, unknown>;
  utilityAccount?: Pick<UtilityAccount, 'providerName' | 'category'> & {
    property?: Pick<Property, 'address' | 'nickname'>;
  };
}

export interface StatementSummaryRow {
  id: string;
  statementDate: string;
  billingPeriodStart?: string | null;
  billingPeriodEnd?: string | null;
  dueDate: string | null;
  amountDue: number | null;
  amountPaid: number | null;
  chargesExcludingFees: number | null;
  penaltiesFees: number | null;
  pastDueCarried: number | null;
  totalDueWithPastDue: number | null;
  notes?: string | null;
  utilityAccountId: string;
  providerName: string;
  category: UtilityCategory;
  propertyId: string;
  propertyLabel: string;
}

export interface PaymentBreakdown {
  statementId: string | null; statementLabel: string | null;
  toFees: number; toPastDue: number; toInstallment: number; toCurrent: number;
  overpaid: number; creditUsed: number; transactionFee: number; totalOut: number; remainingAfter: number;
}

export interface Payment {
  id: string;
  utilityAccountId: string;
  statementId?: string;
  amount: number;
  /** Processing / convenience fee paid on top of the amount. */
  feeAmount?: number | null;
  // A late fee this payment added to its bill.
  lateFeeAdded?: number | null;
  /** The fees behind lateFeeAdded, by kind (lib/feeKinds.ts). */
  feesAddedJson?: { kind: string; amount: number }[] | null;
  /** What this payment took off the account's payment plan (set server-side). */
  planApplied?: number | null;
  /** What this payment took off the loan linked to the account (set server-side). */
  loanApplied?: number | null;
  /** Set on each part of one payment that was split across several bills. */
  splitGroupId?: string | null;
  breakdown?: PaymentBreakdown | null;
  paymentDate: string;
  confirmationNumber?: string;
  paymentMethod?: string;
  status: PaymentStatus;
  bankAccountId?: string | null;
  bankAccount?: Pick<BankAccount, 'id' | 'name' | 'bank' | 'last4'> | null;
  notes?: string;
  createdAt: string;
  utilityAccount?: {
    propertyId?: string;
    providerName: string;
    category: UtilityCategory;
    property?: Pick<Property, 'id' | 'address' | 'nickname'>;
  };
}

export interface AIInsight {
  id: string;
  propertyId: string;
  utilityAccountId?: string;
  insightType: InsightType;
  severity: InsightSeverity;
  title: string;
  body: string;
  recommendation?: string;
  potentialSavings?: number;
  isRead: boolean;
  isDismissed: boolean;
  createdAt: string;
  property?: Pick<Property, 'address' | 'nickname' | 'city'>;
  utilityAccount?: Pick<UtilityAccount, 'providerName' | 'category'>;
  /** The bookkeeper's key ("late-fee:<id>", "loan-maturity:<id>"): what the insight is about. */
  dedupeKey?: string | null;
}

export interface DashboardSummary {
  totalProperties: number;
  totalUtilityAccounts: number;
  monthlyTotal: number;
  unreadInsights: number;
  alertInsights: number;
  billsDueSoon: number;
  billsDueSoonList?: {
    id: string; dueDate: string; amountDue: number | null; pastDueCarried: number | null; periodEnd: string;
    accountId: string; providerName: string; category: UtilityCategory; propertyId: string; propertyLabel: string;
  }[];
}

// ─── UI helpers ───────────────────────────────────────────

export const CATEGORY_LABELS: Record<UtilityCategory, string> = {
  ELECTRIC: 'Electric', GAS: 'Gas', WATER: 'Water', SEWER: 'Sewer',
  TRASH: 'Trash', SOLAR: 'Solar', INTERNET: 'Internet', PHONE: 'Phone',
  INSURANCE: 'Insurance', HOA: 'HOA', TAXES: 'Taxes', LOAN: 'Loan', CREDIT_CARD: 'Credit Card', OTHER: 'Other',
};

export const CATEGORY_COLORS: Record<UtilityCategory, string> = {
  ELECTRIC: '#F5A623', GAS: '#5DCAA5', WATER: '#378ADD', SEWER: '#7F77DD',
  TRASH: '#888780', SOLAR: '#EF9F27', INTERNET: '#D4537E', PHONE: '#F0997B',
  INSURANCE: '#E24B4A', HOA: '#1D9E75', TAXES: '#534AB7', LOAN: '#4AA8E2', CREDIT_CARD: '#C9598A', OTHER: '#B4B2A9',
};

export const LOAN_TYPE_LABELS: Record<string, string> = {
  MORTGAGE: 'Mortgage', HELOC: 'HELOC', AUTO: 'Auto', PERSONAL: 'Personal',
  STUDENT: 'Student', INSTALLMENT_PLAN: 'Installment Plan',
  CREDIT_LINE: 'Credit Line', SELLER_FINANCING: 'Seller Financing',
  DSCR: 'DSCR', COMMERCIAL: 'Commercial', HARD_MONEY: 'Hard Money', OTHER: 'Other',
};

export const INSURANCE_TYPE_LABELS: Record<string, string> = {
  PROPERTY: 'Property / homeowners', AUTO: 'Auto', RENTERS: 'Renters', LIABILITY: 'Liability', FLOOD: 'Flood', UMBRELLA: 'Umbrella',
  HEALTH: 'Health / medical', DENTAL: 'Dental', VISION: 'Vision', LIFE: 'Life', BUSINESS: 'Business', OTHER: 'Other',
};

export const PROPERTY_TYPE_LABELS: Record<PropertyType, string> = {
  PRIMARY: 'Primary home', RENTAL: 'Rental', INVESTMENT: 'Investment', COMMERCIAL: 'Commercial',
  MIXED_USE: 'Mixed-use',
  RESIDENTIAL_SINGLE: 'Single-family', RESIDENTIAL_MULTI: 'Multi-family',
  LAND: 'Land', GOLF_COURSE: 'Golf course', OTHER: 'Other',
};

export const SEVERITY_PILL: Record<InsightSeverity, string> = {
  ALERT: 'pill-red', WARNING: 'pill-amber', INFO: 'pill-blue',
};

export const EXPENSE_CATEGORY_LABELS: Record<ExpenseCategory, string> = {
  UTILITIES: 'Utilities', REPAIRS_MAINTENANCE: 'Repairs & Maintenance',
  LANDSCAPING: 'Landscaping', PROPERTY_MANAGEMENT: 'Property Management',
  LEGAL: 'Legal', INSURANCE: 'Insurance', PROPERTY_TAX: 'Property Tax',
  HOA: 'HOA', MORTGAGE_DEBT_SERVICE: 'Mortgage / Debt Service',
  CAPITAL_IMPROVEMENT: 'Capital Improvement', SUPPLIES: 'Supplies',
  TRAVEL: 'Travel', ADVERTISING: 'Advertising', OTHER: 'Other',
  HANDYMAN: 'Handyman', PERMITS: 'Permits', CITATIONS_FINES: 'Citations & Fines',
  AUTO_LOAN: 'Auto Loan', AUTO_INSURANCE: 'Auto Insurance',
  CREDIT_CARD: 'Credit Cards', MEDICAL: 'Medical', PHONE: 'Phone',
  STUDENT_LOAN: 'Student Loan', LIFE_INSURANCE: 'Life Insurance',
  SUBSCRIPTIONS: 'Subscriptions',
};

// ─── Budget / Bank ─────────────────────────────────────────

export type BankAccountType = 'CHECKING' | 'SAVINGS' | 'CREDIT_CARD' | 'DEBIT_CARD' | 'CASH_POOL';
export const BANK_ACCOUNT_TYPE_LABELS: Record<BankAccountType, string> = { CHECKING: 'Checking', SAVINGS: 'Savings', CREDIT_CARD: 'Credit card', DEBIT_CARD: 'Debit card', CASH_POOL: 'Cash / digital wallet' };
export const CARD_NETWORKS = ['Visa', 'Mastercard', 'Amex', 'Discover', 'Other'];
export type OtherIncomeCategory =
  | 'APPLIANCE_SERVICE' | 'APPLIANCE_DELIVERY' | 'APPLIANCE_SALE'
  | 'GOVERNMENT_BENEFIT' | 'INTERNATIONAL' | 'LOAN_RECEIVED'
  | 'SECURITY_DEPOSIT' | 'DEPOSIT_REFUND_IN' | 'LAUNDRY' | 'OTHER';

export interface BankAccount {
  id: string;
  name: string;
  /** The owner's short name for what it is for ("Personal", "Elm Grove account"), shown after x1234. */
  nickname?: string | null;
  last4?: string;
  bank?: string;
  ownerLabel?: string | null;
  cardNetwork?: string | null;
  cardExpiry?: string | null;
  accountType: BankAccountType;
  isActive: boolean;
  sortOrder: number;
  notes?: string;
  watchForRentPayments?: boolean;
  watchForExpenses?: boolean;
  plaidAccountId?: string | null;
  balance: number;
  available?: number;
  creditLimit?: number;
  asOfDate?: string;
}

// Money committed from an account that the bank has not taken yet: a check
// in the mail, a payment scheduled on a lender's site. Subtracted from the
// balance by the pay planner until it is marked cleared.
export type PendingOutflowKind = 'CHECK' | 'SCHEDULED' | 'TRANSFER' | 'CARD' | 'OTHER';
export const PENDING_OUTFLOW_KIND_LABELS: Record<PendingOutflowKind, string> = {
  CHECK: 'Check sent', SCHEDULED: 'Scheduled payment', TRANSFER: 'Transfer', CARD: 'Card charge', OTHER: 'Other',
};
export interface PendingOutflow {
  id: string;
  bankAccountId: string;
  amount: number;
  description: string;
  kind: PendingOutflowKind;
  /** OUT: going out (a check written, a payment scheduled). IN: coming in (checks deposited). */
  direction?: 'IN' | 'OUT';
  /** What made it: rent:<id> or slip:… (checks deposited in Sollux); null when entered by hand. */
  sourceRef?: string | null;
  /** plaid:<transaction> when the bank's transaction cleared it, manual when marked by hand. */
  clearedBy?: string | null;
  expectedDate?: string | null;
  loanId?: string | null;
  loan?: { id: string; lender: string };
  cleared: boolean;
  clearedAt?: string | null;
  notes?: string | null;
  createdAt: string;
}

// The pay planner's answer: what is due in the window, what is free in each
// account once pending outflows are off, and which account pays what.
export interface PayPlanAccount {
  id: string;
  name: string;
  bank: string | null;
  last4: string | null;
  ownerLabel: string | null;
  accountType: BankAccountType;
  balance: number;
  available: number | null;
  asOfDate: string | null;
  stale: boolean;
  pending: { id: string; amount: number; description: string; kind: PendingOutflowKind; expectedDate: string | null; loanId: string | null }[];
  pendingTotal: number;
  cushion: number;
  spendable: number;
  assigned: number;
  remaining: number;
  /** How far the payments planned from it go past what it can spare, what deposits and transfers make up, what is still short. */
  shortBy?: number;
  madeUp?: number;
  stillShort?: number;
}
export interface PayPlanObligation {
  key: string;
  kind: 'LOAN' | 'UTILITY';
  id: string;
  label: string;
  detail: string | null;
  propertyId: string | null;
  amount: number;
  dueDate: string;
  daysUntil: number;
  status: 'DUE' | 'SENT' | 'SHORT';
  preferredAccountId: string | null;
  payFrom: { accountId: string; amount: number }[];
  reason: string;
  link: string;
  /** How this one gets paid: method, where a check goes, the lender's account. */
  howToPay?: string | null;
  payUrl?: string | null;
}
export interface PayPlan {
  asOf: string;
  horizonDays: number;
  cushion: number;
  accounts: PayPlanAccount[];
  obligations: PayPlanObligation[];
  /** Cash, checks on hand, app balances (Cash, checks & apps): deposited before they can pay a lender. */
  funds?: { label: string; amount: number; detail: string | null; asOf: string | null }[];
  /** Making up an account that is short — deposits first, a transfer (kind TRANSFER) only for the rest — and checks on hand to deposit. */
  deposits?: { kind?: 'DEPOSIT' | 'TRANSFER'; from: string; fromAccountId?: string | null; amount: number; intoAccountId: string; into: string; why: string; makeUp?: boolean }[];
  totals: { due: number; sent: number; spendable: number; afterPlan: number; short: number };
  warnings: string[];
}

export interface OtherIncome {
  id: string;
  category: OtherIncomeCategory;
  description?: string;
  amount: number;
  receivedDate: string;
  method?: string;
  isRecurring: boolean;
  notes?: string;
  createdAt: string;
}

/** What rent money was for (backend lib/rentReceived.ts): rent + fees + over + pastDue = total. */
export interface RentReceived {
  /** Toward the month's own rent. */
  rent: number;
  /** Late fees and other charges on the month. */
  fees: number;
  /** Paid over the month's rent and charges. */
  over: number;
  /** Came in during the month for rent owed from before it. */
  pastDue: number;
  total: number;
  /** Paid for a later month, and not received yet: neither is in the total. */
  ahead: number;
  pending: number;
  /** Of the total, credits given in place of money. */
  credits: number;
  /** Of the month's own money, what came in before the month began. */
  early: number;
}
/** A tenant not on the month's rent roll who paid something in it (one who left, or whose lease has not started). */
export interface OffRollRent { leaseId: string; tenant: string; unit: string; property: string; propertyId: string; left: boolean; arrearsBalance: number; received: RentReceived }

export interface BudgetRentRow {
  leaseId: string;
  /** The status of an eviction under way on the lease (a legal matter's status), or null. */
  eviction?: string | null;
  tenant: string;
  tenantId: string | null;
  unit: string;
  property: string;
  propertyId: string;
  expected: number;
  /** Everything collected (received.total). */
  collected: number;
  received: RentReceived;
  remaining: number;
  arrearsBalance: number;
  status: 'paid' | 'partial' | 'unpaid';
  /** Where the month stands today (lib/rentDueState.ts): not due before the due day, due through the
   *  grace days, late after them, back rent once the month has ended. */
  state?: import('../lib/rentDueState').DueState;
  dueOn?: string;
  lateAfter?: string;
}

export interface BudgetMortgageRow {
  loanId: string;
  lender: string;
  property: string;
  monthlyPayment: number;
  paid: number;
  paidDate: string | null;
  status: 'paid' | 'unpaid';
}

export interface BudgetUtilityRow {
  statementId: string;
  provider: string;
  category: string;
  property: string;
  propertyId: string;
  amountDue: number;
  amountPaid: number;
  dueDate: string | null;
  status: 'paid' | 'unpaid';
}

export interface DelinquencyTenant {
  leaseId: string;
  tenant: string;
  tenantId: string | null;
  unit: string;
  property: string;
  propertyId: string;
  monthlyRent: number;
  arrears: number;
  lastPaymentDate: string | null;
  lastPaymentAmount: number;
  daysSincePay: number;
  recentMonthlyAvg: number;
  score: number;
  computedLikelihood: 'high' | 'medium' | 'low' | 'none';
  likelihood: 'high' | 'medium' | 'low' | 'none';
  isManualOverride: boolean;
  manualLikelihoodNote: string | null;
  expectedCollection: number;
}

export interface BudgetSummary {
  year: number;
  month: number;
  rent: {
    rows: BudgetRentRow[];
    expected: number;
    collected: number;
    /** What the tenants still owe of the month's rent. */
    outstanding: number;
    received: RentReceived;
    offRoll: OffRollRent[];
  };
  mortgages: {
    rows: BudgetMortgageRow[];
    total: number;
    paid: number;
    unpaid: number;
  };
  utilities: {
    rows: BudgetUtilityRow[];
    total: number;
    paid: number;
    unpaid: number;
  };
  otherIncome: { rows: OtherIncome[]; total: number };
  expenses: { total: number };
  bankAccounts: BankAccount[];
  cashSummary: { totalBankBalance: number; totalCash: number; totalCashOnHand: number };
  summary: {
    totalIncome: number;
    totalExpected: number;
    totalExpenses: number;
    realisticNet: number;
    idealNet: number;
  };
}

export interface BudgetForecastMonth {
  month: string;
  label: string;
  rentalIncome: number;
  mortgages: number;
  utilities: number;
  netCashFlow: number;
}

export interface BudgetForecast {
  months: BudgetForecastMonth[];
  baseline: {
    rentBaseline: number;
    mortgageBaseline: number;
    utilityBaseline: number;
    activeLeaseCount: number;
    activeLoanCount: number;
    utilityAccountsWithData: number;
  };
}

export const OTHER_INCOME_LABELS: Record<OtherIncomeCategory, string> = {
  APPLIANCE_SERVICE:   'Appliance – Service Call',
  APPLIANCE_DELIVERY:  'Appliance – Delivery',
  APPLIANCE_SALE:      'Appliance – Sale',
  GOVERNMENT_BENEFIT:  'Govt Benefit (SSI / Section 8)',
  INTERNATIONAL:       'International Transfer (TapTap)',
  LOAN_RECEIVED:       'Loan Received',
  SECURITY_DEPOSIT:    'Security Deposit Collected',
  DEPOSIT_REFUND_IN:   'Deposit Refund Received',
  LAUNDRY:             'Laundry Income',
  OTHER:               'Other',
};

// ─── TURNOVER ────────────────────────────────────────────
// Derived from the lease timeline of each unit — see backend/src/routes/turnover.ts.
export interface Tenancy {
  leaseId: string;
  tenants: string[];
  businessName: string | null;
  startDate: string;
  endDate: string | null;
  rentAmount: number;
  status: LeaseStatus;
  leaseType: LeaseType;
  isCurrent: boolean;
  months: number | null;
}

export interface Turnover {
  outgoingLeaseId: string;
  incomingLeaseId: string;
  outgoingTenants: string[];
  incomingTenants: string[];
  vacatedOn: string;
  reoccupiedOn: string;
  daysVacant: number;
  rentLost: number;
  previousRent: number;
  newRent: number;
  rentChange: number;
  rentChangePct: number | null;
}

export interface UnitTurnover {
  unitId: string;
  unitLabel: string;
  propertyId: string;
  propertyAddress: string;
  tenancies: Tenancy[];
  turnovers: Turnover[];
  currentVacancy: {
    /** Null when not known: a lease ended with no end date, or a unit never let on a property with no acquisition date. */
    vacatedOn: string | null;
    daysVacant: number | null;
    lostSoFar: number | null;
    lastRent: number | null;
    lastTenants: string[];
    /** No lease ever recorded on the unit. */
    neverLet?: boolean;
  } | null;
  /** The first lease on record starts over a year after the purchase: earlier tenants were not entered. */
  earlierNotOnRecord?: boolean;
  /** Empty from the acquisition date to the first move-in. */
  sinceAcquisition?: { acquiredOn: string; firstMoveIn: string; daysVacant: number; rentLost: number; rent: number; tenants: string[] } | null;
}

export interface TurnoverReport {
  summary: {
    turnovers: number;
    avgVacancyDays: number | null;
    longestVacancyDays: number | null;
    totalDaysVacant: number;
    totalRentLost: number;
    /** Units whose property has no acquisition date: vacancy before the first lease is not counted. */
    noAcquisitionDate?: number;
    avgTenancyMonths: number | null;
    avgRentChange: number | null;
    currentlyVacant: number;
    ongoingRentLost: number;
    unitsTracked: number;
  };
  units: UnitTurnover[];
}

// How a utility bill was paid. Free-text in the database; these are the options
// the UI offers so entries stay consistent enough to group.
export const UTILITY_PAYMENT_METHODS = [
  'ACH', 'Auto-pay', 'Card', 'Check', 'Cash', 'Online portal', 'Money order', 'Credit / adjustment', 'Other',
];
/** A credit from the provider (a waived or refunded charge): it settles a bill like a payment but is not money paid out. */
export const CREDIT_METHOD = 'Credit / adjustment';
export const isCreditPayment = (p: { paymentMethod?: string | null }) => p?.paymentMethod === CREDIT_METHOD;

export const PAYMENT_STATUS_LABELS: Record<string, string> = {
  PAID: 'Paid', PENDING: 'Pending', PARTIAL: 'Partial', FAILED: 'Failed',
};
