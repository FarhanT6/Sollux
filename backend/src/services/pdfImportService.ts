/**
 * PDF Import Service
 *
 * Accepts raw PDF buffers, extracts billing data via Claude,
 * then auto-matches to the user's existing utility accounts by
 * account number (primary) or service address + provider name (fallback).
 */
import fs from 'fs';
import { premiumBreakdownFromText, coverageLimitsFromText, deductibleFromText, termCost } from '../lib/policyPremium';
import { websiteFromText } from '../lib/providerDirectory';
import path from 'path';
import Anthropic from '@anthropic-ai/sdk';
import { askClaude, jsonIn } from '../ai/models';
import { providersLookAlike } from './providerMatch';
import { db } from '../config/db';
import { liftMarksSettledBy } from './paidMarks';
import { decrypt } from '../crypto/encrypt';
import { syncLoanFromComponents } from './loanComponents';
import { Prisma } from '@prisma/client';
import { flattenFormFields, layoutText } from './pdfForms';
import { readCardStatementText, type CardTextReading } from '../lib/cardStatementText';
import { compareWithOwner, type StatementConflict } from './statementConflict';

// Read the API key directly from the .env file — reliable regardless of
// process.cwd() or ESM vs CJS module context (dotenv uses cwd which can vary).
function loadAnthropicKey(): string {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;

  // Walk up from this file's directory until we find a .env with the key
  const candidates = [
    path.resolve('/Users/farhan/Sollux/backend/.env'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../backend/.env'),
  ];

  for (const envPath of candidates) {
    try {
      const content = fs.readFileSync(envPath, 'utf-8');
      const match   = content.match(/^ANTHROPIC_API_KEY\s*=\s*(.+)$/m);
      if (match?.[1]?.trim()) {
        const key = match[1].trim();
        process.env.ANTHROPIC_API_KEY = key; // cache for subsequent calls
        return key;
      }
    } catch { /* file not found, try next */ }
  }

  throw new Error('ANTHROPIC_API_KEY not found in environment or .env file');
}

function getAnthropic() {
  return new Anthropic({
    apiKey: loadAnthropicKey(),
    defaultHeaders: { 'anthropic-beta': 'pdfs-2024-09-25' },
  });
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ExtractedBillData {
  providerName:       string | null;
  /** The provider's website as the bill prints it ("Access your account online at nationwide.com"). */
  providerWebsite?:   string | null;
  /** A customer number / customer ID printed apart from the account number (bill lookup pages ask for it). */
  customerNumber?:    string | null;
  /** The name the bill is addressed to, as printed (bill lookup pages ask for it). */
  nameOnBill?:        string | null;
  serviceAddress:     string | null;
  accountNumber:      string | null;
  statementDate:      string | null;   // YYYY-MM-DD
  dueDate:            string | null;
  billingPeriodStart: string | null;
  billingPeriodEnd:   string | null;
  amountDue:          number | null;
  previousBalance:    number | null;
  paymentsReceived:   number | null;
  currentCharges:     number | null;
  // An arrears installment charged inside this bill, itemised by some
  // providers as its own line ("Payment Plan" on a City of Brawley bill).
  paymentPlanAmount:  number | null;
  /** The single figure the bill asks to be paid now — its "Total Amount Due"
   *  box — negative when the account is in credit. Kept apart from
   *  amountDue (this period's charges) so the two can be reconciled. */
  statedTotalDue?:    number | null;
  /** Everything owed including what a payment arrangement has deferred
   *  ("Total Account Balance" on an SDG&E bill). */
  totalAccountBalance?: number | null;
  /** What an insurance billing statement says about the policy it bills:
   *  which policy, its coverage term, the term premium, the installment.
   *  A new policy number with a later coverage start is a renewal. */
  insurance?: {
    policyNumber: string | null;
    coverageStart: string | null;   // YYYY-MM-DD
    coverageEnd: string | null;
    termPremium: number | null;     // the policy's full premium for the term
    installment: number | null;     // per-installment amount, before service charge
    serviceCharge: number | null;
    installmentsRemaining: number | null;
    renewedOn: string | null;       // date the renewal posted, when the statement says
    /** What is insured — the same shape for every carrier and every kind of
     *  cover, read off a bill, a renewal offer, a declarations page, a
     *  welcome letter or an ID card alike. */
    insuranceType?: 'PROPERTY' | 'AUTO' | 'RENTERS' | 'LIABILITY' | 'FLOOD' | 'UMBRELLA' | 'HEALTH' | 'DENTAL' | 'VISION' | 'LIFE' | 'BUSINESS' | 'OTHER' | null;
    carrier?: string | null;        // the underwriter when it differs from the brand
    autoPay?: boolean | null;       // payments are taken automatically on the dates below
    totalCost?: number | null;      // term premium plus billing fees, when printed
    /** "To pay premium in full: $4,479.72" — the whole term paid at once,
     *  the figure a lender paying from escrow (or an owner paying the term
     *  up front) pays instead of the installments. */
    payInFull?: number | null;
    /** Every installment the document lists, date and amount. */
    paymentSchedule?: { date: string; amount: number; principal?: number | null; interest?: number | null }[] | null;
    /** What the schedule's dates are: 'invoice' when its column is the date
     *  each installment is billed (AmTrust's "Policy Installments": Invoice
     *  Date 8/3/2026, the bill due Aug 23), else 'due'. */
    scheduleDates?: 'invoice' | 'due' | null;
    /** Fee rows the schedule prints among the installments (AmTrust: "Late
     *  Fee $20.00 8/28/2026", "Reinstatement Fee $50.00 9/17/2026"). */
    fees?: { date: string; amount: number; label: string }[] | null;
    /** Vehicles, addresses or people covered, as printed. */
    insuredItems?: string[] | null;
    /** The number was printed under a "Policy Number" label, so it stands
     *  even when it is also the billing account number (Progressive). */
    policyNumberExplicit?: boolean;
    /** Running totals an installment invoice prints (AmTrust: "Total Policy
     *  Cost / Total Billed To Date / Total Paid To Date / Currently Due").
     *  The difference between two bills' figures says what was billed and
     *  paid between them. */
    policyCost?: number | null;
    billedToDate?: number | null;
    paidToDate?: number | null;
    currentlyDue?: number | null;
    /** The term's cost as printed, part by part: the base premium, each tax
     *  and fee the carrier adds (surplus lines tax, stamping fee, policy fee),
     *  and a broker's or agency's own fee last (lib/policyPremium.ts). */
    premiumLines?: { label: string; amount: number }[] | null;
    /** The broker's or agency's fee on top of the company's premium and fees
     *  ("Agency Fee $50.00" in a broker fee agreement); termPremium is then
     *  the company's total and totalCost the two together. */
    agencyFee?: number | null;
    /** Each limit the coverage section prints, and the deductible. */
    coverageLimits?: { label: string; amount: number; note?: string | null }[] | null;
    deductible?: number | null;
  } | null;
  /** A premium finance agreement: a lender (Capital Premium Financing,
   *  IPFS, First Insurance Funding) pays the carrier the term premium and is
   *  repaid in equal monthly payments with interest. Its "Loan Summary"
   *  describes the loan; a "Notice of Acceptance" bills nothing itself. */
  premiumFinance?: {
    lender: string | null;
    loanNumber: string | null;
    totalPremiums: number | null;     // the premiums financed plus the down payment
    amountFinanced: number | null;
    downPayment: number | null;
    financeCharge: number | null;     // total interest over the term
    payment: number | null;           // one monthly payment
    apr: number | null;               // percent
    numberOfPayments: number | null;
    effectiveDate: string | null;     // YYYY-MM-DD
    firstDueDate: string | null;      // YYYY-MM-DD
    loanBalance: number | null;       // payments still to come, as stated
    /** Fees the lender's ledger charged (late fee, convenience fee), each
     *  on its date; a waived fee is listed with a negative amount. */
    fees?: { date: string; amount: number; label: string }[] | null;
  } | null;
  /** The individual loans a servicer bills together on one statement
   *  (a federal student-loan "Account Snapshot": Group AA Direct Subsidized,
   *  Group BB Direct Unsubsidized), each with its own principal and rate. */
  loanGroups?: {
    label: string;                      // "Group AA"
    loanKind: string | null;            // "DIRECT SUB"
    originalPrincipal: number | null;
    outstandingPrincipal: number | null;
    interestRate: number | null;        // percent
    monthlyPayment: number | null;
    accruedInterest: number | null;     // unpaid interest outstanding
    disbursedOn: string | null;         // YYYY-MM-DD
    payoffDate: string | null;          // YYYY-MM-DD
  }[] | null;
  /** A payment arrangement the bill itself reports, as SDG&E's "Pay
   *  Agreement Plan" box does. The remaining balance is owed but not due;
   *  one installment is billed each cycle inside the charges. */
  paymentPlan?: {
    original: number | null;
    remaining: number | null;
    installment: number | null;
    installmentsTotal: number | null;
    installmentsRemaining: number | null;
    began: string | null;
    agreementNumber: string | null;
  } | null;
  /** Payments a running-ledger statement lists one by one (HOA managers
   *  such as Seabreeze / CINC), each on its own date. Recorded as separate
   *  payments rather than one lump "payments received". */
  ledgerPayments?:    { date: string; amount: number; description: string }[] | null;
  /**
   * One loan's statement (an auto loan, a personal loan, a mortgage, a credit-union loan): the
   * loan's own figures, which go to the loan the account is (services/loanStatements.ts) — its
   * balance after the period, the rate, the regular payment, the due date.
   */
  loanStatement?: {
    description: string | null;     // what the loan is for, as printed ("2019 Sample Sedan")
    beginningBalance: number | null;
    endingBalance: number | null;    // the principal owed after the period
    regularPayment: number | null;   // the monthly payment
    pastDue: number | null;
    totalDue: number | null;         // what the statement asks for now
    dueDate: string | null;
    apr: number | null;              // percent
    ytdInterest: number | null;
    /** Each payment in its transaction table, split as the lender applied it (escrow on a mortgage), and the balance after it. */
    payments?: { date: string; amount: number; principal: number | null; interest: number | null; fees: number | null; escrow?: number | null; balance?: number | null }[] | null;
  } | null;
  /** The statement's own transaction table ("Previous Transaction Detail",
   *  "Transaction Activity"): every row as printed, amount signed as a
   *  movement on the account (payments and reversals negative). */
  transactions?:      StatementTransaction[] | null;
  /** Net-metering (solar) accounts: energy charges accrue monthly but are
   *  settled once a year at the true-up. `deferred` is the part of this
   *  period's charges not billed now; `ytdBalance` the deferred balance after
   *  this bill. Payable now = amountDue − deferred + previousBalance. */
  netMetering?: {
    deferred: number;
    previousYtd: number | null;
    ytdBalance: number | null;
    trueUpDate: string | null;   // YYYY-MM-DD
    periodStart: string | null;  // YYYY-MM-DD
  } | null;
  // When a late penalty applies, and what the bill becomes then.
  penaltyDate:        string | null;
  amountAfterDueDate: number | null;
  // How the provider ages the balance, when it prints buckets.
  agingBuckets:       { current?: number; days30?: number; days60?: number; days90plus?: number } | null;
  /** 'past_due_notice' when the document is a dunning/disconnection notice
   *  rather than a bill — it demands an existing balance and bills nothing
   *  new, so it must never become a statement row. */
  documentKind?:      'bill' | 'past_due_notice' | 'policy_document' | 'not_a_bill' | 'credit_card_statement' | 'receipt' | 'estimate' | 'service_invoice';
  /** Read from the body of an email ("your bill is ready, $252.00 due Oct 27"),
   *  not from a statement. Its figures are kept; the printout of the email is
   *  not saved as the statement's PDF, because it is not the statement. */
  fromEmailBody?:     boolean;
  /** For a service_invoice: what kind of property expense it is (an ExpenseCategory). */
  expenseCategory?:   string | null;
  /** A credit card (or store card, PayPal Credit, line of credit) statement or payment-due alert. */
  creditCard?: {
    issuer?: string | null; cardName?: string | null; network?: string | null; last4?: string | null; cardholderName?: string | null;
    closingDate?: string | null; periodStart?: string | null; dueDate?: string | null;
    previousBalance?: number | null; paymentsCredits?: number | null; purchases?: number | null; feesCharged?: number | null; interestCharged?: number | null;
    newBalance?: number | null; minimumPayment?: number | null; creditLimit?: number | null; availableCredit?: number | null; purchaseApr?: number | null;
    /** Read from the statement's text (lib/cardStatementText): everything the card page's upload keeps. */
    cashAdvanceApr?: number | null; daysInCycle?: number | null; minPayoffMonths?: number | null; minPayoffTotal?: number | null;
    pastDueAmount?: number | null; feesYtd?: number | null; interestYtd?: number | null; rewardsEarned?: number | null;
    promotions?: { balance: number; payBy: string; description: string | null }[] | null;
    terms?: Record<string, unknown> | null;
    transactions?: { date: string; postDate: string | null; description: string; merchant: string | null; amount: number; kind: string; category: string | null; reference?: string | null }[] | null;
  } | null;
  lateFee:            number | null;
  usageValue:         number | null;
  usageUnit:          string | null;   // kWh, CCF, therms, gallons, etc.
  ratePlan:           string | null;
  isPaid:             boolean;
  utilityType:        'electric' | 'gas' | 'water' | 'sewer' | 'trash' | 'solar' | 'internet' | 'phone' | 'other';
  chargeBreakdown:    Record<string, number> | null;
  alerts:             string[];        // leak warning, high usage, outage credit, etc.
}

export interface StatementTransaction {
  date: string;          // YYYY-MM-DD
  description: string;   // as printed
  amount: number;        // positive = charged, negative = paid or credited
  kind: 'payment' | 'fee' | 'credit' | 'charge';
}

export type MatchConfidence = 'high' | 'medium' | 'low' | 'none';

export interface MatchResult {
  confidence:       MatchConfidence;
  method:           string;
  utilityAccountId: string | null;
  propertyId:       string | null;
  propertyName:     string | null;
  providerName:     string | null;
  /** When more than one account could be the bill's, the ones to choose between. */
  candidates?:      { utilityAccountId: string; label: string }[];
  /** The account already has a statement for this period that the owner
   *  entered by hand, with a different amount (see statementConflict.ts). */
  conflict?:        StatementConflict | null;
}

export interface ParsedBill {
  filename:  string;
  extracted: ExtractedBillData;
  match:     MatchResult;
  error?:    string;
  /**
   * Which extractor actually produced this, which is not always the one that
   * was asked for: AI extraction falls back to reading the text layer when the
   * API cannot open a PDF. The two are not equivalent — the text path cannot
   * produce a charge breakdown at all and reads totals far less reliably — so
   * a silent downgrade leaves a bill that looks extracted and is quietly worse.
   */
  extractedBy: 'ai' | 'text';
  /** Why the fallback happened, when it did. */
  extractionNote?: string;
}

// ── Claude extraction ─────────────────────────────────────────────────────────

const EXTRACTION_PROMPT = `You are extracting structured data from a property-related bill or statement. This could be a utility bill, HOA statement, property management fee, insurance premium notice, debt collection notice, or any other bill associated with a property.

Extract every piece of available information. Return ONLY valid JSON — no markdown fences, no explanation.

Schema (use null for any field not present in the document):

{
  "providerName": "string — company or organization name sending this bill (its letterhead or logo), never the customer or addressee it is sent to (a person's name, or a company such as '1200 Elm Grove Ln LLC' at the service address)",
  "serviceAddress": "string — the property/service address (NOT the mailing/remittance address). On an insurance document it is the insured property ('Property at:', 'Described location', 'Residence premises', 'Insured location'), never the policyholder's mailing address at the top of the letter",
  "customerNumber": "string or null — a Customer Number / Customer ID / Customer # printed SEPARATELY from the account number (some cities bill under both: 'Customer Number 123456 / Account Number 654321'); null when the bill prints only one number",
  "nameOnBill": "string or null — the customer name the bill is addressed to or printed under 'Customer Name' / 'Account Name', exactly as printed; null when none is printed",
  "accountNumber": "string or null — the ACCOUNT or customer number. A 'Bill number', 'Statement #' or 'Invoice #' is the bill's own serial and is NOT the account number; if the bill prints no account number, return null rather than the bill number",
  "statementDate": "YYYY-MM-DD — the date the bill itself carries: 'Bill Date', 'Statement Date', 'Invoice Date', 'Date Mailed'. NOT an 'As of' or 'Printed' date — that is the day the copy was generated, often months after the bill (a Tyler 'Bill Detail' reading 'As of 08/13/2026 / Bill Date 6/25/2026' has statementDate 2026-06-25)",
  "dueDate": "YYYY-MM-DD — the date payment for THIS bill is due. Bills often print several other dates: a next meter-read date, a service-period end, a solar/net-metering true-up date, an autopay draft date. None of those are the due date — use only a date explicitly labelled as when payment is due,
  "billingPeriodStart": "YYYY-MM-DD — start of billing period if shown",
  "billingPeriodEnd": "YYYY-MM-DD — end of billing period if shown. Bills often print the period without a year (e.g. \"SERVICE PERIOD: 11/19 - 12/19\" means Nov 19 to Dec 19 — those are days, never years). Take the year from the bill's own issue date: the period ends on or shortly before it, and a cycle that spans New Year starts the year before it ends.",
  "amountDue": number or null — THIS period's charges only, including any late fee or penalty added this period, but EXCLUDING any balance carried forward from earlier bills. If the bill shows only one grand total and that total includes a prior balance, do NOT put the grand total here — put the prior balance in previousBalance and this period's charges here,
  "previousBalance": number or null — how much from EARLIER bills is still unpaid, after applying any payments the bill shows. A CREDIT carried in is a NEGATIVE previousBalance and must be reported: "Previous Balance -$5.30 / Credit Balance -$5.30 / Current Charges +12.94 / Total Amount Due $7.64" → previousBalance -5.30, amountDue 12.94 (the credit is what makes the total 7.64, so dropping it overstates what is owed). If the bill lists 'Previous Balance' then 'Payments Received' then 'Balance Forward', report the Balance Forward figure, not the Previous Balance. Never include this period's charges. Use null, not 0, when nothing is carried forward,
  "paymentsReceived": number or null — payments or credits applied since last bill (enter as a positive number). A "Last Payment" line that prints its own date ("Last Payment (Effective 9/16/2026) $200.00", "Last payment received 10/02/2026 $1,250.00") is reprinted on every statement until the next payment, so it is NOT paymentsReceived: unless the document lists its payments one by one, put it in ledgerPayments as one row with that date and amount, and leave paymentsReceived null,
  "currentCharges": number or null — what this period BILLED, before any payment or credit is applied. This is the figure to report even when the bill was settled and shows nothing owing: a bill listing Billed $240.03, Payments/Adjustments -$240.03, Due $0.00 has currentCharges 240.03, amountDue 0. Recording only the zero loses what the period actually cost,
  "lateFee": number or null — late fee, penalty, or overdue charge added THIS period. This is a component of amountDue, not the carried-forward balance,
  "usageValue": number or null — consumption quantity if applicable (kWh, CCF, gallons, etc.),
  "usageUnit": "string or null — kWh | CCF | therms | gallons | HCF | pickup | other",
  "ratePlan": "string or null — rate schedule, plan name, or tier",
  "isPaid": boolean — true ONLY if balance is $0.00 or document shows 'Paid in Full' / paid stamp. A bill-detail layout with columns Billed / Payments and adjustments / Due where Due and TOTAL DUE are $0.00 is paid: report currentCharges and amountDue as the Billed figure and isPaid true,
  "utilityType": "electric | gas | water | sewer | trash | solar | internet | phone | other",
  "insurance": object or null — for ANY insurance document, whatever the carrier or kind of cover (auto, homeowners, renters, health, dental, vision, life, umbrella, flood, business) and whatever the document is (billing statement, renewal offer, declarations page, welcome letter, ID card, payment schedule): {"policyNumber": "string", "insuranceType": "PROPERTY | AUTO | RENTERS | LIABILITY | FLOOD | UMBRELLA | HEALTH | DENTAL | VISION | LIFE | BUSINESS | OTHER", "carrier": "underwriter when it differs from the brand, else null", "coverageStart": "YYYY-MM-DD", "coverageEnd": "YYYY-MM-DD", "termPremium": n, "installment": n, "serviceCharge": n, "installmentsRemaining": n, "renewedOn": "YYYY-MM-DD", "autoPay": boolean, "totalCost": n, "payInFull": n, "paymentSchedule": [{"date": "YYYY-MM-DD", "amount": n}], "scheduleDates": "invoice | due", "fees": [{"date": "YYYY-MM-DD", "amount": n, "label": "Late Fee"}], "insuredItems": ["2022 Land Rover Discovery Sport", ...], "premiumLines": [{"label": "Premium", "amount": n}, {"label": "Surplus Lines Tax", "amount": n}], "agencyFee": n, "coverageLimits": [{"label": "Each Occurrence", "amount": n}], "deductible": n}. premiumLines is each part of what the term costs as the document prints it — the base premium, each tax (surplus lines tax), each fee (stamping fee, policy fee, inspection fee, TRIA) and a broker's or agency's fee — each with its own label and amount, so they add up to the total printed; agencyFee is the broker's or agency's own fee on top of the company's premium and fees ('Agency Fee', 'Broker Fee', the service fee of a broker fee agreement); then termPremium is the company's premium including its taxes and fees ('Premium including Taxes and Fees', 'Company Premium and Fees') and totalCost that plus the agency fee ('Total Amount'). coverageLimits is each limit the coverage section prints (Each Occurrence, General Aggregate, Dwelling, Personal Property, Loss of Use, Medical Expense…) with its amount; deductible the deductible in dollars. A broker's proposal or quote for a term that the insured signed (with an agency fee agreement or a signed disclosure), or the carrier's quote for a renewal, describes the policy for that term: a policy_document, never an estimate; its effective date is coverageStart and its term ('Policy Term: 12' months) gives coverageEnd. A table of payments already made ("Payments Made", "Payment History", "Payments Received": the date each was paid and the amount paid) is NOT a schedule: its rows go into ledgerPayments, and paymentSchedule stays null unless the same page also lists the installments themselves. In a schedule table, only the installments (Downpayment, "Installment 3 of 9", scheduled payments) go into paymentSchedule; a fee row printed among them (Late Fee, Reinstatement Fee, NSF Fee, Cancellation Fee) goes into fees with its own date and label, never into paymentSchedule. scheduleDates is 'invoice' when the schedule's date column is the date each installment is billed ("Invoice Date", "Bill Date"; AmTrust's Policy Installments tab), 'due' when it is the due or draft date. payInFull is the amount printed to pay the whole term at once ("To pay premium in full: $4,479.72", "Pay in full amount", "Full pay"); when it is printed, termPremium is that same whole-term figure, NOT the "Premium" line of a Billing Summary that only totals the first installment. insuranceType from what is covered (vehicles/VINs → AUTO; a dwelling → PROPERTY; medical/dental/vision plan → HEALTH/DENTAL/VISION). coverageStart/End are the "Policy Period" / "Coverage period" dates. termPremium is the premium for the whole term excluding billing fees ("Your 6-month policy premium excluding billing fees is $2,752.28"; on a billing statement the "Renewal" line or Full Balance). installment is one regular payment; serviceCharge the per-payment installment/billing fee ("We included an installment fee of $4.00 in each payment"); totalCost the term total including fees ("$2,776.28 Total Cost"). paymentSchedule is EVERY dated payment line the document prints ("Automatic Payments Schedule", "Payment schedule", "Your Installment Schedule", "Billing Schedule"), in order, including ones already past, each date with the amount on its own row. autoPay true when payments are drafted automatically. On a billing statement's policy table ("Policy / Coverage period / Balance / Installment") the policy number is the alphanumeric code on that row. A different policy number with a later coverage start than earlier documents is a renewal onto a new policy,
  "premiumFinance": object or null — ONLY for a premium finance agreement or its notices (a lender such as Capital Premium Financing, IPFS or First Insurance Funding pays the carrier and is repaid monthly with interest; the document has a "Loan Summary" with Amount Financed, Finance Charge, Annual % Rate): {"lender": "Capital Premium Financing", "loanNumber": "string", "totalPremiums": n, "amountFinanced": n, "downPayment": n, "financeCharge": n, "payment": n, "apr": n, "numberOfPayments": n, "effectiveDate": "YYYY-MM-DD", "firstDueDate": "YYYY-MM-DD", "loanBalance": n}. Put the loan number in accountNumber and the lender in providerName. The lender is the premium finance company on the letterhead (e.g. Capital Premium Financing), not a bank the agreement names as its funding source (e.g. \"Ameris Bank (Lender)\"). Leave serviceAddress null — the address on these is the borrower's mailing address, not the insured property. The signed agreement itself ("Premium Finance Agreement and Disclosure Statement") usually has no loan number yet — only a "Quote" number (e.g. 7925660.1); a quote number is NOT the loan number: leave loanNumber and accountNumber null, and put the insurer from the Schedule of Policies in insurance.carrier. A "Notice of Acceptance" or the agreement itself bills nothing: documentKind 'policy_document', the notice date in statementDate, amountDue and dueDate null. A screenshot of the lender's portal ("Payment Schedule & History" / "Payment History" table with Date, Pmt #, Description, Total, Principal, Interest, Late Charge columns) is the same thing read off a ledger: documentKind 'policy_document'; loanNumber from "Account #"; lender from the page header (Capital Premium Financing); EVERY "Scheduled Payment Due" row into insurance.paymentSchedule as {"date", "amount", "principal", "interest"}; every payment received ("Insured: Installment eCheck", "Installment Credit Card") into ledgerPayments as {"date", "amount", "description"}; every fee row (Late Fee, Convenience Fee, Cancel Fee, NSF Fee) into premiumFinance.fees as {"date", "amount", "label"}, a waived or reversed fee ("($50.00)") as a negative amount; leave amountFinanced, apr and numberOfPayments null when the page does not print them (they are derived from the columns); statementDate is the page's own date if shown, else null,
  "providerWebsite": string or null — the provider's website or online-account address exactly as printed ("nationwide.com/bill-pay", "www.dignitymemorial.com"); null when none is printed,
  "ledgerPayments": array or null — ONLY for a dated "Last Payment" line (see paymentsReceived) or a document that lists payments received one by one on their own dates (an HOA ledger, a premium finance portal's payment history, an insurer portal's "Payments Made" tab): [{"date": "YYYY-MM-DD", "amount": n, "description": "as printed"}]. A single "payments received" figure on an ordinary bill goes in paymentsReceived instead,
  "transactions": array or null — when the statement prints a table of account activity since the last statement ("Previous Transaction Detail", "Transaction Activity", "Recent Transactions", "Account Activity", a TRANSACTION DATE / DESCRIPTION / AMOUNT table): EVERY row, in order, as {"date": "YYYY-MM-DD", "description": "as printed", "amount": n}. amount is the movement on the account: a charge or fee positive, a payment, reversal, waiver or credit NEGATIVE, whatever sign the statement prints ("08/30/2026 PAYMENT $722.49" → -722.49; "3/11/2024 PRINCIPAL PAYMENT -$613.76" → -613.76; "05/09/2025 REVERSE LATE CHARGE $36.12" → -36.12; "05/09/2025 LATE CHARGE $36.12" → 36.12). A running-balance column is not the amount. These rows are history, not this period's charges: never add them to amountDue or chargeBreakdown,
  "loanStatement": object or null — for a statement of ONE loan (an auto loan, personal loan, credit-union loan, mortgage, HELOC; not a credit card, not a utility bill): {"description": "what the loan is for as printed, e.g. '2019 Sample Sedan'", "beginningBalance": n, "endingBalance": n (the principal balance after the period: 'Ending Balance', 'Principal Balance', 'Unpaid Principal'), "regularPayment": n (the regular monthly payment: 'Payment Amount', 'Regular Payment'), "pastDue": n ('Past Due Amount', 0 when none), "totalDue": n ('Total Amount Due', what is asked now), "dueDate": "YYYY-MM-DD", "apr": n (percent, 'Annual Percentage Rate' / 'Interest Rate'), "ytdInterest": n, "payments": [{"date": "YYYY-MM-DD", "amount": n, "principal": n, "interest": n, "escrow": n (a mortgage's escrow / taxes & insurance part, else null), "fees": n, "balance": n (the principal balance after it, when printed)}] (each payment in its transaction table or 'Past Payments Breakdown' / 'Transaction Activity')}. On such a statement amountDue is the regular payment, previousBalance the past due amount and statedTotalDue the total amount due — never the balance of the loan,
  "loanGroups": array or null — ONLY for a loan servicer statement that lists MORE THAN ONE loan under the account (a federal student-loan "Account Snapshot" with columns Group AA / Group BB, or "Loan 1-01 / Loan 1-02"): one entry per loan column, [{"label": "Group AA", "loanKind": "DIRECT SUB", "originalPrincipal": n, "outstandingPrincipal": n, "interestRate": n, "monthlyPayment": n, "accruedInterest": n, "disbursedOn": "YYYY-MM-DD", "payoffDate": "YYYY-MM-DD"}]. Read each column: loanKind from the "Loan Type" row, originalPrincipal from "Original Principal Amount", outstandingPrincipal from "Outstanding Principal Balance", interestRate as a percent from "Interest Rate", monthlyPayment from "Regular Monthly Payment Amount" (the Monthly Payment section, not the Account Snapshot's zeros), accruedInterest from "Accrued Interest" / "Estimated Interest Outstanding", disbursedOn from "First Disbursement Date", payoffDate from "Estimated Payoff Date". A statement for a single loan reports null,
  "statedTotalDue": number or null — the ONE figure the bill asks to be paid now: its "Total Amount Due" / "Amount Due" box. Negative when the account is in credit ("No payment is due. Your account has a credit balance of $0.82" → -0.82). This is the grand total AFTER previous balance, payments, credits and any payment-arrangement deferral; report it exactly as printed,
  "totalAccountBalance": number or null — "Total Account Balance" when printed: everything owed including a balance a payment arrangement has deferred,
  "paymentPlan": object or null — when the bill prints a payment-arrangement box (SDG&E "Pay Agreement Plan": Original Pay Agreement, Down Payment, Installments Billed to Date, Remaining PA Balance, Agreement began, Agreement number, Total Installments, Remaining Installments, Installment amount), report {"original": n, "remaining": n, "installment": n, "installmentsTotal": n, "installmentsRemaining": n, "began": "YYYY-MM-DD", "agreementNumber": "string"}. On such a bill the account summary reads "Previous Balance / Payment Received / Remaining Pay Agreement Balance (subtracted) / Current Charges / Total Amount Due": the Remaining Pay Agreement Balance is NOT past due — it is deferred — so do NOT put it in previousBalance. Report currentCharges as the "Current Charges" line, paymentPlanAmount as the installment amount, statedTotalDue as the Total Amount Due, and leave previousBalance to be derived,
  "paymentPlanAmount": number or null — an installment on an arrears or payment-plan arrangement charged within this bill, when the bill itemises one (a line reading "Payment Plan", "Installment", "Arrears Payment", "Agreement Amount" or similar). SDG&E's newer layout prints it as "Payment agreement amount of $88.04 due Oct 19" and in the stub as "AGREEMENT AMOUNT 88.04 / CURRENT CHARGES 360.90 / TOTAL AMOUNT DUE 817.17": paymentPlanAmount is 88.04, currentCharges 360.90, statedTotalDue 817.17 (it includes any past-due balance too), and "Remaining account balance covered by the payment agreement $1,760.99" is paymentPlan.remaining. This is repayment of an older debt carried inside a current bill, not this period's service, so report it separately as well as leaving it in the total,
  "penaltyDate": "YYYY-MM-DD" or null — the date a penalty or late fee applies if the bill is unpaid, when the bill states one ("Penalty Date", "Late after", "Penalty applies after"). This is often a day or two later than the due date; report what the bill says, not the due date,
  "amountAfterDueDate": number or null — what the bill says is payable if paid after the due date ("Amount due after 09/15/2026", "After Due Date Pay"). The difference between this and the amount due is the late fee this provider will charge,
  "agingBuckets": object or null — when the bill prints an aging table (commonly "Past Due | 30 Days | 60 Days | 90+ Days"), report it as {"current": n, "days30": n, "days60": n, "days90plus": n}, omitting any bucket the bill does not show. Report each bucket's own figure, not a running total,
  "creditCard": object or null — ONLY for a credit card, store card (Home Depot, Lowe's), PayPal Credit or similar revolving-credit statement, or its "minimum payment due" alert: {"issuer": "Citi", "cardName": "The Home Depot Consumer Credit Card", "network": "Visa | Mastercard | American Express | Discover or null", "last4": "8361", "cardholderName": string, "closingDate": "YYYY-MM-DD (statement closing date)", "periodStart": "YYYY-MM-DD", "dueDate": "YYYY-MM-DD", "previousBalance": n, "paymentsCredits": n (positive), "purchases": n, "feesCharged": n, "interestCharged": n, "newBalance": n, "minimumPayment": n, "creditLimit": n, "availableCredit": n, "purchaseApr": n (percent)}. Use documentKind 'credit_card_statement' for these, put the new balance in statedTotalDue and the minimum payment in amountDue,
  "expenseCategory": "string or null — ONLY for documentKind 'service_invoice': REPAIRS_MAINTENANCE | HANDYMAN | LANDSCAPING | LEGAL | PROPERTY_MANAGEMENT | CAPITAL_IMPROVEMENT | SUPPLIES | PERMITS | CITATIONS_FINES | ADVERTISING | OTHER",
  "documentKind": "bill | past_due_notice | policy_document | not_a_bill | credit_card_statement | receipt | estimate | service_invoice — 'receipt' for a charge already paid: a payment receipt, a subscription or membership charge (Anthropic, Apple, a gym, software), an order confirmation; 'estimate' for a quote, proposal or estimate that asks for no payment yet; 'service_invoice' for a one-time invoice from a contractor, vendor or professional for work or goods (plumbing, repairs, landscaping, legal fees) — not a recurring utility, insurance or loan bill; put the vendor in providerName, the invoice number in accountNumber, the total in statedTotalDue, the job site in serviceAddress, and fill expenseCategory. 'credit_card_statement' for a credit card / store card / PayPal Credit statement or payment alert (fill creditCard). 'not_a_bill' when the document asks for no payment and is none of the kinds below: correspondence, a legal filing or court notice, a loan approval or title document, a money-transfer or payment receipt, a marketing email — and a landlord's notice to a tenant (a 3-Day Notice to Pay Rent or Quit, a notice to quit, a rent increase or lease violation notice), which is the owner's own paperwork to their tenant, never a past-due notice to them. For it, leave every amount null. Otherwise: 'policy_document' when the document describes an insurance policy and how it will be billed but does not itself bill a period: a renewal offer ('Your Auto Renewal Is All Set Up'), a welcome letter, a declarations page, an ID card, a payment-schedule notice. For it: fill 'insurance' (above) in full, put the document's own date in statementDate, and leave amountDue, currentCharges, previousBalance and dueDate null — its installments are in insurance.paymentSchedule. A service interruption, disconnection, shut-off, suspension or collections notice that bills nothing new is 'past_due_notice' even when it states no amount (the amount is often only in a picture in the email): fill providerName, accountNumber (a 'Customer ID' counts), serviceAddress, any cut-off date in penaltyDate, and put its wording in alerts; leave the amounts null. 'past_due_notice' ONLY when the document bills nothing new: it demands an already-overdue balance, shows no service period and no new charges. A late payment penalty the notice itself adds is not new service: a 'LATE NOTICE' with an ending balance, a late payment penalty and a cut-off date is a 'past_due_notice' (the penalty in lateFee, the total in previousBalance, the cut-off in penaltyDate). A regular invoice that carries a PAST DUE or suspension banner but also bills a new period's service is a 'bill', never a notice ('PAST DUE STATEMENT', 'FINAL NOTICE', 'service will be locked/disconnected'). For a notice: the demanded amount goes in previousBalance, currentCharges is null, any stated lock-up/disconnection or penalty date goes in penaltyDate, and its aging table in agingBuckets. Everything else is 'bill'",
  "chargeBreakdown": { "line item name": dollar_amount, ... } or null — every individual charge the bill itemises, using the bill's own wording as the key ({"Water": 118.53, "Sewer": 121.50} for a bill splitting the two). Include credits and discounts as negative values. This is how a total is explained later, so itemise whenever the bill does,
  "alerts": ["string", ...] — notable flags: past due, late fees, NSF, payment plan, high usage, leak, outage credit, SCRA, debt collection notice, legal action warning, etc.
}

Important extraction tips:
- For amountDue: look for the largest prominently displayed dollar amount labeled as due or payable. On debt collection statements it may be labeled 'Current Balance' or 'Total Balance'.
- If this is a debt collection or management statement (not a direct utility bill), still fill in all fields you can find.
- serviceAddress: if multiple addresses appear, pick the one labeled 'Service Address', 'Property Address', or that matches a street address format for a building (not a PO Box).
- accountNumber: include dashes and spaces as they appear; do not normalize.
- statementDate: if not explicit, infer from postmark, billing period end, or document date.
- Some statements (HOA management companies such as Seabreeze / CINC) are a running LEDGER: a DATE / DESCRIPTION / CHARGES / CREDITS / BALANCE table opening with BALANCE FORWARD and listing several months of assessments, fees and payments, with a header box giving Billing Date and Amount Due. Read it as follows: amountDue (this period's charges) = the CHARGES dated in the billing-date month (the last dated group, e.g. the 09/01 assessment lines for a Sep 1 billing date); previousBalance = the header's Amount Due MINUS those current charges (the running BALANCE just before them); paymentsReceived = the sum of the CREDITS column; chargeBreakdown = only the current period's lines, never the earlier months' and never the payments; billingPeriodStart/End = the billing-date month. Do NOT add every charge line on the page together — that counts two or three months as one bill.
- Bills printed in two columns often place the prior balance and this period's charges side by side. Read the labels, not the position: a figure next to 'Past Due' is previousBalance even when it sits where current charges usually appear.
- Copy every figure's sign exactly as the bill prints it. A leading minus, a parenthesised amount, or a trailing "CR" all mean negative ("$361.44CR" is -361.44). Never flip a bill's signs to make its lines read like ordinary charges, and never report an absolute value.
- A credit memo is a bill whose CURRENT charges are negative — service cancelled mid-cycle, an over-payment, a refund. Its currentCharges and amountDue are negative, its balance is the negative credit balance, and "Do Not Pay" or "Credit Balance" does NOT mean isPaid. Its chargeBreakdown lines keep their printed signs and must sum to the printed (negative) total.
- Credits are negative, and the sign matters. A bill reading "Total Account Balance -$91.67" or "Your account has a credit balance of $91.67" is money the provider owes you, not money you owe: report amountDue as the negative figure, never its absolute value. Likewise a California Climate Credit or any line that reduces the bill belongs in chargeBreakdown as a negative number. A credit reported as positive turns a refund into a payment demand.
- Carried balance is worded differently by every provider, and missing it makes a two-month bill look like a one-month bill. All of these mean the same thing: "Previous Balance", "Balance Forward", "Amount of Last Bill", "Past Due on <date>", "Previous Amount Due", "Amount Past Due". Report it net of any payment the bill shows against it. On an installment or pre-need plan statement ("Payment Plan Amount Due $913.95 / Amount Past Due $5,483.70 / Total Payment Due $6,397.65"), amountDue is the installment (913.95), previousBalance the past-due figure (5,483.70), and the plan's total sale / current balance goes in totalAccountBalance, never in amountDue. Two worked examples:
  · "Amount of Last Bill 13.40 / Payment Received .00 / Current Charges 18.73 / Total Amount Due 32.13" → previousBalance 13.40, amountDue 18.73. Nothing was paid, so the whole prior bill is still carried.
  · "Past Due on 08/20/26 716.10 / Payments/Adjustments -449.58 / Current Invoice Charges 326.38 / Total Amount Due 592.90" → previousBalance 266.52 (716.10 less the 449.58 paid), amountDue 326.38, and 266.52 + 326.38 = 592.90 as the bill's own total confirms.
  · A POSITIVE Payments/Adjustments figure that the table explains as a memo charge ("Past Due on 10/20/26 600.00 / Payments/Adjustments 35.00 / Current Invoice Charges 400.00 / Total 1,035.00", the table listing "Unreferenced Memo $35.00 Re: Service Interrupt") is a charge of THIS bill, not past due: previousBalance 600.00, amountDue and currentCharges 435.00, and chargeBreakdown gets a line "Service Interrupt charge": 35.
- Sanity-check yourself before answering: previousBalance + amountDue should equal the grand total the bill asks for, because previousBalance is already net of payments. If it does not, you have most likely put a carried-forward balance into amountDue. Re-read and split them.
- Some bills show several totals (this period, total with past due, budget-billing amount, minimum payment). amountDue is always this period's charges alone.`;

// ── Regex-based extraction (free, no API calls) ───────────────────────────────

// eslint-disable-next-line @typescript-eslint/no-require-imports
import pdfParse from '../lib/pdfParse';

function parseDollar(s: string): number | null {
  const m = s.match(/\$?\s*([\d,]+\.?\d*)/);
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  return isNaN(n) ? null : n;
}

const MONTH_MAP: Record<string, string> = {
  jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',
  jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12',
};

function parseDate(s: string): string | null {
  // MM/DD/YYYY or M/D/YY
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?!\d)/);
  if (m) {
    const yr = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${yr}-${m[1].padStart(2,'0')}-${m[2].padStart(2,'0')}`;
  }
  // Month DD, YYYY  or  DD Month YYYY
  m = s.match(/(\w{3,9})\s+(\d{1,2}),?\s+(\d{4})/i) || s.match(/(\d{1,2})\s+(\w{3,9})\s+(\d{4})/i);
  if (m) {
    const [, a, b, c] = m;
    const moName = isNaN(Number(a)) ? a : b;
    const day    = isNaN(Number(a)) ? b : a;
    const yr     = c;
    const mo     = MONTH_MAP[moName.slice(0,3).toLowerCase()];
    if (mo) return `${yr}-${mo}-${day.padStart(2,'0')}`;
  }
  // YYYY-MM-DD
  m = s.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  // YYYYMMDD (compact, e.g. in filenames)
  m = s.match(/\b(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\b/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return null;
}

// Search the full text for a label and return the dollar amount near it
function findDollarNear(text: string, labels: RegExp[]): number | null {
  // The sign travels with the figure. Bills write a credit three ways — a
  // leading minus, a trailing CR, or both — and dropping it turns money the
  // provider owes into money demanded: a -$361.44 credit memo read unsigned
  // becomes a $361.44 bill.
  // "[\\d,]*" rather than "+": SDG&E prints a sub-dollar credit as "-$.82".
  // "(-?)\\s*\\$?": SoCalGas prints "- $47.34" with a space after the minus.
  const suffix = '[\\s\\S]{0,80}?(-?)\\s*\\$?\\s*(-?)([\\d,]*\\.\\d{2})\\s*(CR)?';
  for (const label of labels) {
    const m = text.match(new RegExp(label.source + suffix, label.flags));
    if (m) {
      const n = parseFloat(m[3].replace(/,/g, ''));
      if (!isNaN(n)) return (m[1] || m[2] || m[4]) ? -n : n;
    }
  }
  return null;
}

function findDateNear(text: string, labels: RegExp[]): string | null {
  // The spelled-out form must start with a month name: "Due\n012345678901"
  // once matched as a word, two digits and four more, and swallowed the
  // real "Sep 1, 2026" behind it.
  const suffix = '[\\s\\S]{0,60}?(\\d{1,2}[\\/\\-]\\d{1,2}[\\/\\-](?:\\d{4}|\\d{2})(?!\\d)|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?\\s*\\d{1,2},?\\s*\\d{4})';
  for (const label of labels) {
    const m = text.match(new RegExp(label.source + suffix, label.flags));
    if (m) {
      // "April20,2026" — pdf-parse drops the spaces on some statements.
      const d = parseDate(m[1].replace(/([A-Za-z])(\d)/, '$1 $2').replace(/,(\d)/, ', $1'));
      if (d) return d;
    }
  }
  return null;
}

function findTextNear(text: string, labels: RegExp[]): string | null {
  const suffix = '[:\\s]+([^\\n\\r]{2,60})';
  for (const label of labels) {
    const m = text.match(new RegExp(label.source + suffix, label.flags));
    if (m) return m[1].trim();
  }
  return null;
}

// ── Label-free fallback scanners ──────────────────────────────────────────────

interface AmountHit { amount: number; position: number; context: string }

/** Find every $X.XX pattern in the text with surrounding context. */
function scanAllAmounts(text: string): AmountHit[] {
  const re = /(-?)\$\s*(-?)([\d,]+\.\d{2})\s*(CR)?/g;
  const hits: AmountHit[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let amount = parseFloat(m[3].replace(/,/g, ''));
    if (isNaN(amount)) continue;
    if (m[1] || m[2] || m[4]) amount = -amount;
    const start = Math.max(0, m.index - 60);
    hits.push({ amount, position: m.index, context: text.slice(start, m.index + m[0].length + 20) });
  }
  return hits;
}

/** Pick the best amount-due candidate from a label-free scan. */
function guessAmountDue(hits: AmountHit[]): number | null {
  if (hits.length === 0) return null;
  // Never treat $0.00 as the amount due — it means the balance was cleared/paid
  const nonZero = hits.filter(h => h.amount > 0);
  if (nonZero.length === 0) return null;
  // Exclude amounts clearly tied to principal/remaining balance
  const notPrincipal = nonZero.filter(h =>
    !/unpaid\s+principal|principal\s+balance|remaining\s+balance|loan\s+balance/i.test(h.context)
  );
  // Prefer hits whose context contains payment-due keywords (not just "balance")
  const paymentPrio = notPrincipal.filter(h =>
    /amount\s+due|payment\s+due|monthly\s+payment|pay\s+this|please\s+pay|due\s+(?:date|by|on)/i.test(h.context)
  );
  // Secondary priority: general due/pay/total (but not principal)
  const generalPrio = notPrincipal.filter(h =>
    /due|pay|total|owed|amount/i.test(h.context)
  );
  const pool = paymentPrio.length > 0 ? paymentPrio
    : generalPrio.length > 0 ? generalPrio
    : notPrincipal.length > 0 ? notPrincipal
    : nonZero;
  // Prefer the smallest non-zero amount — monthly payments are smaller than principal balances
  return pool.reduce((min, h) => h.amount < min ? h.amount : min, pool[0].amount);
}

interface DateHit { date: string; position: number; context: string }

/** Find every recognisable date pattern in the text. */
function scanAllDates(text: string): DateHit[] {
  const patterns = [
    /\b(\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2}))(?!\d)\b/g,
    /\b(\d{4}-\d{2}-\d{2})\b/g,
    /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})\b/gi,
    /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{4})\b/gi,
  ];
  const hits: DateHit[] = [];
  const seen = new Set<string>();
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const date = parseDate(m[1]);
      if (!date) continue;
      const key = `${date}:${m.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const start = Math.max(0, m.index - 60);
      hits.push({ date, position: m.index, context: text.slice(start, m.index + m[0].length + 20) });
    }
  }
  return hits.sort((a, b) => a.position - b.position);
}

/** Detect if pdf-parse output is likely garbled (words run together, low whitespace ratio). */
function isGarbledText(text: string): boolean {
  if (!text || text.length < 50) return false;
  const spaceRatio = (text.match(/\s/g) || []).length / text.length;
  const longWords  = (text.match(/\b\w{25,}\b/g) || []).length;
  return spaceRatio < 0.08 || longWords >= 3;
}

/** Extract hints from the filename itself (date and partial account number). */
function hintsFromFilename(filename: string): { date: string | null; accountHint: string | null } {
  const base = filename.replace(/\.pdf$/i, '');
  // YYYYMMDD pattern anywhere in filename
  const dateMatch = base.match(/\b(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\b/);
  const date = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : null;
  // Last 4 digits of account number often appear as -NNNN- or -NNNN at end
  const acctMatch = base.match(/[-_](\d{4,})[-_.]?$/);
  const accountHint = acctMatch ? acctMatch[1] : null;
  return { date, accountHint };
}

/** Scan for likely account numbers: contiguous 8–20 digit strings, or space/dash-grouped digits. */
function scanAccountNumbers(text: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  // Contiguous digits
  const re1 = /\b(\d{8,20})\b/g;
  let m: RegExpExecArray | null;
  while ((m = re1.exec(text)) !== null) {
    if (!seen.has(m[1])) { seen.add(m[1]); candidates.push(m[1]); }
  }
  // Grouped digits separated by spaces or dashes (e.g. "1220 7321 0619 02" or "1234-5678-9012")
  const re2 = /\b(\d{3,6}[\s\-]\d{3,6}(?:[\s\-]\d{3,6})+)\b/g;
  while ((m = re2.exec(text)) !== null) {
    const normalized = m[1].replace(/[\s\-]/g, '');
    if (normalized.length >= 8 && !seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  }
  return candidates;
}

function detectUtilityType(text: string, provider: string | null): ExtractedBillData['utilityType'] {
  const t = (text + ' ' + (provider || '')).toLowerCase();
  // Financial/loan statements — check first so keywords like "gas" in legal boilerplate don't misfire
  if (/auto\s+loan|vehicle\s+loan|car\s+(?:loan|payment)|mortgage|home\s+loan|personal\s+loan|installment\s+loan|auto\s+finance|payoff\s+(?:amount|progress)|principal\s+(?:payment|balance)|remaining\s+term|terms?\s+paid|retail\s+installment/.test(t)) return 'other';
  // Named financial institutions — any statement from these is non-utility
  if (/land\s+rover\s+financial|bmw\s+financial|ford\s+motor\s+credit|toyota\s+financial|honda\s+financial|chase\s+(?:auto|bank|financial)|chase\s+bank|\bchase\b.*(?:loan|auto|vehicle)|\bally\s+(?:financial|bank)|capital\s+one\s+(?:auto|bank)|wells\s+fargo|bank\s+of\s+america|citibank|\brushmore\b|\bcarrington\b|select\s+portfolio|\bsps\b|\busaa\b/.test(t)) return 'other';
  if (/insurance\s+premium|homeowner['s]*\s+insurance|renters\s+insurance|policy\s+(?:number|no\.)|safeco|bamboo|lemonade/.test(t)) return 'other';
  if (/\bhoa\b|homeowner.*association|association\s+fee|keystone/.test(t)) return 'other';
  // Utility types
  if (/electric|kwh|kilo.?watt|sdge|fpl|pg&e|pge|edison|sce|aps|xcel/.test(t)) return 'electric';
  if (/natural gas|therms?|socal gas|atmos|southwest gas|piedmont gas/.test(t)) return 'gas';
  if (/water|ccf|hcf|gallons?|irrigation|aqua|cal water/.test(t)) return 'water';
  if (/sewer|wastewater/.test(t)) return 'sewer';
  if (/trash|garbage|waste management|republic services|recology/.test(t)) return 'trash';
  if (/solar|sunrun|vivint solar|sunnova/.test(t)) return 'solar';
  if (/internet|broadband|fiber|cox|comcast|spectrum|att|at&t|charter/.test(t)) return 'internet';
  if (/mobile|wireless|t.?mobile|verizon|sprint|phone/.test(t)) return 'phone';
  return 'other';
}

export async function extractWithRegex(pdfBuffer: Buffer, filename: string, layerText?: string): Promise<ExtractedBillData> {
  console.log(`[PDFImport/regex] ${filename}: ${Math.round(pdfBuffer.length / 1024)}KB`);
  // A form-built statement is read in page order (see pdfForms.ts): its
  // default text puts every label before every value.
  const text = layerText ?? (await pdfParse(pdfBuffer)).text;
  // Page-order text keeps its words apart; a form's fill-in lines
  // ("______") are not words run together.
  const garbled  = isGarbledText(layerText ? text.replace(/_{5,}/g, ' ') : text);
  const fnHints  = hintsFromFilename(filename);
  if (garbled) console.log(`[PDFImport/regex] ${filename}: garbled text detected, using fallback scanners`);

  // ── Provider name ─────────────────────────────────────────────────────────
  const lines = text.split('\n').map((l: string) => l.trim()).filter(Boolean);
  let providerName: string | null = null;
  // "Make check payable to Westlake Portfolio Management" names the sender
  // outright; statements that open with a letter-spaced banner and the
  // customer's own name have nothing better at the top.
  for (const m of text.matchAll(/payable\s+to\b[: \t]*([^\n]*)\n?([^\n]*)/gi)) {
    const name = [m[1], m[2]]
      .map(l => (l.split(/\s{2,}/)[0] ?? '').match(/^([A-Z][A-Za-z&' ]{3,60}?)(?:[.,]|\s*$)/)?.[1]?.trim())
      .find(n => n && n.split(/\s+/).length >= 2 && !/^(check|money|the|your)\b/i.test(n));
    if (name) { providerName = name; break; }
  }
  if (!garbled && !providerName) {
    for (const line of lines.slice(0, 20)) {
      if (line.length < 3 || line.length > 100) continue;
      if (/^\d/.test(line)) continue;
      // A heading paired with its value, a PO box, a phone number or a
      // city/state/ZIP line is not the sender's name.
      if (/:\s*[$\d]/.test(line) || /^p\.?\s*o\.?\s*box\b/i.test(line) || /^\(\d{3}\)/.test(line) || /,\s*[A-Z]{2}\s+\d{5}/.test(line)) continue;
      if (/^(account|invoice|statement|bill|date|customer|service|payment|policy|page\s+\d)/i.test(line)) continue;
      // A bare column heading is not a name.
      if (/^(policy|number|coverage|description|totals?|status|amount|due|minimum|effective\s+date|due\s+date|date\s+of\s+notice|account\s+number)$/i.test(line)) continue;
      providerName = line;
      break;
    }
  }
  // An insurance package leads with the agent's name and address; the
  // carrier named in the text is the provider.
  if (providerName && /insurance\s+agency|\bagency\b|\bbrokers?\b/i.test(providerName)) providerName = null;
  if (!providerName) {
    const knownProviders = [
      // Auto/financial
      'Westlake Portfolio Management','Westlake Financial','Mechanics Bank',
      'Land Rover Financial','Chase Auto','Chase Bank','Wells Fargo','Bank of America',
      'Citi','Capital One','Ally Financial','Toyota Financial','Honda Financial',
      'BMW Financial','Ford Motor Credit',
      // Electric
      'SDGE','SDG&E','San Diego Gas & Electric','FPL','Florida Power & Light',
      'Southern California Edison','SCE','IID','Imperial Irrigation District',
      'Pacific Gas','PG&E','Arizona Public Service','APS','Xcel Energy',
      // Gas
      'SoCal Gas','Southern California Gas','Atmos Energy','Southwest Gas','Piedmont Gas',
      // Water
      'Vista Irrigation','Cal Water','California Water','Brevard County Water',
      // Trash / waste
      'Waste Management','Republic Services','Recology',
      // Internet / cable
      'Cox','Comcast','Xfinity','Spectrum','Charter','AT&T Internet','CenturyLink','Frontier',
      // Phone
      'AT&T','T-Mobile','Verizon','Sprint',
      // Solar / finance
      'Service Finance','Sunrun','SunPower','Vivint Solar','Sunnova',
      // Insurance
      'Safeco','Bamboo','Lemonade','State Farm','Allstate','Farmers',
      'AmTrust','Wesco Insurance',
      // Premium finance
      'Capital Premium Financing','IPFS','First Insurance Funding',
      // HOA
      'Keystone','First Service','HOA Management',
      // City utilities
      'City of Oceanside','City of Imperial','City of El Centro','City of Brawley',
      // Mortgage servicers
      'Carrington','Rushmore','Citadel','SPS','Select Portfolio Servicing',
    ];
    for (const p of knownProviders) {
      // Whole words: "Citi" is not in "Citizens", nor "Cox" in "Coxswain".
      const re = new RegExp(`(?<![A-Za-z])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z])`, 'i');
      if (re.test(text)) { providerName = p; break; }
    }
  }

  // ── Service address ───────────────────────────────────────────────────────
  let serviceAddress: string | null = garbled ? null : findTextNear(text, [
    /service\s+address/i, /property\s+address/i, /service\s+location/i,
    /premises\s+(?:address)?/i, /installation\s+address/i, /site\s+address/i,
    /delivered\s+to/i, /service\s+for/i,
  ]);
  if (!serviceAddress) {
    // One line, whole words: "00\nRemaining Term" is not a street ending in
    // "Ter". Capitals as well as title case — statements print names and
    // addresses in capitals ("1200 ELM GROVE LN").
    const suffixes = ['St', 'Street', 'Ave', 'Avenue', 'Blvd', 'Dr', 'Drive', 'Rd', 'Road', 'Way', 'Ln', 'Lane', 'Ct', 'Court', 'Pl', 'Place', 'Cir', 'Circle', 'Ter', 'Terrace', 'Trail', 'Pkwy', 'Hwy'];
    const suffix = [...suffixes, ...suffixes.map(x => x.toUpperCase())].join('|');
    const addrMatch = text.match(new RegExp(`\\b(\\d{2,6}[ \\t]+(?:[A-Z][a-z]+|[A-Z]{2,})(?:[ \\t]+(?:[A-Z][a-z]+|[A-Z]{2,})){0,2}[ \\t]+(?:${suffix})\\b[^\\n]{0,50})`));
    if (addrMatch) serviceAddress = (layerText ? addrMatch[1].split(/\s{2,}/)[0] : addrMatch[1]).trim();
  }

  // ── Account number ────────────────────────────────────────────────────────
  let accountNumber: string | null = garbled ? null : findTextNear(text, [
    /account\s+(?:number|no\.?|#)/i,
    /customer\s+(?:number|no\.?|id)/i,
    /reference\s+(?:number|no\.?)/i,
    /invoice\s+(?:number|no\.?|#)/i,
    /contract\s+(?:number|no\.?|#)/i,
    /policy\s+(?:number|no\.?|#)/i,    // insurance
    /policy\s+no/i,
    /subscriber\s+(?:id|number)/i,     // phone
    /service\s+(?:id|number)/i,
    /meter\s+(?:number|no\.?)/i,       // utility meters
    /loan\s+(?:number|no\.?|#)/i,      // loans
    /unit\s+(?:number|no\.?|#)/i,      // HOA
  ]);
  // A bill's own serial ("Bill number 1234567", "Statement #") is not the
  // account. A Tyler "Bill Detail" prints no account number at all, and the
  // bare-digits fallback below used to take the bill number for one — then
  // every re-import was refused as "a bill for account ending 1234".
  const billSerials = new Set<string>();
  for (const m of text.matchAll(/(?:bill|statement|document|receipt)\s+(?:number|no\.?|#)\s*:?\s*(\d{5,20})/gi)) billSerials.add(m[1]);
  if (accountNumber && billSerials.has(accountNumber.replace(/\D/g, ''))) accountNumber = null;
  // Fallback: grouped or contiguous digit strings
  if (!accountNumber) {
    const candidates = scanAccountNumbers(text).filter(c => !billSerials.has(c.replace(/\D/g, '')));
    if (candidates.length > 0) {
      accountNumber = candidates.sort((a, b) => b.length - a.length)[0];
    }
  }
  if (!accountNumber && fnHints.accountHint) {
    accountNumber = fnHints.accountHint;
  }

  // ── Statement date ────────────────────────────────────────────────────────
  // A date the bill labels as its own ("Bill Date", "Statement Date") beats
  // everything else. A date in the filename is next: reliable on garbled
  // PDFs, but on a portal export it is often the day the file was
  // downloaded. "As of" is a print date — a Tyler "Bill Detail" printed on
  // Aug 13 for a bill dated Jun 25 says "As of 08/13/2026" — so it comes
  // last, and only when nothing better is printed.
  let statementDate: string | null = null;
  if (!garbled) {
    // "Date mailed" before "Bill date": an SDG&E statement prints its own
    // DATE MAILED on every page and a CCA supplier's "Bill Date" (the read
    // date) deep inside; the statement is dated by the former.
    statementDate = findDateNear(text, [
      /statement\s+date/i,
      /date\s+(?:issued|generated|prepared|mailed)/i,
      /(?:bill|invoice|billing)\s+date/i,
      /prepared\s+(?:on|date)/i,
      /issued\s+(?:on|date)/i,
    ]);
  }
  if (!statementDate) statementDate = fnHints.date ?? null;
  if (!statementDate && !garbled) {
    statementDate = findDateNear(text, [/effective\s+date/i, /as\s+of(?:\s+date)?/i]) || findDateNear(text, [/^date[:\s]/im]);
  }
  // Carrier billing statements come through with their spaces stripped, so
  // the garbled path never tried the label; "Date prepared" is unambiguous.
  if (!statementDate) statementDate = findDateNear(text, [/date\s*prepared/i, /date\s*mailed/i]);
  if (!statementDate) {
    const allDates = scanAllDates(text);
    const nonDue = allDates.filter(d => !/due|pay\s+by/i.test(d.context));
    statementDate = nonDue.length > 0 ? nonDue[0].date : (allDates[0]?.date ?? null);
  }

  // ── Due date ──────────────────────────────────────────────────────────────
  let dueDate: string | null = garbled ? null : findDateNear(text, [
    /(?:payment\s+)?due\s+(?:date|by|on)/i,
    /please\s+pay\s+by/i,
    /pay\s+by/i,
    /payment\s+deadline/i,
    /(?:amount\s+)?due\s+(?:by|on)/i,
    /remit\s+by/i,
  ]);
  // Unspaced carrier statements: "Pleasepay$243.23by … 05/09/26".
  if (!dueDate) dueDate = findDateNear(text, [/please\s*pay\s*(?:\$[\d,.]+\s*)?by/i, /pay\s*by/i]);
  if (!dueDate) {
    const allDates = scanAllDates(text);
    const dueDates = allDates.filter(d => /due|pay\s+by|payment\s+(?:date|deadline)/i.test(d.context));
    if (dueDates.length > 0) {
      dueDate = dueDates[0].date;
    } else {
      const distinct = [...new Set(allDates.map(d => d.date))].filter(d => d !== statementDate);
      if (distinct.length > 0) dueDate = distinct[0];
    }
  }

  // ── Billing period ────────────────────────────────────────────────────────
  let billingPeriodStart: string | null = null;
  let billingPeriodEnd:   string | null = null;
  const DATE_PAT = '(\\d{1,2}[\\/\\-]\\d{1,2}[\\/\\-]\\d{2,4}|\\w{3,9}\\s+\\d{1,2},?\\s+\\d{4})';
  const SEP      = '\\s*(?:to|through|thru|–|-|—)\\s*';
  const periodPatterns = [
    /(?:billing|service)\s+period[:\s]+/i,
    /for\s+service\s+(?:from|period)[:\s]+/i,
    /service\s+dates?[:\s]+/i,
    /period\s+of\s+service[:\s]+/i,
    /your\s+billing\s+period[:\s]+/i,
    /coverage\s+period[:\s]+/i,       // insurance
    /policy\s+period[:\s]+/i,         // insurance
    /term[:\s]+/i,
  ];
  for (const pfx of periodPatterns) {
    const m = text.match(new RegExp(pfx.source + DATE_PAT + SEP + DATE_PAT, 'i'));
    if (m) {
      billingPeriodStart = parseDate(m[1]);
      billingPeriodEnd   = parseDate(m[2]);
      if (billingPeriodStart && billingPeriodEnd) break;
    }
  }

  // Some bills print the period as a bare pair of dates in a meter-reading row,
  // with nothing between them for the patterns above to key on. IID prints:
  //
  //   IID-2B6B-200425  05/29/2025 06/26/2025  29  8,275
  //
  // — meter, from, to, days, kWh. Every pattern above needs a "to"/"through"/
  // dash separator, so IID's period was never extracted in text mode at all,
  // and the importer fell back to inferring the period from the issue month.
  // That is worse than it sounds: a cycle issued on the 1st and again on the
  // 31st then infers the *same* month for both bills, making two distinct
  // statements indistinguishable.
  //
  // A bare pair of dates is too weak a shape to trust on its own, so this
  // requires the day count printed after them to agree with the span they
  // describe. That is what makes it a billing period rather than two dates
  // that happen to sit next to a number.
  if (!billingPeriodStart || !billingPeriodEnd) {
    const bare = /(\d{1,2}\/\d{1,2}\/\d{2,4})\s+(\d{1,2}\/\d{1,2}\/\d{2,4})\s+(\d{1,3})\b/g;
    for (const m of text.matchAll(bare)) {
      const start = parseDate(m[1]);
      const end   = parseDate(m[2]);
      const days  = Number(m[3]);
      if (!start || !end || !days) continue;
      const span = Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86400000);
      // Providers count the days inclusively or exclusively depending on the
      // provider, hence the tolerance rather than an exact equality.
      if (span > 0 && Math.abs(span - days) <= 2) {
        billingPeriodStart = start;
        billingPeriodEnd   = end;
        break;
      }
    }
  }

  // Some bills date the period without a year, because on paper the year is
  // obvious from the rest of the page. City of Imperial prints
  // "SERVICE PERIOD: 05/23 - 06/23". Every pattern above requires a year, so
  // the period was never found and the importer inferred a calendar month
  // instead — which is why these bills read as "Jan 1 – Jan 31" rather than
  // the cycle they actually cover. The year comes from the statement date: a
  // period cannot end after the bill that reports it.
  if ((!billingPeriodStart || !billingPeriodEnd) && statementDate) {
    const m = text.match(
      /(?:service|billing)\s+period[:\s]+(\d{1,2})\/(\d{1,2})\s*(?:to|through|thru|[-–—])\s*(\d{1,2})\/(\d{1,2})(?!\s*[\/-]\s*\d)/i
    );
    if (m) {
      const issued = new Date(statementDate);
      const [sMon, sDay, eMon, eDay] = [+m[1], +m[2], +m[3], +m[4]];
      const iso = (y: number, mo: number, d: number) =>
        `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

      // The period ends on or before the day the bill was issued, so a month
      // later than the issue month belongs to the previous year.
      let endYear = issued.getUTCFullYear();
      if (eMon > issued.getUTCMonth() + 1) endYear -= 1;
      // A start month after the end month means the cycle crossed New Year.
      const startYear = sMon > eMon ? endYear - 1 : endYear;

      billingPeriodStart = iso(startYear, sMon, sDay);
      billingPeriodEnd   = iso(endYear, eMon, eDay);
    }
  }

  // ── Amount due ────────────────────────────────────────────────────────────
  const amountDueLabels: RegExp[] = [
    // The bill's own grand-total line, read tightly so a sentence elsewhere
    // that happens to say "amount due" cannot win over it.
    /total\s+amount\s+due(?=\s*:?\s*-?\$?\s*-?[\d,]*\.\d{2})/i,
    // Dignity Memorial / pre-need plans: "Total Payment Due $6,397.65" is the
    // grand total; "Payment Plan Amount Due $913.95" above it is the
    // installment and must not win as the total.
    /total\s+payment\s+due(?=\s*:?\s*-?\$?\s*-?[\d,]*\.\d{2})/i,
    // Generic
    /(?:total\s+)?amount\s+due/i,
    /please\s*pay\s*\$/i,              // "Please pay $243.23 by …" (carrier statements, often unspaced)
    /minimum\s*amount\s*due/i,
    /total\s+due/i,
    /balance\s+due/i,
    /please\s+pay/i,
    /amount\s+enclosed/i,
    /pay\s+this\s+amount/i,
    /amount\s+to\s+pay/i,
    /(?:net\s+)?amount\s+payable/i,
    /your\s+bill\s+(?:is|total)/i,
    /total\s+(?:amount\s+)?(?:of\s+)?(?:your\s+)?(?:charges?|bill)/i,
    /new\s+charges?\s+total/i,
    /total\s+new\s+charges?/i,
    // Electric
    /total\s+electric(?:ity)?\s+charges?/i,
    /total\s+energy\s+charges?/i,
    /electric\s+charges?\s+total/i,
    // Gas
    /total\s+gas\s+charges?/i,
    /gas\s+charges?\s+total/i,
    // Water / sewer
    /total\s+water(?:\s+&\s+sewer)?\s+charges?/i,
    /water\s+(?:&\s+sewer\s+)?charges?\s+total/i,
    /total\s+sewer\s+charges?/i,
    // Trash
    /total\s+(?:service|waste|trash|garbage)\s+charges?/i,
    // Internet / phone
    /total\s+monthly\s+charges?/i,
    /total\s+(?:account\s+)?charges?/i,
    // Insurance
    /(?:total\s+)?premium\s+(?:due|amount)/i,
    /total\s+premium/i,
    /installment\s+(?:amount|due)/i,
    // HOA
    /assessment\s+(?:due|amount)/i,
    /total\s+assessment/i,
    /monthly\s+assessment/i,
    // Loans / mortgage
    /payment\s+amount\s+due/i,
    /(?:total\s+)?amount\s+(?:of\s+)?(?:this\s+)?payment/i,
  ];
  let amountDue: number | null = findDollarNear(text, amountDueLabels);
  // $0.00 from a label means the balance was cleared (auto-pay applied, etc.) — treat as
  // "not found" so the fallback scanner can find the actual billing amount instead.
  if (amountDue === 0) amountDue = null;
  // Tyler Technologies "Bill Detail" (City of El Centro): a table of Billed /
  // Payments and adjustments / Due, whose SUBTOTAL row reads
  // "$390.43 $380.43 $0.00". The charge is the first figure; the second is
  // what was paid against it; "TOTAL DUE $0.00" is not the bill amount.
  const tylerRow = /payments\s+and\s+adjustments/i.test(text)
    ? text.match(/SUBTOTAL\s+\$?([\d,]+\.\d{2})\s+\(?\$?([\d,]+\.\d{2})\)?\s+\$?([\d,]+\.\d{2})/i)
    : null;
  const tyler = tylerRow
    ? { billed: parseFloat(tylerRow[1].replace(/,/g, '')), paid: parseFloat(tylerRow[2].replace(/,/g, '')), due: parseFloat(tylerRow[3].replace(/,/g, '')) }
    : null;
  if (tyler) amountDue = tyler.billed;
  if (amountDue == null) amountDue = guessAmountDue(scanAllAmounts(text));

  // ── Previous balance ──────────────────────────────────────────────────────
  const previousBalance: number | null = findDollarNear(text, [
    /previous\s+balance/i,
    /prior\s+balance/i,
    /balance\s+forward/i,
    /balance\s+from\s+(?:last|previous)/i,
    /(?:last|prior)\s+(?:month['s]?\s+)?balance/i,
    /amount\s+from\s+previous\s+bill/i,
    // SoCalGas: "Amount of Last Bill - $52.60"
    /amount\s+of\s+(?:your\s+)?(?:last|previous)\s+bill/i,
    /(?:last|previous)\s+bill\s+amount/i,
    /previous\s+(?:amount\s+due|charges)/i,
    /(?:outstanding|past\s+due)\s+balance/i,
    /amount\s+past\s+due/i,
    // A payment breakdown box: "PAST DUE: $722.49 / CURRENT AMOUNT DUE:
    // $722.49 / UNPAID LATE CHARGES: $36.12 / TOTAL AMOUNT DUE $1,481.10".
    /\bpast\s+due\s*:/i,
  ]);

  // ── Payments received ─────────────────────────────────────────────────────
  // Reported as a positive amount whatever sign the bill prints it with.
  const paymentsReceivedRaw: number | null = findDollarNear(text, [
    /payments?\s+received/i,
    /payments?\s+(?:&|and)\s+(?:adjustments?|credits?)/i,
    /credits?\s+applied/i,
    /payment\s+(?:amount|total|received)/i,
    /(?:last|recent)\s+payment/i,
    /thank\s+you\s+for\s+(?:your\s+)?payment/i,
    /payment\s+posted/i,
    /payment\s+applied/i,
    /auto.?pay\s+(?:amount|payment)/i,
  ]);
  // On a Tyler bill the payment column settles THIS bill (isPaid carries
  // that), not the one before it, so it must not read as a prior-cycle
  // payment.
  const paymentsReceived = tyler ? null : paymentsReceivedRaw != null ? Math.abs(paymentsReceivedRaw) : null;

  // ── Late fee / penalty ────────────────────────────────────────────────────
  const lateFee: number | null = findDollarNear(text, [
    /late\s+fee/i,
    /late\s+(?:payment\s+)?(?:charge|penalty)/i,
    /penalty\s+(?:amount|charge)/i,
    /overdue\s+charge/i,
    /nsf\s+fee/i,
  ]);

  // ── Payment arrangement (SDG&E "Pay Agreement Plan") ──────────────────────
  const paRemainingRaw = findDollarNear(text, [/remaining\s+pa\s+balance/i, /remaining\s+pay\s+agreement\s+balance/i]);
  // The summary prints it subtracted ("- 2,025.11"); the plan box prints it
  // plain. It is a balance either way.
  const paRemaining = paRemainingRaw != null ? Math.abs(paRemainingRaw) : null;
  const paInstallment = findDollarNear(text, [/installment\s+amount/i]);
  const paOriginal = findDollarNear(text, [/original\s+pay\s+agreement/i]);
  const paTotalInst = text.match(/total\s+installments\s*:?\s*(\d{1,3})/i);
  const paRemInst = text.match(/remaining\s+installments\s*:?\s*(\d{1,3})/i);
  const paBegan = findDateNear(text, [/agreement\s+began/i]);
  const paNumber = text.match(/agreement\s+number\s*:?\s*([0-9-]{6,})/i);
  // "Current Balance" under an "Account Balance" heading (Dignity pre-need
  // plans) is the whole contract balance, not this month's payment.
  const totalAccountBalance = findDollarNear(text, [/total\s+account\s+balance/i, /account\s+balance[\s\S]{0,120}?current\s+balance/i]);
  const paymentPlan = paRemaining != null ? {
    original: paOriginal, remaining: paRemaining, installment: paInstallment,
    installmentsTotal: paTotalInst ? Number(paTotalInst[1]) : null,
    installmentsRemaining: paRemInst ? Number(paRemInst[1]) : null,
    began: paBegan, agreementNumber: paNumber ? paNumber[1] : null,
  } : null;

  // ── Insurance billing statement: which policy, which term ─────────────────
  // pdf-parse often strips the spaces from these carrier statements, so the
  // patterns tolerate none. The policy row reads "<type> <start>-$<balance>
  // $<installment>" then "<policy number><end>" on the next line.
  const insurance = (() => {
    if (!/coverage\s*period|policy\s*number|insuring\s*company/i.test(text)) return null;
    // The policy row: "<start>-$<balance>$<installment>" then, on the next
    // line, "<policy number><end>" with no separator at all.
    const row = text.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})\s*-\s*\$?([\d,]*\.\d{2})\s*\$?([\d,]*\.\d{2})[\s\S]{0,60}?([A-Z]{2,6}\d{9,16}?)(?=\s*\d{1,2}\/\d{1,2}\/\d{2,4})\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/);
    const policyNo = row?.[4] ?? text.match(/\b([A-Z]{2,6}\d{9,16}?)(?=\d{1,2}\/\d{1,2}\/|\b)/)?.[1] ?? null;
    const coverageStart = row ? parseDate(row[1]) : null;
    const coverageEnd = row ? parseDate(row[5]) : null;
    const installment = row ? parseFloat(row[3].replace(/,/g, '')) : findDollarNear(text, [/monthly\s*installment/i]);
    const renewal = text.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})\s*renewal\s*\$?([\d,]*\.\d{2})/i);
    // The term premium is the renewal amount; failing that the full balance,
    // but only when it plainly is a term and not a last installment.
    const fullBalance = findDollarNear(text, [/full\s*balance/i]);
    const termPremium = renewal
      ? parseFloat(renewal[2].replace(/,/g, ''))
      : (fullBalance != null && installment != null && fullBalance > installment * 1.5 ? fullBalance : null);
    // "$6.00 Service Charge" and "Service Charge … $6.00" both occur; either
    // way the figure sits within a few characters of the words.
    const sc = text.match(/\$([\d,]*\.\d{2})\s*service\s*charge/i) ?? text.match(/service\s*charge[^$\n]{0,40}\$([\d,]*\.\d{2})/i);
    const serviceCharge = sc ? parseFloat(sc[1].replace(/,/g, '')) : null;
    const schedule = text.match(/installment\s*schedule[\s\S]{0,1200}/i)?.[0] ?? '';
    const remaining = (schedule.match(/\$[\d,]*\.\d{2}\s*\d{1,2}\/\d{1,2}\/\d{4}/g) ?? []).length || null;
    if (!policyNo && !coverageStart) return null;
    return {
      policyNumber: policyNo, coverageStart, coverageEnd, termPremium, installment, serviceCharge,
      installmentsRemaining: remaining, renewedOn: renewal ? parseDate(renewal[1]) : null,
    };
  })();

  // ── Current charges ───────────────────────────────────────────────────────
  let currentCharges: number | null = findDollarNear(text, [
    /current\s+charges?/i,
    // An installment plan's own line: this period's payment, before arrears.
    /payment\s+plan\s+amount\s+due/i,
    /(?:monthly\s+)?installment\s+(?:amount\s+)?due/i,
    /new\s+charges?/i,
    /charges?\s+this\s+(?:period|month|statement)/i,
    /this\s+(?:month['s]?\s+)?charges?/i,
    /monthly\s+(?:charge|payment|service\s+fee)/i,
    /payment\s+amount/i,
    /regular\s+(?:monthly\s+)?payment/i,
    /service\s+charge\s+total/i,
    /total\s+(?:service|monthly)\s+charges?/i,
    // Electric-specific
    /electric(?:ity)?\s+charges?\s+(?:this\s+period)?/i,
    /energy\s+charges?\s+(?:this\s+period)?/i,
    // Gas-specific
    /gas\s+charges?\s+(?:this\s+period)?/i,
    // Water-specific
    /water\s+charges?\s+(?:this\s+period)?/i,
  ]);
  // A payment breakdown that prints both "CURRENT AMOUNT DUE:" and a
  // "TOTAL AMOUNT DUE" means the first as this period's part of the second.
  if (currentCharges == null && /\btotal\s+amount\s+due\b/i.test(text)) {
    currentCharges = findDollarNear(text, [/current\s+amount\s+due\s*:/i]);
  }
  // Loan: monthly payment IS the current charge
  if (currentCharges == null && amountDue != null && /loan|mortgage|installment|auto|vehicle/i.test(text)) {
    currentCharges = amountDue;
  }
  if (tyler) currentCharges = tyler.billed;

  // Bills that lay their totals out in a table put the label and its figure in
  // separate cells, which the text layer can emit far apart — so "TOTAL CURRENT
  // CHARGES" is present but no dollar amount sits near it, and the label-based
  // search comes back empty. "TOTAL AMOUNT DUE" is easier to find, so the bill
  // gets recorded at its whole balance and every month of arrears is counted
  // again as if it were this month's cost.
  //
  // The bill states enough to recover the figure without finding it: what this
  // period charged is the balance owed less what was carried in. City of
  // Imperial prints 2,272.98 due against a 1,538.32 previous balance — 734.66,
  // exactly the current charges it also prints.
  if (currentCharges == null && amountDue != null && previousBalance != null) {
    const derived = amountDue - previousBalance;
    // A negative or absurd result means the two figures are not what they were
    // taken for, and a wrong number here is worse than none.
    if (derived > 0 && derived <= amountDue) currentCharges = Number(derived.toFixed(2));
  }

  // ── Usage ─────────────────────────────────────────────────────────────────
  let usageValue: number | null = null;
  let usageUnit:  string | null = null;
  const usagePatterns: [RegExp, string][] = [
    // Electric
    [/total\s+usage[:\s]+([\d,]+\.?\d*)\s*kWh/i, 'kWh'],
    [/([\d,]+\.?\d*)\s*kWh\s*(?:used|consumed|total|billed)/i, 'kWh'],
    [/([\d,]+\.?\d*)\s*kWh/i, 'kWh'],
    [/([\d,]+\.?\d*)\s*MWh/i, 'MWh'],
    // Gas
    [/([\d,]+\.?\d*)\s*therms?\b/i, 'therms'],
    [/([\d,]+\.?\d*)\s*CCF\b/i, 'CCF'],
    [/([\d,]+\.?\d*)\s*MCF\b/i, 'MCF'],
    [/([\d,]+\.?\d*)\s*HCF\b/i, 'HCF'],
    [/([\d,]+\.?\d*)\s*dekatherms?\b/i, 'dekatherms'],
    [/([\d,]+\.?\d*)\s*(?:hundred\s+cubic\s+feet)\b/i, 'HCF'],
    // Water
    [/([\d,]+\.?\d*)\s*(?:hundred\s+cubic\s+feet|HCF)\b/i, 'HCF'],
    [/([\d,]+\.?\d*)\s*gallons?\b/i, 'gallons'],
    [/([\d,]+\.?\d*)\s*(?:kilo.?gallons?|kgal)\b/i, 'kgal'],
    [/([\d,]+\.?\d*)\s*(?:cubic\s+feet|cu\.?\s*ft\.?)\b/i, 'cu ft'],
    // Trash (pickups)
    [/([\d,]+)\s*pickups?\s*(?:per\s*(?:week|month))?/i, 'pickups'],
    // Internet (data)
    [/([\d,]+\.?\d*)\s*GB\s*(?:used|data|of\s+data)/i, 'GB'],
  ];
  // Bills explain their own units, and the explanation looks exactly like a
  // reading. City of Imperial prints "Meter reads are in Cubic Feet (C.F.)
  // 1 C.F. = 7.65 gallons", which was recorded as 7.65 gallons of water used
  // for the month. Drop the conversion legends before scanning for a reading.
  const usageText = text
    .replace(/\b1\s*(?:C\.?F\.?|CCF|HCF|MCF|unit|therm)s?\s*[=≈]\s*[\d,.]+\s*\w+/gi, ' ')
    .replace(/\bmeter\s+reads?\s+are\s+in[^\n]*/gi, ' ');

  for (const [pattern, unit] of usagePatterns) {
    const m = usageText.match(pattern);
    if (m) {
      const val = m[1] || m[2];
      if (!val) continue;
      const n = parseFloat(val.replace(/,/g, ''));
      if (!isNaN(n) && n > 0) { usageValue = n; usageUnit = unit; break; }
    }
  }

  // ── Rate plan ─────────────────────────────────────────────────────────────
  const ratePlan: string | null = garbled ? null : findTextNear(text, [
    /rate\s+(?:plan|schedule|class|code)/i,
    /tariff\s*(?:code|schedule)?/i,
    /service\s+(?:class|code|type)/i,
    /plan\s+(?:name|type|code)/i,
    /pricing\s+plan/i,
  ]);

  // ── Paid status ───────────────────────────────────────────────────────────
  // "TOTAL DUE $0.00" (Tyler "Bill Detail" exports print Billed, Payments and
  // adjustments, Due — a settled bill shows its charge with nothing owed).
  // "PAID IN FULL" in quotes is the fine print about checks so marked
  // (Westlake: 'marked as "PAID IN FULL" will be deposited'), not a stamp.
  const isPaid = /(?<!["“])paid\s+in\s+full(?!["”])|balance\s+is\s+\$?0\.00|\$0\.00\s+(?:due|balance)|zero\s+balance|no\s+payment\s+due/i.test(text)
    || /total\s+(?:amount\s+)?due\s*:?\s*\$?\s*0\.00(?!\d)/i.test(text)
    || (amountDue === 0);

  // ── Utility type ──────────────────────────────────────────────────────────
  const utilityType = detectUtilityType(text, providerName);

  // ── Charge breakdown ──────────────────────────────────────────────────────
  const chargeBreakdown: Record<string, number> = {};
  let cm: RegExpExecArray | null;
  let breakdownCount = 0;

  // In page-order text two columns share a line ("37 of 72 payments!
  // CURRENT AMOUNT DUE: $722.49"); the label is the fragment nearest the
  // figure. A dated row is a transaction, not a charge of this period.
  const lineLabel = (raw: string): string | null => {
    let label = raw.trim();
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(label)) return null;
    if (layerText) label = (label.split(/\s{2,}/).pop() ?? label).replace(/:$/, '').trim();
    if (/^\d{1,2}\/\d{1,2}\/\d{2,4}\b/.test(label) || !/[A-Za-z]{2}/.test(label)) return null;
    return label;
  };
  // Pattern 1: "Label ...... $X.XX"  (dot or space leaders, right-aligned)
  const leaderRe = /^(.{3,55}?)[\s\.]{2,}\$?\s*([\d,]+\.\d{2})\s*$/gm;
  while ((cm = leaderRe.exec(text)) !== null && breakdownCount < 25) {
    const label  = lineLabel(cm[1].trim().replace(/\.+$/, '').trim()) ?? '';
    const amount = parseFloat(cm[2].replace(/,/g, ''));
    if (!isNaN(amount) && label.length > 2 && !/^(page|account|date|total\s+amount\s+due)/i.test(label)) {
      chargeBreakdown[label] = amount;
      breakdownCount++;
    }
  }
  // A payment credited while pending and taken back (SoCalGas "Pending
  // Payment 32.13" under Other Charges & Credits): kept as a line, so
  // takeOutPendingPayment can take it out of the period's charge.
  const pendingPay = text.match(/^\s*Pending Payment\s*\$?([\d,]+\.\d{2})\s*$/im);
  if (pendingPay && chargeBreakdown['Pending Payment'] == null) { chargeBreakdown['Pending Payment'] = parseFloat(pendingPay[1].replace(/,/g, '')); breakdownCount++; }
  // Pattern 2: "Label\t$X.XX" or "Label   $X.XX"
  if (breakdownCount < 3) {
    const tabRe = /^(.{3,55}?)\s{2,}\$\s*([\d,]+\.\d{2})$/gm;
    while ((cm = tabRe.exec(text)) !== null && breakdownCount < 25) {
      const label  = lineLabel(cm[1]) ?? '';
      const amount = parseFloat(cm[2].replace(/,/g, ''));
      if (!isNaN(amount) && label.length > 2 && !chargeBreakdown[label]) {
        chargeBreakdown[label] = amount;
        breakdownCount++;
      }
    }
  }
  // Pattern 3: "Label: $X.XX" inline
  if (breakdownCount < 3) {
    const colonRe = /^([A-Za-z][^:\n]{2,50}):\s*\$?\s*([\d,]+\.\d{2})/gm;
    while ((cm = colonRe.exec(text)) !== null && breakdownCount < 25) {
      const label  = lineLabel(cm[1]) ?? '';
      const amount = parseFloat(cm[2].replace(/,/g, ''));
      if (!isNaN(amount) && label.length > 2 && !chargeBreakdown[label]) {
        chargeBreakdown[label] = amount;
        breakdownCount++;
      }
    }
  }

  // ── Alerts ────────────────────────────────────────────────────────────────
  const alerts: string[] = [];
  // Universal
  if (/past\s+due/i.test(text))                           alerts.push('Past due balance');
  if (/final\s+(?:notice|demand|warning)/i.test(text))    alerts.push('Final notice');
  if (/late\s+(?:fee|charge|penalty)/i.test(text))        alerts.push('Late fee');
  if (/disconnect|shut.?off|service\s+termination/i.test(text)) alerts.push('Disconnect notice');
  // NSF — require fee/charge context to avoid boilerplate false positives
  // Flag actual NSF events — avoid fee-schedule boilerplate ("if your payment is returned, a fee may apply")
  if (/\bnsf\b|your\s+(?:check|payment)\s+(?:was|has\s+been)\s+returned|payment\s+returned\s+(?:on|dated?|by)|returned\s+(?:check|payment)\s+fee\s*:\s*\$[\d]|\$[\d].*returned\s+payment\s+fee/i.test(text)) alerts.push('Returned payment');
  if (/debt\s+collection|collections?\s+agency|third.party\s+collect/i.test(text)) alerts.push('Debt collection');
  if (/account\s+is\s+current/i.test(text))               alerts.push('Account is current');
  // Electric
  if (/tier\s*2|above\s+baseline|baseline\s+exceeded/i.test(text)) alerts.push('Above baseline usage');
  if (/(?:critical\s+peak|flex\s+alert|demand\s+response)/i.test(text)) alerts.push('Peak demand event');
  if (/high\s+(?:usage|consumption)|usage\s+alert/i.test(text)) alerts.push('High usage');
  if (/outage\s+credit|service\s+interruption\s+credit/i.test(text)) alerts.push('Outage credit applied');
  if (/net\s+(?:metering|energy\s+metering)|solar\s+credit|excess\s+generation/i.test(text)) alerts.push('Solar net metering credit');
  // Gas
  if (/gas\s+(?:safety|leak|smell)|smell\s+gas/i.test(text)) alerts.push('Gas safety notice');
  // Water
  if (/leak\s+(?:alert|detect|warning)|possible\s+leak/i.test(text)) alerts.push('Possible leak detected');
  if (/water\s+(?:restriction|shortage|conservation)/i.test(text)) alerts.push('Water restriction notice');
  if (/drought/i.test(text))                              alerts.push('Drought surcharge applied');
  // Internet / phone
  if (/data\s+(?:overage|over\s+limit|cap\s+exceeded)/i.test(text)) alerts.push('Data overage');
  if (/service\s+(?:outage|disruption|interruption)\s+credit/i.test(text)) alerts.push('Service outage credit');
  // Insurance
  if (/cancell?ation\s+notice|policy\s+cancell?ed/i.test(text)) alerts.push('Cancellation notice');
  if (/renewal\s+notice|policy\s+renew/i.test(text))      alerts.push('Policy renewal');
  if (/premium\s+(?:increase|change)/i.test(text))        alerts.push('Premium changed');
  // Loans / mortgage
  if (/auto\s+loan|vehicle\s+loan|car\s+loan/i.test(text))  alerts.push('Auto loan statement');
  if (/nearing\s+(?:end|payoff)|final\s+payment/i.test(text)) alerts.push('Nearing end of loan');
  if (/escrow\s+(?:shortage|deficiency)/i.test(text))     alerts.push('Escrow shortage');
  if (/prepayment\s+penalty/i.test(text))                  alerts.push('Prepayment penalty applies');
  // HOA
  if (/special\s+assessment/i.test(text))                  alerts.push('Special assessment');
  if (/violation\s+(?:fine|fee|notice)/i.test(text))       alerts.push('HOA violation');
  // Solar loan
  if (/solar\s+(?:loan|lease|ppa|power\s+purchase)/i.test(text)) alerts.push('Solar financing statement');

  return {
    providerName,
    serviceAddress,
    accountNumber,
    statementDate,
    dueDate,
    billingPeriodStart,
    billingPeriodEnd,
    amountDue,
    previousBalance,
    // The regex extractor reads the breakdown; a line named for a payment plan
    // is the installment. AI extraction reports it directly.
    // Regex side: a "penalty date" or "after due date" figure when the bill
    // prints one in a recognisable form.
    // The regex side does not attempt the aging table: it is a positional
    // layout, and a wrong bucket is worse than no bucket. AI extraction reads it.
    agingBuckets: null,
    penaltyDate: (() => {
      const m = text.match(/penalty\s*date[^\d]{0,20}(\d{1,2}\/\d{1,2}\/\d{2,4})/i);
      if (!m) return null;
      const d = new Date(m[1]);
      return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
    })(),
    amountAfterDueDate: (() => {
      const m = text.match(/(?:amount\s+due\s+after|after\s+due\s+date\s+pay)[^$]{0,30}\$\s*([\d,]+\.\d{2})/i);
      return m ? parseFloat(m[1].replace(/,/g, '')) : null;
    })(),
    // An insurer's "Premium installment" and "Installment fee" are the bill itself, not an arrangement.
    paymentPlanAmount: Object.entries(chargeBreakdown)
      .find(([label]) => /payment\s*plan|installment|arrears/i.test(label) && !/premium|fee/i.test(label))?.[1] ?? null,
    paymentsReceived,
    currentCharges,
    // The regex path's amountDue is the bill's grand total; keep it as such
    // so the reconciliation below can split it the same way for every path.
    // Unless the bill says outright that nothing is owed: "No payment is
    // due. Your account has a credit balance of $47.34" is a total of
    // −47.34 whatever charge line the label search happened to land on,
    // and so is a negative "Total Account Balance" with no arrangement.
    statedTotalDue: (() => {
      const credit = text.match(/credit\s+balance\s+of\s+-?\$?\s*([\d,]*\.\d{2})/i);
      if (credit) return -parseFloat(credit[1].replace(/,/g, ''));
      if (totalAccountBalance != null && totalAccountBalance < 0 && !paymentPlan) return totalAccountBalance;
      return amountDue;
    })(),
    totalAccountBalance,
    paymentPlan,
    insurance,
    lateFee,
    usageValue,
    usageUnit,
    ratePlan,
    isPaid,
    utilityType,
    chargeBreakdown: breakdownCount > 0 ? chargeBreakdown : null,
    alerts,
  };
}

// ── Claude AI extraction ───────────────────────────────────────────────────────

/**
 * Why this buffer cannot be sent to the API as a PDF, or null if it can.
 *
 * The API answers an unusable file with "The PDF specified was not valid",
 * which says nothing about which of several very different causes applied —
 * an empty download, an HTML error page saved under a .pdf name, a Drive
 * shortcut rather than the file itself, or a password-protected bill. Checking
 * locally names the cause and costs nothing.
 */
function pdfRejectionReason(buffer: Buffer): string | null {
  if (buffer.length === 0) return 'the file downloaded as 0 bytes';
  // Every PDF begins with %PDF- (allowing for junk bytes some producers emit
  // before the header, which readers tolerate).
  const head = buffer.subarray(0, 1024).toString('latin1');
  if (!head.includes('%PDF-')) {
    return head.trimStart().startsWith('<')
      ? 'the download returned a web page, not a PDF — the Drive link may point at a shortcut or a file you cannot read'
      : 'the file is not a PDF';
  }
  // Deliberately no /Encrypt check. Utility statements very often carry an
  // encryption dictionary with an empty user password — they open fine in any
  // reader, and the API reads them too. Refusing them here on the presence of
  // the keyword downgraded those bills to text extraction before Claude was
  // ever asked, and because that threw "Cannot read …" it matched the fallback
  // pattern and happened silently.
  //
  // A PDF the API genuinely cannot open still falls back, on the API's own
  // answer rather than a guess made locally. The two checks left are ones no
  // request could survive: nothing to send, or not a PDF at all.
  return null;
}

/** The image type of a scanned or photographed bill, or null for anything else. */
export function imageMediaType(buffer: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif' | null {
  const h = buffer.subarray(0, 12);
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return 'image/jpeg';
  if (h[0] === 0x89 && h.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (h.subarray(0, 4).toString('latin1') === 'RIFF' && h.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (h.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  return null;
}

/**
 * The API reads at most 100 pages. A full commercial policy package runs
 * past that and was refused outright ("A maximum of 100 PDF pages may be
 * provided"), so the bill, binder or invoice at its front was never read.
 * Everything that identifies and prices a document is in its first pages;
 * the rest is policy wording. Over the limit, the first pages are sent.
 */
const CLAUDE_PAGE_LIMIT = 100;
const CLAUDE_PAGES_SENT = 40;
export async function trimPdfForClaude(pdfBuffer: Buffer, filename: string): Promise<Buffer> {
  try {
    const { PDFDocument } = await import('pdf-lib');
    const src = await PDFDocument.load(pdfBuffer, { ignoreEncryption: true, updateMetadata: false });
    const pages = src.getPageCount();
    if (pages <= CLAUDE_PAGE_LIMIT) return pdfBuffer;
    console.log(`[PDFImport] ${filename}: ${pages} pages — sending the first ${CLAUDE_PAGES_SENT}`);
    const out = await PDFDocument.create();
    const copied = await out.copyPages(src, Array.from({ length: CLAUDE_PAGES_SENT }, (_, i) => i));
    for (const p of copied) out.addPage(p);
    return Buffer.from(await out.save());
  } catch (e) {
    console.warn(`[PDFImport] ${filename}: could not trim (${e instanceof Error ? e.message : e}); sending as is`);
    return pdfBuffer;
  }
}

/**
 * A saved file as Claude takes it: a photo as an image, a PDF as a document
 * (anything before "%PDF-" cut off, oversized pages trimmed). Sending every
 * file as a PDF failed on a photographed lease or a scanned page with
 * "The PDF specified was not valid".
 */
export async function fileBlockForClaude(buf: Buffer, name: string): Promise<Anthropic.ContentBlockParam> {
  const image = imageMediaType(buf);
  if (image) return { type: 'image', source: { type: 'base64', media_type: image, data: buf.toString('base64') } };
  const at = buf.indexOf('%PDF-');
  if (at < 0) {
    const head = buf.subarray(0, 12).toString('latin1');
    if (/ftyp(heic|heix|mif1|hevc)/.test(head)) throw new Error(`${name} is an iPhone photo (HEIC), which Claude cannot open — save it as JPEG or PDF and upload it again.`);
    if (head.startsWith('PK')) throw new Error(`${name} is a Word or other Office file — save it as PDF and upload it again.`);
    throw new Error(`${name} is neither a PDF nor a photo — upload it as a PDF.`);
  }
  const pdf = await trimPdfForClaude(at > 0 ? buf.subarray(at) : buf, name);
  return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf.toString('base64') } } as Anthropic.DocumentBlockParam;
}

async function extractWithClaude(pdfBuffer: Buffer, filename: string): Promise<ExtractedBillData> {
  const anthropic = getAnthropic();

  // A photographed or scanned bill (JPG, PNG, WebP) is read as an image;
  // the layout is what matters and Claude reads it directly.
  const image = imageMediaType(pdfBuffer);
  if (image) {
    console.log(`[PDFImport] ${filename}: ${image} ${Math.round(pdfBuffer.length / 1024)}KB`);
    const { text: raw } = await askClaude(anthropic, {
      label: filename, feature: 'bill-read-image', maxTokens: 4096, check: billCheck,
      messages: [{ role: 'user', content: [
        { type: 'image', source: { type: 'base64', media_type: image, data: pdfBuffer.toString('base64') } },
        { type: 'text', text: EXTRACTION_PROMPT },
      ] }],
    });
    const parsed = jsonIn(raw);
    if (!parsed) throw new Error(`Claude returned no JSON for ${filename}. Response (first 400 chars): ${raw.slice(0, 400)}`);
    return normaliseExtracted(parsed, filename);
  }

  const rejection = pdfRejectionReason(pdfBuffer);
  if (rejection) throw new Error(`Cannot read ${filename}: ${rejection}.`);

  // Some producers emit junk bytes before the %PDF- header — City of
  // Imperial's portal prepends a bare newline. Every PDF reader tolerates
  // that; the API's validator does not, and rejects the document as not a
  // valid PDF. That rejection message matches the fallback pattern below in
  // parseBill, so the bill silently dropped to text extraction — which is why
  // the same provider's bills split into cleanly-extracted and garbage rows
  // depending on nothing but which download produced the file. Trim to the
  // header before sending.
  const headerAt = pdfBuffer.indexOf('%PDF-');
  if (headerAt > 0) pdfBuffer = pdfBuffer.subarray(headerAt);
  pdfBuffer = await trimPdfForClaude(pdfBuffer, filename);

  // Send every PDF as a native document — Claude reads the actual layout,
  // not a text dump that loses column relationships.
  console.log(`[PDFImport] ${filename}: ${Math.round(pdfBuffer.length / 1024)}KB`);

  const content: Anthropic.MessageParam['content'] = [
    {
      type: 'document',
      source: {
        type: 'base64',
        media_type: 'application/pdf',
        data: pdfBuffer.toString('base64'),
      },
    } as Anthropic.DocumentBlockParam,
    { type: 'text', text: EXTRACTION_PROMPT },
  ];

  // Sonnet first; Opus when Sonnet's reading is unusable or does not add up.
  const { text: raw } = await askClaude(anthropic, { label: filename, feature: 'bill-read', maxTokens: 4096, check: billCheck, messages: [{ role: 'user', content }] });

  // Claude may include explanation text or markdown fences around the JSON.
  const parsed = jsonIn(raw);
  if (!parsed) {
    throw new Error(`Claude returned no JSON. Response (first 400 chars): ${raw.slice(0, 400)}`);
  }
  return normaliseExtracted(parsed, filename);
}

/**
 * The text of a PDF that has no text layer. Nationwide's 2024 statements
 * are the same layout as 2026's, but every word on the page is a tiny
 * image, so pdf-parse returns 121 characters of phone numbers and the
 * installment logic that reads the bill's own arithmetic never ran. Claude
 * reads the rendered page and gives the text back; the same readers then
 * run on it as on any other bill.
 */
async function transcribeWithClaude(pdfBuffer: Buffer, filename: string): Promise<string> {
  const anthropic = getAnthropic();
  const headerAt = pdfBuffer.indexOf('%PDF-');
  if (headerAt > 0) pdfBuffer = pdfBuffer.subarray(headerAt);
  pdfBuffer = await trimPdfForClaude(pdfBuffer, filename);
  console.log(`[PDFImport] ${filename}: no text layer — transcribing`);
  const { text } = await askClaude(anthropic, {
    label: `${filename} (transcript)`, feature: 'bill-transcribe-scan', maxTokens: 8192,
    check: t => (t.replace(/\s/g, '').length < 100 ? 'transcript came back nearly empty' : null),
    messages: [{ role: 'user', content: [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBuffer.toString('base64') } } as Anthropic.DocumentBlockParam,
      { type: 'text', text: 'Transcribe every line of text on this document exactly as printed, top to bottom and left to right, one printed line per output line, keeping each table row on one line with its figures. Include every dollar amount, date, label and number. Output the text only — no commentary, no markdown.' },
    ] }],
  });
  return text;
}

/**
 * Whether a bill as read is worth keeping, or should go to the stronger
 * model: it must be JSON, a bill must carry some amount, and when the bill
 * itemises its charges the lines must come to one of its own totals.
 */
export function billCheck(text: string): string | null {
  const d = jsonIn(text);
  if (!d) return 'no JSON in the answer';
  // A document that is not a bill has no amount to read; asking the stronger
  // model again only spends more on the same answer.
  if (['not_a_bill', 'credit_card_statement', 'receipt', 'estimate', 'service_invoice'].includes(d.documentKind)) return null;
  const isBill = !d.documentKind || d.documentKind === 'bill';
  const amounts = [d.amountDue, d.currentCharges, d.statedTotalDue].filter((v: unknown) => typeof v === 'number') as number[];
  if (isBill && !amounts.length) return 'no amount read from a bill';
  const lines = d.chargeBreakdown && typeof d.chargeBreakdown === 'object' ? Object.values(d.chargeBreakdown).filter((v): v is number => typeof v === 'number') : [];
  if (isBill && lines.length >= 2 && amounts.length) {
    const sum = lines.reduce((a, b) => a + b, 0);
    if (!amounts.some(a => Math.abs(a - sum) <= 1)) return `itemised charges (${sum.toFixed(2)}) match none of the bill's totals`;
  }
  return null;
}

/** True when the PDF's text layer is too thin to have read the bill from. */
function noTextLayer(text: string): boolean {
  return text.replace(/\s/g, '').length < 200;
}

function normaliseExtracted(data: ExtractedBillData, _filename: string): ExtractedBillData {
  // Normalise alerts: ensure it's always an array
  if (!Array.isArray(data.alerts)) data.alerts = [];
  return data;
}

// ── Address normalisation ─────────────────────────────────────────────────────

function normalizeAddress(addr: string): string {
  return addr
    .toLowerCase()
    .replace(/\b(street|st|avenue|ave|boulevard|blvd|drive|dr|road|rd|court|ct|lane|ln|way|wy|place|pl)\b/g, '')
    .replace(/\b(apt|unit|suite|ste|#)\s*[\w-]+/gi, '')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The trailing digits a bill shows of its account number (at least 4), or null. */
function billTail(acct: string | null | undefined): string | null {
  const m = (acct ?? '').match(/(\d{4,})\D*$/);
  return m ? m[1].slice(-4) : null;
}
/**
 * Whether an account's number on file ends with the digits a bill shows.
 * Some providers print the digits before a final check digit: SDG&E's email
 * says "Account Ending: 5678" for account …5678 3. Either reading counts.
 * Null when the account has no number on file to compare.
 */
function tailMatches(a: { accountNumber: string | null; accountNumberEnc: string | null }, tail: string): boolean | null {
  let full = '';
  if (a.accountNumberEnc) { try { full = decrypt(a.accountNumberEnc); } catch { /* unreadable */ } }
  const digits = (full || a.accountNumber || '').replace(/\D/g, '');
  if (digits.length < tail.length) return null;
  return digits.endsWith(tail) || (digits.length > tail.length && digits.slice(0, -1).endsWith(tail));
}

export function normalizeAcct(s: string): string {
  return s.replace(/[-\s]/g, '').toLowerCase();
}

function addressMatch(a: string, b: string): boolean {
  const na = normalizeAddress(a);
  const nb = normalizeAddress(b);
  if (!na || !nb) return false;

  // Extract street number
  const numA = na.match(/^\d+/)?.[0];
  const numB = nb.match(/^\d+/)?.[0];
  if (numA && numB && numA !== numB) return false;  // different street numbers — definitely not same

  // At least 60% of words in the shorter address appear in the longer
  const wordsA = na.split(' ').filter(w => w.length > 2);
  const wordsB = nb.split(' ').filter(w => w.length > 2);
  const shorter = wordsA.length <= wordsB.length ? wordsA : wordsB;
  const longer  = wordsA.length <= wordsB.length ? wordsB : wordsA;
  if (shorter.length === 0) return false;
  const overlap = shorter.filter(w => longer.includes(w)).length;
  return overlap / shorter.length >= 0.6;
}

// ── Matching logic ────────────────────────────────────────────────────────────

interface AccountRow {
  id: string;
  propertyId: string;
  providerName: string;
  serviceLabel: string | null;
  /** The masked form kept for display ("****9734"); the full number is encrypted. */
  accountNumber: string | null;
  accountNumberEnc: string | null;
  property: { address: string; nickname: string | null };
}

/**
 * Match a document to its account, and when nothing settles it, narrow the
 * choice: every account with the same provider is offered to the reviewer
 * rather than the whole portfolio.
 */
export async function matchToAccount(extracted: ExtractedBillData, userId: string): Promise<MatchResult> {
  const r = await lastDigitsAgree(await matchByNumberAndAddress(extracted, userId), extracted, userId);
  if (r.utilityAccountId || r.candidates?.length) return r;
  const name = extracted.premiumFinance?.lender ?? extracted.providerName;
  if (!name) return r;
  const same = await db.utilityAccount.findMany({
    where: { property: { userId } },
    select: { id: true, providerName: true, serviceLabel: true, accountNumber: true, propertyId: true, property: { select: { address: true, nickname: true } } },
  });
  const candidates = same.filter(a => providersLookAlike(a.providerName, name)).slice(0, 15)
    .map(a => ({ utilityAccountId: a.id, label: [a.property.nickname || a.property.address, a.serviceLabel, a.accountNumber ? `••${a.accountNumber}` : null].filter(Boolean).join(' · ') }));
  return candidates.length ? { ...r, candidates } : r;
}

/**
 * The rule every match must pass: a bill whose account number ends in
 * different digits from the account's is not that account's bill, however
 * alike the address and provider. Such a match is not filed; the accounts
 * whose numbers do end that way (or, failing that, the provider's accounts)
 * are offered instead. A policy matched by its policy number or a finance
 * loan by its terms is exempt: a renewal brings a new number.
 */
async function lastDigitsAgree(r: MatchResult, ex: ExtractedBillData, userId: string): Promise<MatchResult> {
  const tail = billTail(ex.accountNumber);
  if (!r.utilityAccountId || !tail || ['account_number', 'policy_number', 'premium_finance_terms'].includes(r.method) || ex.insurance?.policyNumber || ex.premiumFinance) return r;
  const accounts = await db.utilityAccount.findMany({
    where: { property: { userId } },
    select: { id: true, providerName: true, serviceLabel: true, accountNumber: true, accountNumberEnc: true, propertyId: true, property: { select: { address: true, nickname: true } } },
  });
  const chosen = accounts.find(a => a.id === r.utilityAccountId);
  if (!chosen || tailMatches(chosen, tail) !== false) return r;
  const ending = accounts.filter(a => tailMatches(a, tail) === true);
  const pool = ending.length ? ending : accounts.filter(a => providersLookAlike(a.providerName, ex.providerName ?? chosen.providerName));
  const one = ending.length === 1 ? ending[0] : null;
  return {
    confidence: one ? 'high' : 'low', method: one ? 'account_number_tail' : 'account_number_mismatch',
    utilityAccountId: one?.id ?? null, propertyId: one?.propertyId ?? null,
    propertyName: one ? one.property.nickname || one.property.address : null, providerName: one?.providerName ?? chosen.providerName,
    candidates: one ? undefined : pool.slice(0, 15).map(a => ({ utilityAccountId: a.id, label: [a.property.nickname || a.property.address, a.serviceLabel, a.accountNumber ? `••${a.accountNumber}` : null].filter(Boolean).join(' · ') })),
  };
}

/**
 * The backup match, for a document whose account number is missing (a
 * finance agreement, a portal screenshot, a notice) or not on file. Each
 * rule below identifies one account on its own; a rule that points at more
 * than one is not used.
 *  1. its policy number is on an insurance policy on file;
 *  2. the last four of its account number, with the same provider;
 *  3. the same statement is already on file — same provider, issue date and amount;
 *  4. it is a scheduled installment on file — same provider, due date and amount.
 */
async function matchByFigures(ex: ExtractedBillData, accounts: AccountRow[]): Promise<MatchResult | null> {
  const hit = (id: string, method: string): MatchResult | null => {
    const a = accounts.find(x => x.id === id);
    return a ? { confidence: 'high', method, utilityAccountId: a.id, propertyId: a.propertyId, propertyName: a.property.nickname || a.property.address, providerName: a.providerName } : null;
  };
  const unique = (ids: string[]) => { const u = [...new Set(ids)]; return u.length === 1 ? u[0] : null; };
  const ids = accounts.map(a => a.id);
  const norm = (v: string) => v.replace(/[^a-z0-9]/gi, '').toUpperCase();

  // 1. Policy number.
  const pol = ex.insurance?.policyNumber ? norm(ex.insurance.policyNumber) : '';
  if (pol.length >= 5) {
    const policies = await db.insurancePolicy.findMany({ where: { utilityAccountId: { in: ids }, policyNumber: { not: null } }, select: { utilityAccountId: true, policyNumber: true } });
    const one = unique(policies.filter(p => { const x = norm(p.policyNumber!); return x === pol || (x.length >= 6 && (x.includes(pol) || pol.includes(x))); }).map(p => p.utilityAccountId!));
    if (one) return hit(one, 'policy_number');
  }

  const provider = ex.premiumFinance?.lender ?? ex.providerName;
  const sameProvider = provider ? accounts.filter(a => providersLookAlike(a.providerName, provider)) : [];
  if (!sameProvider.length) return null;

  // 2. Last four digits of the account number.
  const last4 = ex.accountNumber ? ex.accountNumber.replace(/\D/g, '').slice(-4) : '';
  if (last4.length === 4) {
    const one = unique(sameProvider.filter(a => a.accountNumber && a.accountNumber.replace(/\D/g, '').slice(-4) === last4).map(a => a.id));
    if (one) return hit(one, 'account_last4');
  }

  const amount = ex.amountDue ?? ex.statedTotalDue ?? ex.insurance?.installment ?? null;
  const pids = sameProvider.map(a => a.id);
  // 3. The same statement already on file (a re-import, or a copy from another source).
  if (ex.statementDate && amount != null) {
    const d = new Date(ex.statementDate);
    const rows = await db.statement.findMany({
      where: { utilityAccountId: { in: pids }, statementDate: { gte: new Date(d.getTime() - 86400000), lte: new Date(d.getTime() + 86400000) }, amountDue: { gte: amount - 0.01, lte: amount + 0.01 } },
      select: { utilityAccountId: true },
    });
    const one = unique(rows.map(r => r.utilityAccountId));
    if (one) return hit(one, 'same_statement_on_file');
  }
  // 4. A scheduled installment on file with this due date and amount.
  if (ex.dueDate && amount != null) {
    const d = new Date(ex.dueDate);
    const rows = await db.statement.findMany({
      where: { utilityAccountId: { in: pids }, isScheduled: true, dueDate: { gte: new Date(d.getTime() - 3 * 86400000), lte: new Date(d.getTime() + 3 * 86400000) }, amountDue: { gte: amount - 0.02, lte: amount + 0.02 } },
      select: { utilityAccountId: true },
    });
    const one = unique(rows.map(r => r.utilityAccountId));
    if (one) return hit(one, 'scheduled_installment');
  }
  return null;
}

async function matchByNumberAndAddress(
  extracted: ExtractedBillData,
  userId: string,
): Promise<MatchResult> {
  const accounts = await db.utilityAccount.findMany({
    where: { property: { userId } },
    include: { property: { select: { address: true, nickname: true } } },
  }) as AccountRow[];

  const noMatch: MatchResult = {
    confidence: 'none', method: 'no_match',
    utilityAccountId: null, propertyId: null,
    propertyName: null, providerName: null,
  };

  // ── 1. Account number match (strongest signal) ────────────────────────────
  if (extracted.accountNumber) {
    const normExtracted = normalizeAcct(extracted.accountNumber);
    for (const acct of accounts) {
      if (!acct.accountNumberEnc) continue;
      try {
        const stored = normalizeAcct(decrypt(acct.accountNumberEnc));
        // Substring either way, because bills print the number with varying
        // prefixes and check digits — but only when the shorter side is long
        // enough to identify an account. Without the floor a short stored
        // value matches half the portfolio.
        const shorter = stored.length <= normExtracted.length ? stored : normExtracted;
        const longer = shorter === stored ? normExtracted : stored;
        if (stored === normExtracted || (shorter.length >= 6 && longer.includes(shorter))) {
          return {
            confidence: 'high',
            method: 'account_number',
            utilityAccountId: acct.id,
            propertyId: acct.propertyId,
            propertyName: acct.property.nickname || acct.property.address,
            providerName: acct.providerName,
          };
        }
      } catch { /* decryption failed, skip */ }
    }
  }

  // ── 1a. A masked number ("*******4321", "XXXX-4321") ─────────────────────
  // Many statements print only the last digits. The asterisks never match a
  // stored number, so the bill fell through to address + provider, which
  // filed a statement for ****4321 to the same company's other account at
  // the same address, ****8765. The visible tail identifies the account when
  // exactly one account ends with it.
  const tail = billTail(extracted.accountNumber);
  // Only the last digits are printed: masked ("*******4321", "XXXXX8765"),
  // or a short number on its own ("Account Ending: 2468"). A bare 2468 was
  // not treated as a tail, so an SDG&E email fell through to a
  // weaker rule and was filed to the 1200 Elm Grove Ln account.
  const onlyTail = /[*•●]|x{2,}|ending/i.test(extracted.accountNumber ?? '') || (extracted.accountNumber ?? '').replace(/\D/g, '').length <= 6;
  if (tail && onlyTail) {
    const hits = accounts.filter(a => tailMatches(a, tail) === true);
    const pick = hits.length > 1 ? hits.filter(a => providersLookAlike(a.providerName, extracted.providerName ?? '')) : hits;
    if (pick.length === 1) {
      const acct = pick[0];
      return {
        confidence: 'high', method: 'account_number_masked',
        utilityAccountId: acct.id, propertyId: acct.propertyId,
        propertyName: acct.property.nickname || acct.property.address, providerName: acct.providerName,
      };
    }
  }

  // ── 1b. Premium finance agreement with no loan number ────────────────────
  // The signed agreement prints only a quote number; the loan number comes
  // later. Its terms identify the loan just as well: the same payment, first
  // due date and amounts as a loan already on file (from the portal or the
  // acceptance notice). The borrower's address on it is a mailing address,
  // not the insured property, so the address rule below must not run.
  const pf = extracted.premiumFinance;
  if (pf && !(pf.loanNumber || extracted.accountNumber)) {
    const near = (a: unknown, b: number | null | undefined) => a != null && b != null && Math.abs(Number(a) - b) <= 0.02;
    const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    const loans = await db.loan.findMany({
      where: { userId, utilityAccountId: { not: null } },
      select: { utilityAccountId: true, monthlyPayment: true, originalAmount: true, downPayment: true, dueDay: true, originationDate: true },
    });
    const scored = loans.map(l => {
      let score = 0;
      if (near(l.monthlyPayment, pf.payment)) score += 3;
      if (near(l.originalAmount, pf.totalPremiums)) score += 2;
      if (near(l.downPayment, pf.downPayment)) score += 2;
      if (pf.effectiveDate && day(l.originationDate) === pf.effectiveDate) score += 2;
      if (pf.firstDueDate && l.dueDay === Number(pf.firstDueDate.slice(8, 10))) score += 1;
      return { id: l.utilityAccountId!, score };
    }).filter(x => x.score >= 5).sort((a, b) => b.score - a.score);
    if (scored.length && (scored.length === 1 || scored[0].score > scored[1].score)) {
      const acct = accounts.find(a => a.id === scored[0].id);
      if (acct) {
        return {
          confidence: 'high', method: 'premium_finance_terms',
          utilityAccountId: acct.id, propertyId: acct.propertyId,
          propertyName: acct.property.nickname || acct.property.address, providerName: acct.providerName,
        };
      }
    }
    // No loan on file matches: offer every account with this lender to choose from.
    const sameLender = accounts.filter(a => providersLookAlike(a.providerName, pf.lender ?? extracted.providerName ?? ''));
    if (sameLender.length) {
      return {
        confidence: 'low', method: 'premium_finance_lender',
        utilityAccountId: sameLender.length === 1 ? sameLender[0].id : null,
        propertyId: sameLender[0].propertyId,
        propertyName: sameLender[0].property.nickname || sameLender[0].property.address,
        providerName: sameLender[0].providerName,
        candidates: sameLender.map(a => ({ utilityAccountId: a.id, label: [a.property.nickname || a.property.address, a.serviceLabel, a.accountNumber].filter(Boolean).join(' · ') })),
      };
    }
    return noMatch;
  }

  // ── 1c. No account number to go on: the document's other identifiers ────
  const byFigures = await matchByFigures(extracted, accounts);
  if (byFigures) return byFigures;

  // ── 2. Service address + provider name ────────────────────────────────────
  if (extracted.serviceAddress) {
    const addrMatches: AccountRow[] = [];
    for (const acct of accounts) {
      if (addressMatch(extracted.serviceAddress, acct.property.address)) {
        addrMatches.push(acct);
      }
    }

    if (addrMatches.length > 0) {
      // Also try to match provider name
      if (extracted.providerName) {
        // Shared matcher rather than substring: an account stored as
        // "San Diego Gas & Electric" has to match a bill saying "SDGE".
        // An account whose number ends differently from the bill's is not the
        // bill's, however alike the address and provider.
        const withProvider = addrMatches.filter(a =>
          providersLookAlike(a.providerName, extracted.providerName!)
          && !(tail && tailMatches(a, tail) === false)
        );
        if (withProvider.length === 1) {
          const acct = withProvider[0];
          return {
            confidence: 'high',
            method: 'address_and_provider',
            utilityAccountId: acct.id,
            propertyId: acct.propertyId,
            propertyName: acct.property.nickname || acct.property.address,
            providerName: acct.providerName,
          };
        }
        if (withProvider.length > 1) {
          // Two SDG&E accounts at one address — a main meter and a unit —
          // and the bill's account number matched neither on file. Picking
          // the first sent every bill for the property to the same account,
          // where it overwrote the other account's statement for the same
          // period. Nothing here can tell them apart; the reviewer can.
          const first = withProvider[0];
          return {
            confidence: 'low',
            method: 'address_and_provider_ambiguous',
            utilityAccountId: null,
            propertyId: first.propertyId,
            propertyName: first.property.nickname || first.property.address,
            providerName: first.providerName,
            candidates: withProvider.map(a => ({
              utilityAccountId: a.id,
              label: [a.serviceLabel, a.accountNumber].filter(Boolean).join(' · ') || a.providerName,
            })),
          };
        }
      }

      // Address match only
      if (addrMatches.length === 1) {
        const acct = addrMatches[0];
        return {
          confidence: 'medium',
          method: 'address_only',
          utilityAccountId: acct.id,
          propertyId: acct.propertyId,
          propertyName: acct.property.nickname || acct.property.address,
          providerName: acct.providerName,
        };
      }

      // Multiple address matches — suggest first property but flag for review
      return {
        confidence: 'low',
        method: 'address_multiple',
        utilityAccountId: null,
        propertyId: addrMatches[0].propertyId,
        propertyName: addrMatches[0].property.nickname || addrMatches[0].property.address,
        providerName: extracted.providerName,
      };
    }

    // The bill names a service address and none of the properties are it.
    // That is positive evidence this bill belongs somewhere else, so stop
    // here rather than falling through to the provider-only rule below.
    //
    // Falling through is what moved a whole account's history: with one IID
    // account on file, an IID bill for a different property matched it as
    // "the only IID account", and importing overwrote that account's
    // statements month by month. A wrong guess here silently destroys data,
    // so an unrecognised address must ask rather than assume.
    return {
      ...noMatch,
      method: 'address_not_recognised',
      providerName: extracted.providerName,
    };
  }

  // ── 3. Provider name only (single account for this provider) ──────────────
  if (extracted.providerName) {
    const providerMatches = accounts.filter(a =>
      providersLookAlike(a.providerName, extracted.providerName!)
    );
    if (providerMatches.length === 1) {
      const acct = providerMatches[0];
      // Suggest the property, but leave the account unset. "You have exactly
      // one account with this provider" is not evidence the bill belongs to
      // it — it is equally consistent with a second property you have not
      // added an account for yet. The reviewer confirms; the importer does
      // not decide.
      return {
        confidence: 'low',
        method: 'provider_only',
        utilityAccountId: null,
        propertyId: acct.propertyId,
        propertyName: acct.property.nickname || acct.property.address,
        providerName: acct.providerName,
      };
    }
  }

  // ── 4. Property exists but has no accounts yet ────────────────────────────
  // Check all properties by address — catches the case where a property was
  // added manually but no utility accounts have been set up for it yet.
  if (extracted.serviceAddress) {
    const allProperties = await db.property.findMany({
      where: { userId },
      select: { id: true, address: true, nickname: true },
    });
    for (const prop of allProperties) {
      if (addressMatch(extracted.serviceAddress, prop.address)) {
        return {
          confidence: 'medium',
          method: 'property_exists_no_account',
          utilityAccountId: null,
          propertyId: prop.id,
          propertyName: prop.nickname || prop.address,
          providerName: extracted.providerName,
        };
      }
    }
  }

  return noMatch;
}

/**
 * Repairs a billing period whose year was misread.
 *
 * Bills print the period without a year — "SERVICE PERIOD: 11/19 - 12/19"
 * means Nov 19 to Dec 19 — and an extractor sometimes takes those trailing
 * digits as a year, filing a January 2026 bill under December 2019. The
 * period's month and day are read reliably; it is only the invented year that
 * is wrong, so the repair keeps month and day and takes the year from the
 * bill's own issue date.
 *
 * Only a period ending implausibly far in the PAST is touched. A period
 * ending after the issue date is left alone: insurance premiums and other
 * bills issued in advance legitimately cover time that has not happened yet.
 */
export function repairMisreadPeriodYear(ex: ExtractedBillData): void {
  if (!ex.statementDate || !ex.billingPeriodEnd) return;
  const issued = new Date(ex.statementDate);
  const end = new Date(ex.billingPeriodEnd);
  if (isNaN(issued.getTime()) || isNaN(end.getTime())) return;

  const DAY = 24 * 60 * 60 * 1000;
  // Within 370 days is plausible even for an annual account; beyond that no
  // provider bills, and the gap can only be a misread year.
  if (issued.getTime() - end.getTime() <= 370 * DAY) return;

  const anchor = (d: Date): Date => {
    const sameYear = new Date(Date.UTC(issued.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    // The period ends on or shortly before the bill that reports it, so a
    // date landing after the issue date belongs to the previous year.
    return sameYear.getTime() > issued.getTime() + 5 * DAY
      ? new Date(Date.UTC(issued.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate()))
      : sameYear;
  };

  const fixedEnd = anchor(end);
  ex.billingPeriodEnd = fixedEnd.toISOString().slice(0, 10);

  if (ex.billingPeriodStart) {
    const start = new Date(ex.billingPeriodStart);
    if (!isNaN(start.getTime())) {
      let fixedStart = anchor(start);
      // A cycle that crosses New Year starts the year before it ends.
      if (fixedStart.getTime() > fixedEnd.getTime()) {
        fixedStart = new Date(Date.UTC(fixedStart.getUTCFullYear() - 1, fixedStart.getUTCMonth(), fixedStart.getUTCDate()));
      }
      ex.billingPeriodStart = fixedStart.toISOString().slice(0, 10);
    }
  }

  console.warn(
    `[PDFImport] repaired misread billing period year: now covers ` +
    `${ex.billingPeriodStart ?? '?'} → ${ex.billingPeriodEnd} (issued ${ex.statementDate})`
  );
}

/**
 * Copies a payment-plan installment out of the charge breakdown when the
 * extractor did not fill the dedicated field.
 *
 * A City of Brawley bill itemises "Payment Plan 195.27" among its lines. That
 * installment repays months that were not paid, not this month's service, and
 * operating cost can only exclude it if paymentPlanAmount is set — a plan
 * that exists only as a breakdown line is invisible to the split. The bill
 * has already said which line it is; this just reads it.
 */
/**
 * A late fee is a small number printed next to a big one. Waste Management
 * writes "a late fee will be assessed on balances unpaid after 12/05 …
 * Total Due $870.53", and the figure nearest the words "late fee" is the
 * bill, not the fee — so an account's fee history showed $870.53, $487.28
 * and $367.75 in months where the real fee was a few dollars or nothing.
 *
 * The bill's own itemisation is the authority when it has one: a line the
 * bill itself calls a late fee or penalty is the fee. Failing that, a fee
 * that matches the bill's total, its current charges, its carried balance
 * or its overall balance is that figure misread, and one larger than the
 * charges it was supposedly added to is not a fee either.
 */
/**
 * This period's charges cannot exceed what the bill asks for. Regex reads
 * "current charges" off whatever number sits nearest the words — on a
 * Fallbrook water bill that was 1,204.31 against a 72.65 bill, and the fees
 * summary then reported a month of water at sixteen times the bill. When
 * the figure is larger than the amount due plus anything carried in, it is
 * not the charges; the amount due less any fee is the honest fallback.
 */
export function sanitiseCurrentCharges(ex: ExtractedBillData): void {
  if (ex.currentCharges == null || ex.amountDue == null) return;
  if (ex.currentCharges < 0 || ex.amountDue < 0) return;   // credit memos keep their signs
  const ceiling = ex.amountDue + Math.max(ex.previousBalance ?? 0, 0) + 0.01;
  if (ex.currentCharges > ceiling) {
    ex.currentCharges = Number(Math.max(ex.amountDue - (ex.lateFee ?? 0), 0).toFixed(2));
  }
}

/**
 * SoCalGas, Oct 2026: Amount of Last Bill 13.55 − Payment Received 09/18
 * 32.13 + Current Charges 53.63 = 35.05, where the current charges hold
 * "OTHER CHARGES & CREDITS: Pending Payment 32.13". The last bill had
 * already credited that payment while it was pending; it posts again here
 * and the pending credit is taken back, so it counts once. The line is not
 * a charge of this period (the gas was 21.50) and the payment is not a
 * credit carried in (13.55 was past due): read as printed, the bill showed
 * a $53.63 charge and an $18.58 credit. Taken out of both, when the bill
 * still adds up to its total.
 */
export function takeOutPendingPayment(ex: ExtractedBillData): void {
  const lines = ex.chargeBreakdown as Record<string, number> | null | undefined;
  if (!lines) return;
  const key = Object.keys(lines).find(k => /^\s*(pending payment|payment pending)\b/i.test(k) && Number(lines[k]) > 0);
  if (!key) return;
  const amt = Number(lines[key]);
  const r2 = (n: number) => Number(n.toFixed(2));
  // The text reader takes the total as amountDue and the last bill as carried:
  // 13.55 + (53.63 − 32.13) = 35.05.
  const total = ex.statedTotalDue;
  if (total != null && ex.amountDue != null && Math.abs(ex.amountDue - total) < 0.01 && ex.currentCharges != null && ex.previousBalance != null
      && Math.abs(ex.previousBalance + ex.currentCharges - amt - total) < 0.01) {
    delete lines[key];
    ex.currentCharges = r2(ex.currentCharges - amt);
    ex.amountDue = ex.currentCharges;
    return;
  }
  const charge = ex.amountDue;
  if (charge == null || charge - amt < -0.005) return;
  const carried = ex.previousBalance ?? (ex.statedTotalDue != null ? ex.statedTotalDue - charge : null);
  if (carried == null) return;
  // The bill must add up before and after: carried + charge = total.
  if (ex.statedTotalDue != null && Math.abs(carried + charge - ex.statedTotalDue) > 0.01) return;
  delete lines[key];
  ex.amountDue = r2(charge - amt);
  if (ex.currentCharges != null && ex.currentCharges - amt >= -0.005) ex.currentCharges = r2(ex.currentCharges - amt);
  ex.previousBalance = r2(carried + amt);
}

/**
 * Republic Services prints, e.g.: Past Due on 03/20/26 600.00 · Payments/
 * Adjustments 35.00 · Current Invoice Charges 400.00 · Total Amount Due
 * 1,035.00, where the Payments/Adjustments table lists "03/20/26 Unreferenced
 * Memo $35.00 / Re: Service Interrupt". The memo is a charge put on the
 * account that month, outside the invoice's own charge list. Read as an
 * adjustment it was added to the past due (635.00), and the bill showed no
 * service-interrupt fee. It is a charge of this bill: a line on its charge
 * list, in its amount, and out of the carried balance. Payments in the same
 * table (negative) still come off the past due. Only when the summary adds
 * up to the bill's total.
 */
export function applyAdjustmentChargesFromText(ex: ExtractedBillData, text: string): void {
  if (!text || !/payments\s*\/\s*adjustments/i.test(text)) return;
  const money = (s: string) => {
    const n = parseFloat(s.replace(/[^\d.]/g, ''));
    return Number.isFinite(n) ? (/-|\(|CR/i.test(s) ? -n : n) : null;
  };
  const AMT = '(-?\\(?\\$?\\s?-?[\\d,]+\\.\\d{2}\\)?(?:\\s*CR)?)';
  const pick = (re: RegExp) => { const m = text.match(re); return m ? money(m[1]) : null; };
  const pastDue = pick(new RegExp(`past\\s+due\\s+on\\s+\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}[ \\t]+${AMT}`, 'i'));
  const adjusted = pick(new RegExp(`payments\\s*\\/\\s*adjustments[ \\t]+${AMT}`, 'i'));
  const current = pick(new RegExp(`current\\s+invoice\\s+charges[ \\t]+${AMT}`, 'i'));
  const total = ex.statedTotalDue ?? pick(new RegExp(`total\\s+amount\\s+due[ \\t]+${AMT}`, 'i'));
  if (pastDue == null || adjusted == null || current == null || total == null) return;
  if (Math.abs(pastDue + adjusted + current - total) > 0.01) return;

  // The table's rows: a date, what it was, the amount; a "Re:" line under a
  // memo names it.
  const lines = text.split('\n').map(l => l.replace(/\s+/g, ' ').trim());
  const start = lines.findIndex(l => /^payments\s*\/\s*adjustments$/i.test(l));
  if (start < 0) return;
  const charges: { name: string; amount: number }[] = [];
  for (let i = start + 1; i < lines.length && i < start + 30; i++) {
    if (/^current\s+invoice\s+charges/i.test(lines[i])) break;
    const m = lines[i].match(new RegExp(`^(\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}) (.*?[A-Za-z].*?) ${AMT}$`));
    if (!m) continue;
    const amount = money(m[3]);
    if (amount == null || amount <= 0 || /payment|\bpmt\b|autopay|credit|refund|revers|waive/i.test(m[2])) continue;
    const re = lines[i + 1]?.match(/^re:\s*(.+)$/i);
    charges.push({ name: (re ? re[1] : m[2]).trim(), amount });
  }
  const added = Number(charges.reduce((t, c) => t + c.amount, 0).toFixed(2));
  if (!(added > 0)) return;

  const r2 = (n: number) => Number(n.toFixed(2));
  const breakdown = { ...((ex.chargeBreakdown ?? {}) as Record<string, number>) };
  if (!Object.keys(breakdown).length) breakdown['Current invoice charges'] = current;
  for (const c of charges) {
    // Already itemised by the reader ("Unreferenced Memo Re: Service Interrupt").
    const word = c.name.toLowerCase();
    const listed = Object.keys(breakdown).find(k => (k.toLowerCase().includes(word) || /memo/i.test(k)) && Math.abs(Number(breakdown[k]) - c.amount) < 0.01);
    if (listed) delete breakdown[listed];
    const name = /fee|charge/i.test(c.name) ? c.name : `${c.name} charge`;
    breakdown[name] = r2((breakdown[name] ?? 0) + c.amount);
  }
  ex.chargeBreakdown = breakdown;
  ex.currentCharges = r2(current + added);
  ex.amountDue = ex.currentCharges;
  const carried = r2(pastDue + adjusted - added);
  ex.previousBalance = Math.abs(carried) < 0.005 ? null : carried;
  ex.statedTotalDue = total;
}

/**
 * The figure a statement row stores as the bill (amountDue): this period's
 * charges — with an arrangement's installment when the bill charged one
 * inside it. SDG&E, Oct 2026: Current Charges 1,005.07 (all deferred to the
 * true-up) plus the 252.00 agreement installment = 1,257.07, of which 252.00
 * is due. Storing the current charges alone dropped the installment, and
 * the row said a 753.07 credit had been applied instead.
 */
export function periodChargeOf(ex: ExtractedBillData): number | null {
  const plan = ex.paymentPlanAmount ?? 0;
  if (plan > 0 && ex.amountDue != null && ex.currentCharges != null && Math.abs(ex.amountDue - (ex.currentCharges + plan)) < 0.01) return ex.amountDue;
  return ex.currentCharges ?? ex.amountDue ?? null;
}

/**
 * A bill that prints its own arithmetic as labels — City of Oceanside:
 * "BALANCE FORWARD $741.13 · TOTAL CURRENT CHARGES $379.37 · Total Due
 * $1,120.50" — is read by those figures. The late payment penalty is printed
 * just above BALANCE FORWARD, beside the period's charges, and was read into
 * this bill's charge ($403.63) instead of the carried balance; the total
 * still added up, so nothing caught it, and every payment then looked as if
 * it matched nothing. Only when the three printed figures agree with each
 * other (forward + current = total) are they taken.
 */
/**
 * A federal student-loan statement (CRI, and servicers on the same template)
 * prints its own payment arithmetic: Regular Monthly Payment Amount $50.00 ·
 * Amount Already Paid for This Month −$12.56 · Past Due Amount + $24.88 ·
 * Current Amount Due $62.32. Read naively the month read $50 + $24.88 =
 * $74.88, ignoring the part of an earlier payment that had already covered
 * it, and the past due was then counted again on the next bill. This bill's
 * own charge is the monthly payment less what was already paid toward it;
 * what it carries is the past due; the total is Current Amount Due — taken
 * only when the three add up. The due date and the loan's current balance
 * are taken as printed.
 */
export function applyStudentLoanFromText(text: string, ex: ExtractedBillData): void {
  // The text layer may run a label straight into its amount ("Current Balance$3,719.43").
  const amt = (re: RegExp) => { const m = re.exec(text); return m ? Number(m[1].replace(/,/g, '')) : null; };
  const monthly = amt(/Regular\s+Monthly\s+Payment\s+Amount\s*\$\s*([\d,]+\.\d{2})/i);
  const already = amt(/Amount\s+Already\s+Paid\s+for\s+This\s+Month\s*-?\s*\$\s*([\d,]+\.\d{2})/i) ?? 0;
  const pastDue = amt(/Past\s+Due\s+Amount\s*\(if\s+applicable\)\s*\+?\s*\$\s*([\d,]+\.\d{2})/i) ?? 0;
  if (monthly == null) return;
  const charge = Number(Math.max(0, monthly - already).toFixed(2));
  // Current Amount Due is printed more than once (the summary, the coupon): any that adds up.
  const currents = [...text.matchAll(/Current\s+Amount\s+Due\s*\$\s*([\d,]+\.\d{2})/gi)].map(m => Number(m[1].replace(/,/g, '')));
  const current = currents.find(c => Math.abs(charge + pastDue - c) <= 0.01);
  if (current == null) return;
  ex.amountDue = charge;
  ex.currentCharges = charge;
  ex.previousBalance = pastDue > 0 ? pastDue : null;
  ex.statedTotalDue = current;
  const balance = amt(/Current\s+Balance\s*\$\s*([\d,]+\.\d{2})/i);
  if (balance != null) ex.totalAccountBalance = balance;
  const due = /Current\s+Statement\s+Due\s+Date\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/i.exec(text);
  if (due) ex.dueDate = `${due[3]}-${due[1].padStart(2, '0')}-${due[2].padStart(2, '0')}`;
  // "Last Payment (Effective 9/16/2026) $200.00" is reprinted on every
  // statement until the next payment: read as "payments received" it was
  // logged again under each new bill. As a dated payment it is matched to
  // the one already on file. No line printed: nothing was received.
  const last = /Last\s+Payment\s*\(\s*Effective\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s*\)\s*\$\s*([\d,]+\.\d{2})/i.exec(text);
  if (last) {
    const date = `${last[3]}-${last[1].padStart(2, '0')}-${last[2].padStart(2, '0')}`;
    ex.ledgerPayments = [{ date, amount: Number(last[4].replace(/,/g, '')), description: `Last payment (effective ${last[1]}/${last[2]}/${last[3]})` }];
    ex.paymentsReceived = null;
  } else {
    ex.paymentsReceived = 0;
  }
}

/**
 * A summary box of "PREVIOUS BALANCE / PAYMENT RECEIVED / TOTAL CURRENT CHARGES / TOTAL AMOUNT DUE"
 * with "DUE BY" (City of Imperial). The text reader took the water line alone for the charge, the
 * whole total for a two-month bill's charge with nothing carried, and the shut-off day ("TURN OFF
 * DAY FOR CURRENT SERVICES IS 11/18/26") for the due date. Read from the box, and only when it adds
 * up: previous balance − payment received + current charges is a total the bill prints. The carried
 * balance is what is left of the previous balance after the payment, as everywhere else.
 */
export function applyPreviousBalanceBoxFromText(text: string, ex: ExtractedBillData): void {
  if (!/PREVIOUS\s+BALANCE/i.test(text) || !/PAYMENT\s+RECEIVED/i.test(text) || !/TOTAL\s+CURRENT\s+CHARGES/i.test(text)) return;
  const AMT = /(\(?)\$\s*(-?[\d,]+\.\d{2})\)?/;
  const after = (label: RegExp): number | null => {
    const m = label.exec(text);
    if (!m) return null;
    const a = AMT.exec(text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 60));
    if (!a) return null;
    const v = Number(a[2].replace(/,/g, ''));
    return a[1] ? -Math.abs(v) : v;
  };
  const prev = after(/PREVIOUS\s+BALANCE/i);
  const paidRaw = after(/PAYMENT\s+RECEIVED/i);
  const current = after(/TOTAL\s+CURRENT\s+CHARGES/i);
  if (prev == null || paidRaw == null || current == null) return;
  const paid = Math.abs(paidRaw);
  const total = Number((prev - paid + current).toFixed(2));
  const printed = new Set([...text.matchAll(/\$\s*(-?[\d,]+\.\d{2})/g)].map(n => Number(n[1].replace(/,/g, '')).toFixed(2)));
  if (!printed.has(total.toFixed(2))) return;
  const carried = Number((prev - paid).toFixed(2));
  ex.previousBalance = Math.abs(carried) < 0.005 ? null : carried;
  ex.paymentsReceived = paid;
  ex.currentCharges = current;
  ex.amountDue = current;
  ex.statedTotalDue = total;
  const due = /DUE\s+BY\s*[-:]?\s*(\d{1,2})\/(\d{1,2})\/(\d{2,4})/i.exec(text);
  if (due) {
    const y = due[3].length === 2 ? `20${due[3]}` : due[3];
    ex.dueDate = `${y}-${due[1].padStart(2, '0')}-${due[2].padStart(2, '0')}`;
  }
}

/**
 * A balance-forward invoice, read from its own table (page-ordered text): BALANCE FORWARD (or PREVIOUS
 * BALANCE) and its amount, the payments received since with their amounts, this period's service lines,
 * then "CURRENT CHARGES: <charges> <running balance>" — a waste hauler's invoice (EDCO), many small water
 * and sewer districts. What it carried in is the balance forward less the payments printed on it: a
 * hauler's invoice opens with "BALANCE FORWARD 210.50", "07 09 INTERNET C/C PAYMENT 210.50" and bills
 * 105.25 with 105.25 due, but read as a whole it went in as 105.25 carried and 210.50 due, and nothing
 * checked it. Taken only when the service lines add up to the current charges and forward − payments +
 * charges is the running balance on that line or a printed amount due.
 */
export function applyBalanceLedgerFromText(text: string, ex: ExtractedBillData): void {
  const lines = text.split('\n');
  const AMT = /(\(?)-?\$?\s?(\d{1,3}(?:,\d{3})*\.\d{2})\)?(\s?CR\b)?/g;
  const amountsIn = (s: string) => [...s.matchAll(AMT)].map(m => {
    const v = Number(m[2].replace(/,/g, ''));
    return m[1] || m[3] || /^-/.test(m[0].replace(/^\(/, '')) ? -v : v;
  });
  const FORWARD = /\b(?:BALANCE\s+FORWARD|PREVIOUS\s+BALANCE)\b:?/i;
  const CURRENT = /\b(?:TOTAL\s+)?CURRENT\s+CHARGES\b:?/i;
  const PAYMENT = /\b(?:PAYMENTS?|PYMT|PMT)\b/i;
  const NOT_PAYMENT = /\bDUE\b|LATE\s+PAY|PAYMENT\s+(?:PLAN|ARRANGEMENT|AGREEMENT)|RETURNED|\bNSF\b|REVERS/i;
  const f = lines.findIndex(l => FORWARD.test(l));
  if (f < 0) return;
  const forwardAmts = amountsIn(lines[f].slice(lines[f].search(FORWARD)));
  if (!forwardAmts.length) return;
  const forward = forwardAmts[forwardAmts.length - 1];
  const c = lines.findIndex((l, i) => i > f && i - f <= 25 && CURRENT.test(l));
  if (c < 0) return;
  const currentAmts = amountsIn(lines[c].slice(lines[c].search(CURRENT)));
  if (!currentAmts.length) return;
  const current = currentAmts[0];
  const running = currentAmts.length >= 2 ? currentAmts[currentAmts.length - 1] : null;
  let paid = 0, itemized = 0, items = 0;
  for (const l of lines.slice(f + 1, c)) {
    const amts = amountsIn(l);
    if (!amts.length) continue;
    if (PAYMENT.test(l) && !NOT_PAYMENT.test(l)) paid += Math.abs(amts[0]);
    else { itemized += amts[0]; items++; }
  }
  // The lines between are this period's charges and nothing else (no plan balance, no deferral).
  if (!items || Math.abs(itemized - current) > 0.01) return;
  const total = Number((forward - paid + current).toFixed(2));
  const printedDue = (() => {
    for (let i = 0; i < lines.length; i++) {
      if (!/\b(?:TOTAL\s+AMOUNT\s+DUE|AMOUNT\s+DUE|TOTAL\s+DUE|BALANCE\s+DUE|AMOUNT\s+NOW\s+DUE|PLEASE\s+PAY)\b/i.test(lines[i])) continue;
      if (lines.slice(i, i + 3).some(l => amountsIn(l).some(v => Math.abs(v - total) < 0.01))) return true;
    }
    return false;
  })();
  if (!(running != null && Math.abs(running - total) < 0.01) && !printedDue) return;
  const carried = Number((forward - paid).toFixed(2));
  ex.previousBalance = Math.abs(carried) < 0.005 ? null : carried;
  ex.paymentsReceived = paid > 0 ? Number(paid.toFixed(2)) : null;
  ex.currentCharges = current;
  ex.amountDue = current;
  ex.statedTotalDue = total;
}

/**
 * IID (Imperial Irrigation District) electric bills: "Invoice Date", "Contract Account", the meter
 * line's service dates, "Previous Balance / Payments Received by …, Thank You. 60.00CR / Total
 * Current Charges Due by 07/20/2026 30.00 / Account Balance $30.00" and the stub's PB / CUR / DUE.
 * The text reader took "Service Dates Days Usage" for the account number, the service start for
 * the due date and the previous balance for the charge, so a folder of IID bills read free matched
 * no account. Read from those lines, only when previous balance − payments + current charges is the
 * account balance the bill prints.
 */
export function applyIidFromText(text: string, ex: ExtractedBillData): void {
  if (!/iid\.com|Imperial\s+Irrigation/i.test(text)) return;
  const acct = /Contract\s+Account:?\s+(\d{6,12})/i.exec(text);
  const due = /Total\s+Current\s+Charges\s+Due\s+by\s+(\d{2})\/(\d{2})\/(\d{4})\s+\$?([\d,]+\.\d{2})/i.exec(text);
  if (!acct || !due) return;
  const num = (s: string) => Number(s.replace(/,/g, ''));
  const signed = (m: RegExpExecArray | null, i = 1) => (m ? (m[i + 1] ? -num(m[i]) : num(m[i])) : null);
  const prev = signed(/Previous\s+Balance\s+\$?(-?[\d,]+\.\d{2})(CR)?/i.exec(text));
  const paidM = /Payments\s+Received\s+by\s+[\d/]+\s*,?\s*Thank\s+You\.?\s+([\d,]+\.\d{2})(CR)?/i.exec(text);
  const paid = paidM ? num(paidM[1]) : 0;
  const balance = signed(/Account\s+Balance\s+\$?(-?[\d,]+\.\d{2})(CR)?/i.exec(text));
  const current = num(due[4]);
  if (prev == null || balance == null) return;
  const carried = Number((prev - paid).toFixed(2));
  if (Math.abs(carried + current - balance) > 0.01) return;
  const iso = (m: string, d: string, y: string) => `${y}-${m}-${d}`;
  ex.accountNumber = acct[1];
  const inv = /Invoice\s+Date:?\s+(\d{2})\/(\d{2})\/(\d{4})/i.exec(text);
  if (inv) ex.statementDate = iso(inv[1], inv[2], inv[3]);
  const svc = /(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2})\/(\d{2})\/(\d{4})\s+\d{1,3}\s+-?[\d,]+(?:\.\d+)?/.exec(text.slice(Math.max(0, text.search(/Service\s+Dates/i))));
  if (svc) { ex.billingPeriodStart = iso(svc[1], svc[2], svc[3]); ex.billingPeriodEnd = iso(svc[4], svc[5], svc[6]); }
  ex.dueDate = iso(due[1], due[2], due[3]);
  ex.currentCharges = current;
  ex.amountDue = current;
  ex.previousBalance = Math.abs(carried) < 0.005 ? null : carried;
  ex.paymentsReceived = paid;
  ex.statedTotalDue = balance;
  // The text reader's "provider" was the meter line ("IID-1B4B-… 05/29/2026 …").
  if (!/^\s*(IID|Imperial\s+Irrigation\s+District)\s*$/i.test(ex.providerName ?? '')) ex.providerName = 'IID';
}

export function applyBalanceForwardFromText(text: string, ex: ExtractedBillData): void {
  // Every printed occurrence of each label, and the amounts around it: the text layer puts an
  // amount before its label as often as after it ("$741.13BALANCE FORWARD", "TOTAL CURRENT
  // CHARGES$379.37"). Ranked: the amount right after the label first, then the one right
  // before it, then later ones; the best-ranked pair that adds up to a printed total is taken.
  const near = (label: RegExp) => {
    const out: { v: number; rank: number }[] = [];
    for (const m of text.matchAll(label)) {
      const at = m.index ?? 0;
      const after = text.slice(at + m[0].length, at + m[0].length + 90);
      [...after.matchAll(/\$\s*(-?[\d,]+\.\d{2})/g)].slice(0, 3)
        .forEach((n, k) => out.push({ v: Number(n[1].replace(/,/g, '')), rank: k === 0 ? 0 : k + 1 }));
      const before = /\$\s*(-?[\d,]+\.\d{2})\s*$/.exec(text.slice(Math.max(0, at - 20), at));
      if (before) out.push({ v: Number(before[1].replace(/,/g, '')), rank: 1 });
    }
    return out;
  };
  const currents = near(/TOTAL\s+CURRENT\s+CHARGES/gi);
  const forwards = near(/BALANCE\s+FORWARD/gi);
  // The total is printed in several places (the summary box, the stub), often away from its
  // label in the text layer: any amount the bill prints that is forward + current will do.
  const printed = new Set([...text.matchAll(/\$\s*(-?[\d,]+\.\d{2})/g)].map(n => Number(n[1].replace(/,/g, '')).toFixed(2)));
  let hit: [number, number, number] | null = null, best = Infinity;
  for (const c of currents) for (const f of forwards) {
    const t = Number((f.v + c.v).toFixed(2));
    if (c.rank + f.rank < best && printed.has(t.toFixed(2))) { best = c.rank + f.rank; hit = [f.v, c.v, t]; }
  }
  if (!hit) return;
  const [forward, current, total] = hit;
  ex.currentCharges = current;
  ex.amountDue = current;
  ex.previousBalance = forward;
  ex.statedTotalDue = total;
}

/**
 * Make the figures agree with the bill's own arithmetic.
 *
 * An SDG&E bill under a pay agreement reads: Previous Balance 1,936.25 ·
 * Payment Received .00 · Remaining Pay Agreement Balance −1,849.03 · Current
 * Charges +281.01 · Total Amount Due 368.23 · Total Account Balance 2,217.26,
 * with an 88.04 installment billed each cycle. Read naively, the 1,849.03
 * became "past due" and the 0.82 credit and the installment vanished, so
 * Sollux said 2,130.04 was owed when the bill asked for 368.23.
 *
 * The identity that holds on every bill is: what is asked for now = this
 * period's charges (installment included) + whatever was carried in (a
 * credit when negative). So when the bill states its total, the carried
 * balance is derived from it rather than read off a line that may include
 * deferred money; and a stated installment joins this period's charges.
 */
export function reconcileWithStatedTotal(ex: ExtractedBillData): void {
  takeOutPendingPayment(ex);
  const total = ex.statedTotalDue;
  if (total == null) return;
  const plan = ex.paymentPlan;
  const installment = plan?.installment ?? ex.paymentPlanAmount ?? null;
  // On a net-metering account part of the charge is deferred to the true-up:
  // what the bill asks for now is charge − deferred + carried.
  const deferred = ex.netMetering?.deferred ?? 0;

  if (plan && plan.remaining != null) {
    plan.remaining = Math.abs(plan.remaining);
    // A plan whose bill is nothing but the installment — Eternal Hills'
    // pre-need plan: Payment Plan Amount Due 913.95 + Amount Past Due
    // 5,483.70 = Total Payment Due 6,397.65. The charge IS the installment;
    // adding the installment to it again made 1,827.90 and left the carried
    // balance one installment short on every bill (#190).
    if (installment != null && ex.previousBalance != null
        && Math.abs(ex.previousBalance + installment - deferred - total) < 0.01
        && (ex.currentCharges == null || Math.abs(ex.currentCharges - installment) < 0.01)) {
      ex.currentCharges = installment;
      ex.amountDue = installment;
      ex.paymentPlanAmount = installment;
      if (ex.totalAccountBalance == null) ex.totalAccountBalance = Number((total + plan.remaining + (ex.netMetering?.ytdBalance ?? 0)).toFixed(2));
      return;
    }
    // Under an arrangement: charges = current + installment; carried = total − (charges − deferred).
    const current = ex.currentCharges ?? (ex.amountDue != null && installment != null && ex.amountDue > installment ? ex.amountDue - installment : ex.amountDue);
    if (current != null) {
      ex.currentCharges = Number(current.toFixed(2));
      ex.amountDue = Number((current + (installment ?? 0)).toFixed(2));
      ex.paymentPlanAmount = installment;
      ex.previousBalance = Number((total - (ex.amountDue - deferred)).toFixed(2));
      if (ex.totalAccountBalance == null) ex.totalAccountBalance = Number((total + plan.remaining + (ex.netMetering?.ytdBalance ?? 0)).toFixed(2));
    }
    return;
  }

  // A statement with a stated total but no period charge — an insurance
  // installment bill, where nothing reads as a "charge" — still asks for a
  // figure. What it asks for, less anything it says was carried in, is
  // this period's charge; leaving it empty made the bill unpayable.
  if (ex.amountDue == null) {
    const carried = ex.previousBalance ?? 0;
    const derived = Number((total - carried).toFixed(2));
    ex.amountDue = ex.currentCharges ?? (derived !== 0 || carried === 0 ? derived : null);
    if (ex.amountDue != null && ex.previousBalance == null && Math.abs(total - ex.amountDue) > 0.01) {
      ex.previousBalance = Number((total - ex.amountDue).toFixed(2));
    }
    return;
  }

  // An arrangement's installment billed inside this bill, with no plan box to
  // say so: SDG&E's newer summary prints AGREEMENT AMOUNT 88.04 + CURRENT
  // CHARGES 360.90 (+ the past-due balance 368.23) = TOTAL AMOUNT DUE 817.17.
  // The installment is part of what this bill charges — the plan branch above
  // does the same — so a reading of the current charges alone (360.90) left
  // the row at 729.13, short by the installment.
  if (installment != null && installment > 0 && ex.amountDue != null) {
    const charge = ex.currentCharges ?? ex.amountDue;
    const carried = ex.previousBalance ?? 0;
    if (Math.abs(charge + installment + carried - deferred - total) < 0.01 && Math.abs(ex.amountDue - (charge + installment)) > 0.01) {
      ex.currentCharges = Number(charge.toFixed(2));
      ex.amountDue = Number((charge + installment).toFixed(2));
      ex.paymentPlanAmount = installment;
      return;
    }
    // Carried balance not read: what the total does not explain beyond charge + installment.
    if (ex.previousBalance == null && Math.abs(ex.amountDue - charge) < 0.01 && total - (charge + installment - deferred) > 0.01) {
      ex.currentCharges = Number(charge.toFixed(2));
      ex.amountDue = Number((charge + installment).toFixed(2));
      ex.paymentPlanAmount = installment;
      ex.previousBalance = Number((total - (ex.amountDue - deferred)).toFixed(2));
      return;
    }
  }

  // No arrangement: the carried balance is what the total does not explain.
  // Only fill a gap or repair a contradiction; a consistent bill is left alone.
  if (ex.amountDue != null) {
    // The text path reads the grand total as amountDue. When the bill's own
    // carried balance and its current charges add up to that total, the
    // charge is the period's charge — not the total. SDG&E: Previous
    // Balance 993.81 + (511.12 − 560.48 deferred) = 944.45.
    if (ex.currentCharges != null && ex.previousBalance != null
        && Math.abs(ex.amountDue - total) < 0.01
        && Math.abs((ex.previousBalance + ex.currentCharges - deferred) - total) < 0.01) {
      ex.amountDue = ex.currentCharges;
      return;
    }
    // Westlake: PAST DUE 722.49 + CURRENT AMOUNT DUE 722.49 + UNPAID LATE
    // CHARGES 36.12 = TOTAL AMOUNT DUE 1,481.10. The period's charge
    // includes the late fee added to it.
    const fee = ex.lateFee ?? 0;
    if (ex.currentCharges != null && ex.previousBalance != null && fee > 0
        && Math.abs(ex.amountDue - total) < 0.01
        && Math.abs((ex.previousBalance + ex.currentCharges + fee - deferred) - total) < 0.01) {
      ex.amountDue = Number((ex.currentCharges + fee).toFixed(2));
      ex.currentCharges = ex.amountDue;
      return;
    }
    // The same bill read with the period's charge before its late fee:
    // carried + charge + fee is the total, so the fee belongs to the charge.
    if (ex.currentCharges != null && ex.previousBalance != null && fee > 0
        && Math.abs(ex.currentCharges - ex.amountDue) < 0.01
        && Math.abs((ex.previousBalance + ex.currentCharges + fee - deferred) - total) < 0.01) {
      ex.amountDue = Number((ex.currentCharges + fee).toFixed(2));
    }
    // The period's charge is stored from currentCharges; one that leaves the
    // late fee out would understate what the bill asks for — when the bill's
    // own total says the fee is part of it.
    if (ex.currentCharges != null && fee > 0 && Math.abs(ex.amountDue - (ex.currentCharges + fee)) < 0.01
        && Math.abs((ex.previousBalance ?? 0) + ex.amountDue - deferred - total) < 0.01) {
      ex.currentCharges = ex.amountDue;
    }
    const payableCharge = ex.amountDue - deferred;
    const derived = Number((total - payableCharge).toFixed(2));
    const stated = ex.previousBalance;
    if (stated == null || Math.abs((stated + payableCharge) - total) > 0.01) {
      // A stated previous balance that does not add up is usually the gross
      // figure before a payment the bill also lists; the derived one is net.
      ex.previousBalance = Math.abs(derived) < 0.005 ? null : derived;
    }
  }
}

/**
 * Keep the account's payment plan in step with what its newest bill says.
 * SDG&E restates the arrangement on every bill — original amount, what is
 * left, how many installments remain — so there is nothing to type in and
 * nothing to fall out of date. Only the newest bill may write it; an older
 * bill imported later must not roll the plan backwards.
 */
export async function syncPaymentPlanFromBill(utilityAccountId: string, ex: ExtractedBillData): Promise<void> {
  const plan = ex.paymentPlan;
  if (!plan || plan.remaining == null) return;
  const billDate = ex.statementDate ? new Date(ex.statementDate) : new Date();
  const newer = await db.statement.findFirst({
    where: { utilityAccountId, statementDate: { gt: billDate }, isDownPayment: false },
    select: { id: true },
  });
  if (newer) return;
  // A plan marked cancelled is not switched back on by a bill from before the cancellation (read again, or late);
  // a bill after it that prints an arrangement is a new one.
  const current = await db.paymentPlan.findUnique({ where: { utilityAccountId }, select: { status: true, cancelledAt: true } });
  if (current?.status === 'CANCELLED' && current.cancelledAt && billDate <= current.cancelledAt) return;
  const installment = plan.installment ?? ex.paymentPlanAmount ?? 0;
  const original = plan.original ?? plan.remaining;
  const parts: string[] = [];
  if (plan.agreementNumber) parts.push(`Agreement ${plan.agreementNumber}`);
  if (plan.installmentsRemaining != null && plan.installmentsTotal != null) parts.push(`${plan.installmentsRemaining} of ${plan.installmentsTotal} installments left`);
  parts.push('from the bill');
  const data = {
    totalAmount: original,
    monthlyAmount: installment,
    remainingBalance: plan.remaining,
    startDate: plan.began ? new Date(plan.began) : billDate,
    endDate: plan.installmentsRemaining != null
      ? new Date(billDate.getFullYear(), billDate.getMonth() + plan.installmentsRemaining, billDate.getDate())
      : null,
    description: parts.join(' · '),
    status: plan.remaining <= 0.005 ? 'COMPLETED' as const : 'ACTIVE' as const,
    cancelledAt: null, cancelledBy: null, cancelReason: null,
  };
  await db.paymentPlan.upsert({
    where: { utilityAccountId },
    create: { utilityAccountId, ...data },
    update: data,
  });
}

/**
 * How often an installment is paid: from the schedule's spacing when there
 * are several, else from the term when there is one payment for the whole
 * of it. A single $5,069.67 payment on a 12-month policy is annual, not
 * "monthly" as every installment used to be labelled.
 */
function cadenceOf(ins: NonNullable<ExtractedBillData['insurance']>, start: Date | null, end: Date | null): 'MONTHLY' | 'SEMI_ANNUAL' | 'ANNUAL' {
  const sched = (ins.paymentSchedule ?? []).map(p => new Date(p.date).getTime()).sort((a, b) => a - b);
  if (sched.length >= 2) {
    const gaps = sched.slice(1).map((t, i) => (t - sched[i]!) / 86400000);
    const typical = gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)]!;
    return typical <= 45 ? 'MONTHLY' : typical <= 200 ? 'SEMI_ANNUAL' : 'ANNUAL';
  }
  const termDays = start && end ? (end.getTime() - start.getTime()) / 86400000 : null;
  if (sched.length === 1 || (ins.installmentsRemaining ?? 0) <= 1) {
    return termDays != null && termDays <= 200 ? 'SEMI_ANNUAL' : 'ANNUAL';
  }
  return 'MONTHLY';
}

/**
 * Keep the account's insurance policy in step with what its billing
 * statements say. A carrier's billing account outlives any one policy: the
 * April statement bills the last installment of policy …5550001001
 * (09/09/25–09/09/26) and the August one the first of …5550001002
 * (09/09/26–09/09/27), posted as a "Renewal" of 2,198.00. When the newest
 * statement names a policy the account is not linked to, the old policy is
 * closed at its coverage end and kept as history, and the new one is
 * created and linked with its term, premium and installment. The same
 * policy re-billed merely refreshes those figures.
 */
export async function syncInsurancePolicyFromBill(utilityAccountId: string, ex: ExtractedBillData): Promise<void> {
  const ins = ex.insurance;
  const account = await db.utilityAccount.findUnique({
    where: { id: utilityAccountId },
    select: { id: true, propertyId: true, providerName: true, category: true, insurancePolicy: { select: { id: true, policyNumber: true, effectiveDate: true, expirationDate: true, premiumAmount: true } } },
  });
  if (!account || account.category !== 'INSURANCE') return;
  const billDate = ex.statementDate ? new Date(ex.statementDate) : new Date();
  const newer = await db.statement.findFirst({ where: { utilityAccountId, statementDate: { gt: billDate }, isDownPayment: false }, select: { id: true } });
  if (newer) {
    // An older bill of the current term still knows what the term costs:
    // only the renewal bill prints "Renewal $5,323.00", and a later bill
    // read before that line was understood left the running balance
    // ($4,879.42) standing as the premium. The term premium does not change
    // within a term, so the older bill may correct it.
    const cur = account.insurancePolicy;
    const start = ins?.coverageStart ? new Date(ins.coverageStart) : null;
    if (ins?.termPremium != null && cur?.effectiveDate && start && Math.abs(cur.effectiveDate.getTime() - start.getTime()) < 45 * 86400000) {
      await db.insurancePolicy.update({ where: { id: cur.id }, data: { termPremium: ins.termPremium } });
    }
    return;
  }

  if (!ins || (!ins.policyNumber && !ins.coverageStart)) {
    // A plain premium bill (Blue Shield's monthly dental/health invoice) names
    // no policy number or term. It still says what one payment is and how
    // long it covers, which is all the policy card needs; fill a premium the
    // policy doesn't yet have rather than leaving "$0.00 / annual".
    const current = account.insurancePolicy;
    if (!current || Number(current.premiumAmount) !== 0) return;
    const charge = ex.currentCharges ?? ex.amountDue;
    if (charge == null || charge <= 0) return;
    const s = ex.billingPeriodStart ? new Date(ex.billingPeriodStart) : null;
    const e = ex.billingPeriodEnd ? new Date(ex.billingPeriodEnd) : null;
    const days = s && e ? (e.getTime() - s.getTime()) / 86400000 : null;
    const premiumFrequency = days == null || days <= 45 ? 'MONTHLY' : days <= 200 ? 'SEMI_ANNUAL' : 'ANNUAL';
    await db.insurancePolicy.update({ where: { id: current.id }, data: { premiumAmount: charge, premiumFrequency } });
    return;
  }

  // Carriers' policy numbers are read with drifting letters ("ACP BP01" vs
  // "ACP EP01"); the digits are the identity. The billing account number is
  // never a policy number, and a policy needs a coverage term to be one.
  const norm = (v: string | null | undefined) => (v ?? '').replace(/[^0-9]/g, '');
  const acctDigits = (ex.accountNumber ?? '').replace(/[^0-9]/g, '');
  if (ins.policyNumber && acctDigits && norm(ins.policyNumber) === acctDigits && !ins.policyNumberExplicit) ins.policyNumber = null;
  if (!ins.coverageStart) return;
  const start = ins.coverageStart ? new Date(ins.coverageStart) : null;
  const end = ins.coverageEnd ? new Date(ins.coverageEnd) : null;
  const perInstallment = ins.installment != null ? ins.installment + (ins.serviceCharge ?? 0) : null;
  const figures = {
    ...(ins.policyNumber ? { policyNumber: ins.policyNumber } : {}),
    ...(start ? { effectiveDate: start } : {}),
    ...(end ? { expirationDate: end } : {}),
    ...(ins.termPremium != null ? { termPremium: ins.termPremium } : {}),
    ...(perInstallment != null ? { premiumAmount: perInstallment, premiumFrequency: cadenceOf(ins, start, end) }
      // Paid in full (by the lender from escrow, or up front): one premium a term.
      : ins.payInFull != null ? { premiumAmount: ins.payInFull, premiumFrequency: 'ANNUAL' as const } : {}),
    ...(ins.insuranceType ? { policyType: ins.insuranceType as any } : {}),
    isActive: true,
  };

  const current = account.insurancePolicy;
  const sameTerm = (eff: Date | null) => !!(start && eff && Math.abs(eff.getTime() - start.getTime()) < 45 * 86400000);
  const samePolicy = current && (
    (ins.policyNumber && current.policyNumber && norm(current.policyNumber) === norm(ins.policyNumber))
    || sameTerm(current.effectiveDate)
  );

  if (current && samePolicy) {
    await db.insurancePolicy.update({ where: { id: current.id }, data: figures });
    return;
  }

  // The policy may already exist unlinked — an earlier statement of the same
  // term, or a renewal read twice with different letters. Reuse it rather
  // than minting another.
  const unlinked = await db.insurancePolicy.findMany({ where: { propertyId: account.propertyId, utilityAccountId: null } });
  const twin = unlinked.find(p => (ins.policyNumber && p.policyNumber && norm(p.policyNumber) === norm(ins.policyNumber)) || sameTerm(p.effectiveDate)) ?? null;
  // Only a genuinely later term is a renewal; an older statement of a prior
  // term must not push the current policy aside.
  const isLater = !current?.effectiveDate || (start != null && start.getTime() > current.effectiveDate.getTime() + 45 * 86400000);
  if (current && !isLater) {
    if (twin) await db.insurancePolicy.update({ where: { id: twin.id }, data: { ...figures, isActive: false } });
    return;
  }
  if (current && !samePolicy) {
    // A different policy on the same billing account: the old one has run its
    // term. Close it where its own coverage ended (or where the new one
    // begins), keep it as history, and free the account link for the new one.
    const closedOn = current.expirationDate ?? start ?? billDate;
    await db.insurancePolicy.update({
      where: { id: current.id },
      data: {
        isActive: false, expirationDate: closedOn, utilityAccountId: null,
        notes: `Renewed onto ${ins.policyNumber ?? 'a new policy'}${ins.renewedOn ? ` on ${ins.renewedOn}` : ''} (from the billing statement)`,
      },
    });
  }
  if (twin) {
    await db.insurancePolicy.update({ where: { id: twin.id }, data: { ...figures, utilityAccountId: account.id, carrier: account.providerName } });
    return;
  }
  await db.insurancePolicy.create({
    data: {
      propertyId: account.propertyId,
      utilityAccountId: account.id,
      carrier: account.providerName,
      policyType: (ins.insuranceType as any) ?? 'PROPERTY',
      premiumAmount: perInstallment ?? ins.termPremium ?? 0,
      premiumFrequency: perInstallment != null ? cadenceOf(ins, start, end) : 'ANNUAL',
      ...figures,
      notes: `Created from the ${ex.statementDate ?? ''} billing statement${ins.installmentsRemaining != null ? ` · ${ins.installmentsRemaining} installments remaining` : ''}`,
    },
  });
}

/** A premium finance agreement's own number, which is never a policy's: the loan's last 4 or "#7654321" in its notes. */
function financeNumber(loan: { accountLast4: string | null; notes: string | null } | null): { last4: string | null; whole: string | null } {
  if (!loan) return { last4: null, whole: null };
  const whole = loan.notes?.match(/agreement\s*#\s*([A-Z0-9-]+)/i)?.[1]?.replace(/[^0-9A-Z]/gi, '') ?? null;
  return { last4: loan.accountLast4 ?? whole?.slice(-4) ?? null, whole };
}
const sameFinanceNumber = (policyNumber: string | null | undefined, f: { last4: string | null; whole: string | null }) => {
  const n = (policyNumber ?? '').replace(/[^0-9A-Z]/gi, '');
  return !!n && (n === f.whole || (!!f.last4 && /^\d+$/.test(n) && n.endsWith(f.last4) && n.length <= 10));
};

/**
 * The policy a premium finance agreement pays for, filled from the agreement:
 * the term it was made for, the premium financed and the down payment — and a
 * policy number that is the agreement's own taken off. An insurance account set
 * up from the finance company's papers took the agreement's number as the
 * policy's and showed "Coverage — – —, $0.00 / annual".
 */
export async function fillPolicyFromFinance(utilityAccountId: string): Promise<void> {
  const [loan, policy] = await Promise.all([
    db.loan.findUnique({ where: { utilityAccountId }, select: { loanType: true, accountLast4: true, notes: true, originationDate: true, maturityDate: true, originalAmount: true, downPayment: true, monthlyPayment: true } }),
    db.insurancePolicy.findUnique({ where: { utilityAccountId }, select: { id: true, policyNumber: true, effectiveDate: true, expirationDate: true, termPremium: true, downPayment: true, premiumAmount: true } }),
  ]);
  if (!loan || loan.loanType !== 'INSTALLMENT_PLAN' || !policy) return;
  const data: Prisma.InsurancePolicyUpdateInput = {};
  if (sameFinanceNumber(policy.policyNumber, financeNumber(loan))) data.policyNumber = null;
  // Only a policy with no term of its own takes the agreement's: a term read
  // off the policy's documents is the better record.
  if (!policy.effectiveDate && loan.originationDate) {
    data.effectiveDate = loan.originationDate;
    data.expirationDate = new Date(Date.UTC(loan.originationDate.getUTCFullYear() + 1, loan.originationDate.getUTCMonth(), loan.originationDate.getUTCDate()));
    if (policy.termPremium == null && loan.originalAmount != null) data.termPremium = loan.originalAmount;
    if (policy.downPayment == null && loan.downPayment != null) data.downPayment = loan.downPayment;
    data.notes = 'Term and premium from the premium finance agreement that pays it';
  }
  if (Object.keys(data).length) await db.insurancePolicy.update({ where: { id: policy.id }, data });
}

/**
 * A policy document (declarations, a renewal offer, a broker's signed
 * proposal) onto the policy it describes — its number, term, carrier, the
 * premium part by part with the agency's fee, every limit, the deductible and
 * the document itself, so the property's Documents tab lists it with the
 * policy. A document for an earlier term than the account's current policy is
 * kept as that account's history; one for a later term is the renewal, and
 * the current one becomes history. Returns the policy's id.
 */
export async function syncPolicyFromDocument(utilityAccountId: string, ex: ExtractedBillData, docKey: string | null): Promise<string | null> {
  const ins = ex.insurance;
  if (!ins) return null;
  const account = await db.utilityAccount.findUnique({
    where: { id: utilityAccountId },
    select: { id: true, propertyId: true, providerName: true, category: true, insurancePolicy: { select: { id: true, policyNumber: true, effectiveDate: true, premiumAmount: true } } },
  });
  if (!account || account.category !== 'INSURANCE') return null;
  const loan = await db.loan.findUnique({ where: { utilityAccountId }, select: { loanType: true, accountLast4: true, notes: true, originationDate: true } });
  const fin = loan?.loanType === 'INSTALLMENT_PLAN' ? financeNumber(loan) : { last4: null, whole: null };
  const norm = (v: string | null | undefined) => (v ?? '').replace(/[^0-9]/g, '');
  const policyNumber = ins.policyNumber && !sameFinanceNumber(ins.policyNumber, fin) ? ins.policyNumber : null;
  const start = ins.coverageStart ? new Date(ins.coverageStart) : null;
  const end = ins.coverageEnd ? new Date(ins.coverageEnd) : null;
  const cost = termCost(ins);
  const limits = (ins.coverageLimits ?? []).filter(l => l.amount > 0);
  const occurrence = limits.find(l => /occurrence|liability/i.test(l.label))?.amount ?? null;
  const dwelling = limits.find(l => /dwelling|building/i.test(l.label))?.amount ?? null;
  const perInstallment = ins.installment != null ? ins.installment + (ins.serviceCharge ?? 0) : null;
  const figures = {
    ...(policyNumber ? { policyNumber } : {}),
    ...(start ? { effectiveDate: start } : {}),
    ...(end ? { expirationDate: end } : {}),
    ...(cost != null ? { termPremium: cost } : {}),
    ...(ins.agencyFee != null ? { agencyFee: ins.agencyFee } : {}),
    ...(ins.premiumLines?.length ? { premiumLinesJson: ins.premiumLines as Prisma.InputJsonValue } : {}),
    ...(limits.length ? { coverageJson: limits as Prisma.InputJsonValue } : {}),
    ...(occurrence ? { liabilityLimit: occurrence } : {}),
    ...(dwelling ? { dwellingLimit: dwelling } : {}),
    ...(ins.deductible != null ? { deductible: ins.deductible } : {}),
    ...(ins.insuranceType ? { policyType: ins.insuranceType as any } : {}),
    ...(ins.carrier ? { carrier: ins.carrier } : {}),
    ...(docKey ? { documentUrl: docKey } : {}),
    ...(perInstallment != null ? { premiumAmount: perInstallment, premiumFrequency: cadenceOf(ins, start, end) } : {}),
    accountRef: account.id,
  };
  const current = account.insurancePolicy;
  const sameTerm = (eff: Date | null) => !!(start && eff && Math.abs(eff.getTime() - start.getTime()) < 45 * 86400000);
  const sameNumber = (n: string | null) => !!(policyNumber && n && norm(n).length >= 4 && norm(n) === norm(policyNumber));
  // A premium-finance agreement made for a later term means this one is past.
  const financedLater = !!(start && loan?.loanType === 'INSTALLMENT_PLAN' && loan.originationDate && loan.originationDate.getTime() > start.getTime() + 45 * 86400000);
  const placeholder = current && !current.effectiveDate;
  const paidOnce = (premium: unknown) => perInstallment == null && cost != null && Number(premium ?? 0) === 0 ? { premiumAmount: cost, premiumFrequency: 'ANNUAL' as const } : {};

  // The account's own policy: the same term, or one with no term yet (unless a later financed term is what it stands for).
  if (current && (sameTerm(current.effectiveDate) || (!current.effectiveDate && sameNumber(current.policyNumber)) || (placeholder && !financedLater))) {
    await db.insurancePolicy.update({ where: { id: current.id }, data: { ...figures, ...paidOnce(current.premiumAmount), isActive: true } });
    return current.id;
  }
  // Read before: this account's history, or a policy kept unlinked.
  const unlinked = await db.insurancePolicy.findMany({ where: { propertyId: account.propertyId, utilityAccountId: null }, select: { id: true, policyNumber: true, effectiveDate: true, accountRef: true, premiumAmount: true } });
  const twin = unlinked.find(p => sameTerm(p.effectiveDate) && (p.accountRef === account.id || sameNumber(p.policyNumber) || !p.accountRef)) ?? null;
  const later = !current || financedLater ? false : !current.effectiveDate || (start != null && start.getTime() > current.effectiveDate.getTime() + 45 * 86400000);
  const earlier = !!current && !later;
  if (earlier) {
    // An earlier term: kept as this account's history.
    if (twin) { await db.insurancePolicy.update({ where: { id: twin.id }, data: { ...figures, ...paidOnce(twin.premiumAmount), isActive: false } }); return twin.id; }
    const made = await db.insurancePolicy.create({
      data: {
        propertyId: account.propertyId, carrier: ins.carrier ?? account.providerName, policyType: (ins.insuranceType as any) ?? 'PROPERTY',
        premiumAmount: perInstallment ?? cost ?? 0, premiumFrequency: perInstallment != null ? cadenceOf(ins, start, end) : 'ANNUAL',
        ...figures, isActive: false, notes: `From the ${ex.statementDate ?? ''} policy document`,
      },
      select: { id: true },
    });
    return made.id;
  }
  if (current) {
    // A later term: the renewal. The current one becomes history.
    await db.insurancePolicy.update({ where: { id: current.id }, data: { isActive: false, utilityAccountId: null, accountRef: account.id, notes: `Renewed${policyNumber ? ` onto ${policyNumber}` : ''} (from the policy document)` } });
  }
  if (twin) {
    await db.insurancePolicy.update({ where: { id: twin.id }, data: { ...figures, ...paidOnce(twin.premiumAmount), utilityAccountId: account.id, isActive: true } });
    return twin.id;
  }
  const made = await db.insurancePolicy.create({
    data: {
      propertyId: account.propertyId, utilityAccountId: account.id, carrier: ins.carrier ?? account.providerName, policyType: (ins.insuranceType as any) ?? 'PROPERTY',
      premiumAmount: perInstallment ?? cost ?? 0, premiumFrequency: perInstallment != null ? cadenceOf(ins, start, end) : 'ANNUAL',
      ...figures, isActive: true, notes: `From the ${ex.statementDate ?? ''} policy document`,
    },
    select: { id: true },
  });
  return made.id;
}

/**
 * Read a multi-loan "Account Snapshot" from the statement text when the
 * model did not. The table has one column per loan ("Group AA  Group BB")
 * and one row per figure; pdf-parse keeps each row on its own line with the
 * columns' values in order. Only tables with two or more loans count.
 */
export function applyLoanGroupsFromText(ex: ExtractedBillData, text: string): void {
  if (ex.loanGroups && ex.loanGroups.length > 0) return;
  const header = text.match(/((?:\bGroup\s+[A-Z]{1,3}\b[ \t]*){2,})/);
  if (!header) return;
  const labels = Array.from(header[1].matchAll(/Group\s+([A-Z]{1,3})/g)).map(m => `Group ${m[1]}`);
  if (labels.length < 2) return;

  const rowValues = (label: RegExp, kind: 'money' | 'pct' | 'date' | 'text'): (string | null)[] => {
    const line = text.split(/\r?\n/).find(l => label.test(l));
    if (!line) return labels.map(() => null);
    const rest = line.replace(label, '');
    const pattern = kind === 'money' ? /-?\$?\s*[\d,]+\.\d{2}/g
      : kind === 'pct' ? /\d+(?:\.\d+)?\s*%/g
      : kind === 'date' ? /\d{1,2}\/\d{1,2}\/\d{2,4}/g
      : /DIRECT\s+(?:UNSUBSIDIZED|UNSUB|SUBSIDIZED|SUB|PLUS|CONSOLIDATION)\b|PARENT\s+PLUS|GRAD\s+PLUS|PERKINS|FFEL\S*|PRIVATE/gi;
    const found = Array.from(rest.matchAll(pattern)).map(m => m[0].trim());
    return labels.map((_, i) => found[i] ?? null);
  };
  const money = (s: string | null) => (s == null ? null : parseFloat(s.replace(/[$,\s]/g, '')));
  const pct = (s: string | null) => (s == null ? null : parseFloat(s.replace(/[%\s]/g, '')));
  const date = (s: string | null) => (s == null ? null : parseDate(s));

  const kinds = rowValues(/^\s*Loan\s+Type/i, 'text');
  const originals = rowValues(/^\s*Original\s+Principal\s+Amount/i, 'money');
  const outstanding = rowValues(/^\s*Outstanding\s+Principal\s+Balance[^$]*/i, 'money');
  const rates = rowValues(/^\s*Interest\s+Rate/i, 'pct');
  const payments = rowValues(/^\s*Regular\s+Monthly\s+Payment\s+Amount/i, 'money');
  const accrued = rowValues(/^\s*(?:Accrued|Estimated)\s+Interest\s+(?:Outstanding)?/i, 'money');
  const disbursed = rowValues(/^\s*First\s+Disbursement\s+Date/i, 'date');
  const payoff = rowValues(/^\s*Estimated\s+Payoff\s+Date/i, 'date');

  const groups = labels.map((label, i) => ({
    label,
    loanKind: kinds[i] ? kinds[i]!.replace(/\s+/g, ' ').toUpperCase() : null,
    originalPrincipal: money(originals[i] ?? null),
    outstandingPrincipal: money(outstanding[i] ?? null),
    interestRate: pct(rates[i] ?? null),
    monthlyPayment: money(payments[i] ?? null),
    accruedInterest: money(accrued[i] ?? null),
    disbursedOn: date(disbursed[i] ?? null),
    payoffDate: date(payoff[i] ?? null),
  }));
  if (groups.some(g => g.originalPrincipal != null || g.outstandingPrincipal != null)) ex.loanGroups = groups;
}

/**
 * Keep the account's linked loan in step with the individual loans its
 * statement lists. Each printed group becomes (or refreshes) a component,
 * matched by label; the parent loan's totals are recomputed from them. An
 * older statement never overwrites what a newer one has already set.
 */
export async function syncLoanComponentsFromBill(utilityAccountId: string, ex: ExtractedBillData): Promise<void> {
  // One loan's statement: its balance, rate and payment onto the loan the account is.
  if (ex.loanStatement) await (await import('./loanStatements')).syncLoanFromStatement(utilityAccountId, ex).catch(err => console.warn(`[LoanStatement] ${utilityAccountId}: ${err instanceof Error ? err.message : err}`));
  const groups = (ex.loanGroups ?? []).filter(g => g && g.label);
  if (groups.length === 0) return;
  const loan = await db.loan.findUnique({ where: { utilityAccountId }, select: { id: true, components: { select: { id: true, label: true, loanKind: true } } } });
  if (!loan) return;
  const billDate = ex.statementDate ? new Date(ex.statementDate) : new Date();
  const newer = await db.statement.findFirst({ where: { utilityAccountId, statementDate: { gt: billDate }, isDownPayment: false }, select: { id: true } });
  if (newer) return;

  const norm = (s: string | null | undefined) => (s ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  for (const [i, g] of groups.entries()) {
    const figures = {
      ...(g.loanKind ? { loanKind: g.loanKind } : {}),
      ...(g.originalPrincipal != null ? { originalAmount: g.originalPrincipal } : {}),
      ...(g.outstandingPrincipal != null ? { currentBalance: g.outstandingPrincipal } : {}),
      ...(g.interestRate != null ? { interestRate: g.interestRate } : {}),
      ...(g.monthlyPayment != null ? { monthlyPayment: g.monthlyPayment } : {}),
      ...(g.accruedInterest != null ? { accruedInterest: g.accruedInterest } : {}),
      ...(g.disbursedOn ? { originationDate: new Date(g.disbursedOn) } : {}),
      ...(g.payoffDate ? { maturityDate: new Date(g.payoffDate) } : {}),
    };
    const existing = loan.components.find(c => norm(c.label) === norm(g.label))
      ?? loan.components.find(c => g.loanKind && norm(c.loanKind) === norm(g.loanKind) && !groups.some(o => o !== g && norm(o.loanKind) === norm(c.loanKind)));
    if (existing) {
      await db.loanComponent.update({ where: { id: existing.id }, data: figures });
    } else {
      await db.loanComponent.create({ data: { loanId: loan.id, label: g.label, sortOrder: loan.components.length + i, ...figures } });
    }
  }
  await syncLoanFromComponents(loan.id);
}

// ── Insurance policy documents ───────────────────────────────────────────────
// Insurance arrives as more than bills: renewal offers, welcome letters,
// declarations pages, ID cards. They all say the same few things — which
// policy, what it covers, the term, the premium, and when each installment is
// taken — in different words. One reader for all of them, whatever the
// carrier or the kind of cover.

const INSURANCE_KIND_HINTS: [RegExp, NonNullable<NonNullable<ExtractedBillData['insurance']>['insuranceType']>][] = [
  [/\b(?:dental|orthodont)/i, 'DENTAL'],
  [/\bvision\b|\beyewear\b/i, 'VISION'],
  [/\b(?:health|medical)\s+(?:plan|insurance|coverage)|\bhmo\b|\bppo\b|blue\s*shield|kaiser|anthem|aetna|cigna|united\s*health/i, 'HEALTH'],
  [/\blife\s+insurance\b|\bterm\s+life\b|\bwhole\s+life\b|\bbeneficiar/i, 'LIFE'],
  [/business\s*owners?|\bBOP\b/i, 'BUSINESS'],
  [/\bumbrella\b/i, 'UMBRELLA'],
  [/\bflood\b/i, 'FLOOD'],
  [/\brenters?\b/i, 'RENTERS'],
  [/\bauto\b|\bvehicle|\bvin\b|\bdriver|\bcollision\b|\bcomprehensive\b/i, 'AUTO'],
  [/\bhomeowner|\bdwelling\b|\bhome\s+insurance|\bcondo\b|\blandlord\b|\bDP-?[13]\b|\bHO-?[3568]\b/i, 'PROPERTY'],
  [/\bgeneral\s+liability\b|\bliability\s+policy\b/i, 'LIABILITY'],
  [/business\s*owners?|\bcommercial\s+(?:package|property)\b|\bBOP\b|general\s*liability/i, 'BUSINESS'],
];

/** The kind of cover a document describes, from its wording. */
export function inferInsuranceType(text: string): NonNullable<NonNullable<ExtractedBillData['insurance']>['insuranceType']> | null {
  // The cover letter says what the policy is; a 26-page package's privacy
  // notice mentions "health insurance data" and made a landlord policy HEALTH.
  const head = text.slice(0, 4000);
  for (const [re, kind] of INSURANCE_KIND_HINTS) if (re.test(head)) return kind;
  for (const [re, kind] of INSURANCE_KIND_HINTS) if (re.test(text)) return kind;
  return null;
}

/** The insured property's address on an insurance document, when it
 *  names one apart from the policyholder's mailing address. */
function insuredLocationFromText(text: string): string | null {
  const m = text.match(/(?:property\s+at|described\s+location|residence\s+premises|insured\s+premises?(?:\s*\(s\))?|insured\s+location|location\s+of\s+(?:premises|property)|premises\s+insured|property\s+address)\s*[:\-]?\s*\n?\s*([0-9]{1,6}\s+[A-Z0-9][A-Za-z0-9 .'#-]{3,60}?(?:,?\s+[A-Z][A-Za-z .]{2,30})?,?\s+[A-Z]{2}\s+\d{5}(?:-\d{4})?)/i);
  return m ? m[1]!.replace(/\s+/g, ' ').trim() : null;
}

/**
 * Fill in the policy from the text when the model did not, or did only in
 * part — and recognise a document that describes the policy rather than
 * billing a period. A Progressive renewal offer reads "Policy Period: Sep 27,
 * 2026 - Mar 27, 2027 … 6-month policy premium excluding billing fees is
 * $2,752.28 … Automatic Payments Schedule … Sep 27, 2026 $467.21 …
 * installment fee of $4.00 in each payment".
 */
/**
 * The pay-in-full figure and the installment schedule a policy bill offers.
 * Bamboo prints "To pay premium in full: $4,479.72" beside a first
 * installment of $1,172.43 and a "Billing Schedule" of five dated amounts;
 * pdf-parse lists the schedule's dates and its amounts as separate columns,
 * and the amounts can come out in the reverse order of the dates, so they
 * are paired with the bill's own due date and amount as the anchor.
 */
export function applyPayInFullFromText(ex: ExtractedBillData, text: string): void {
  if (!ex.insurance) return;
  const ins = ex.insurance;
  const num = (v: string) => parseFloat(v.replace(/[$,\s]/g, ''));
  const full = text.match(/(?:to\s*pay\s*(?:(?:the\s*)?premium\s*)?in\s*full|pay[\s-]*in[\s-]*full(?:\s*amount)?|full[\s-]*pay(?:ment)?\s*amount|paid\s*in\s*full\s*amount)\s*:?[\s$]*([\d,]+\.\d{2})/i);
  if (full) ins.payInFull ??= num(full[1]!);
  const fee = text.match(/\$\s*([\d.]+)\s*installment\s*fee/i) ?? text.match(/installment\s*fee\s*of\s*\$\s*([\d.]+)/i);
  if (fee && ins.serviceCharge == null) ins.serviceCharge = num(fee[1]!);

  if (!ins.paymentSchedule?.length) {
    // The schedule block only: it ends where the payment stub or help text
    // begins, and the installment-fee sentence inside it is not a row.
    let block = text.match(/(?:billing|payment|installment)\s*schedule([\s\S]{0,900})/i)?.[1] ?? '';
    block = block.split(/need\s*help|bill\s*to\s*:|amount\s*due\s*:|to\s*pay\s*(?:premium\s*)?in\s*full|policy\s*number\s*:|if\s*paying\s*by\s*mail/i)[0]!;
    block = block.replace(/\$[\s\n]*[\d.]+[\s\n]*installment\s*fee/gi, ' ').replace(/[^.\n]*installment\s*fee[^.]*\.?/gi, ' ');
    // Dates of a schedule run forward; the first one out of order ends it.
    const allDates = Array.from(block.matchAll(/\b(\d{2}\/\d{2}\/\d{4})\b/g)).map(m => parseDate(m[1]!)).filter((d): d is string => !!d);
    const dates: string[] = [];
    for (const d of allDates) { if (dates.length && d <= dates[dates.length - 1]!) break; dates.push(d); }
    const amounts = Array.from(block.matchAll(/\$?\s*\n?\s*(\d{1,3}(?:,\d{3})*\.\d{2})\b/g)).map(m => num(m[1]!));
    if (dates.length >= 2 && amounts.length >= dates.length) {
      let amts = amounts.slice(0, dates.length);
      const anchor = ex.amountDue ?? ex.statedTotalDue;
      // The first installment is the one this bill asks for: its amount belongs with the earliest date.
      if (anchor != null && Math.abs(amts[0]! - anchor) > 0.01 && Math.abs(amts[amts.length - 1]! - anchor) <= 0.01) amts = [...amts].reverse();
      ins.paymentSchedule = dates.map((date, i) => ({ date, amount: amts[i]! }));
    }
  }
  const sched = ins.paymentSchedule ?? [];
  const total = Number(sched.reduce((t, p) => t + p.amount, 0).toFixed(2));
  if (ins.payInFull == null && sched.length >= 2) ins.payInFull = total;
  // The whole term is the pay-in-full figure; the "Premium" line of a first
  // installment's summary is not.
  if (ins.payInFull != null && (ins.termPremium == null || ins.termPremium < ins.payInFull * 0.9)) ins.termPremium = ins.payInFull;
  if (sched.length >= 3 && ins.installment == null) {
    const counts = new Map<number, number>();
    for (const p of sched.slice(1)) counts.set(p.amount, (counts.get(p.amount) ?? 0) + 1);
    ins.installment = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  }
}

/**
 * A policy bill on an account whose premium is paid in one go — the lender
 * pays it from escrow, or the account is set to bill once per term — is the
 * whole term's premium, due once. The installment schedule the carrier also
 * prints is an option nobody took: it does not become bills or a monthly
 * premium. The statement becomes the pay-in-full amount for the coverage
 * term, and the policy's premium the whole term, annually.
 */
export function settleInFull(ex: ExtractedBillData, account: { escrowLoanId?: string | null; billingCadence?: string | null }): boolean {
  const ins = ex.insurance;
  if (!ins || ex.documentKind === 'policy_document' || ex.documentKind === 'past_due_notice') return false;
  const inFull = !!account.escrowLoanId || ['TERM', 'ANNUAL', 'ONE_TIME'].includes(String(account.billingCadence ?? ''));
  const amount = ins.payInFull ?? (ins.paymentSchedule && ins.paymentSchedule.length >= 2 ? Number(ins.paymentSchedule.reduce((t, p) => t + p.amount, 0).toFixed(2)) : null);
  if (!inFull || amount == null || amount <= 0) return false;
  ins.payInFull = amount;
  ins.termPremium = amount;
  ins.installment = null; ins.serviceCharge = null; ins.installmentsRemaining = null;
  ins.paymentSchedule = [{ date: ex.dueDate ?? ins.coverageStart ?? ex.statementDate ?? '', amount }].filter(p => p.date);
  ex.amountDue = amount; ex.currentCharges = amount; ex.statedTotalDue = amount;
  ex.previousBalance = null; ex.paymentPlan = null; ex.paymentPlanAmount = null;
  ex.chargeBreakdown = { [account.escrowLoanId ? 'Term premium — paid in full by the lender (escrow)' : 'Term premium — paid in full']: amount };
  if (ins.coverageStart) { ex.billingPeriodStart = ins.coverageStart; ex.billingPeriodEnd = ins.coverageEnd ?? ex.billingPeriodEnd; }
  return true;
}

export function applyInsuranceFromText(ex: ExtractedBillData, text: string): void {
  // No word boundaries: pdf-parse renders some carriers' statements with the
  // spaces stripped ("PolicyCoverageperiodBalanceInstallment").
  const looksInsurance = /policy\s*(?:number|no\.?|#|period|type)|coverage\s*period|premium|underwritten\s*by|declarations?|insured\b|insuring\s*company|installment\s*schedule/i.test(text);
  if (!looksInsurance) return;
  const ins: NonNullable<ExtractedBillData['insurance']> = {
    policyNumber: null, coverageStart: null, coverageEnd: null, termPremium: null, installment: null,
    serviceCharge: null, installmentsRemaining: null, renewedOn: null,
    ...(ex.insurance ?? {}),
  };
  const money = (s: string) => parseFloat(s.replace(/[$,\s]/g, ''));

  ins.policyNumber ??= text.match(/policy\s*(?:number|no\.?|#)\s*[:\-]?\s*([A-Z0-9][A-Z0-9\- ]{5,24}?)(?=\s*(?:\n|underwritten|policy\s+period|$))/i)?.[1]?.trim() ?? null;
  // Safeco: "for the JUNE 6 2026 to JUNE 6 2027 policy term".
  const period = text.match(/(?:policy|coverage)\s*period\s*[:\-]?\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})\s*(?:-|–|to|through)\s*([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})/i)
    ?? text.match(/(?:renewal offer is\s+for the policy period|for the policy period)\s+([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})\s+through\s+([A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i)
    ?? text.match(/([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})\s+(?:to|through|-|–)\s+([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})\s+policy\s+term/i);
  if (period) { ins.coverageStart ??= parseDate(period[1]); ins.coverageEnd ??= parseDate(period[2]); }
  // The insured property, not the policyholder's mailing address: a Safeco
  // renewal is posted to the owner's home and insures "Property at: 206
  // ROBELINI DR", and the mailing address made a new property of the home.
  const insured = insuredLocationFromText(text);
  if (insured) ex.serviceAddress = insured;
  // A policy document that labels no insured location prints only where the
  // policyholder gets mail — Bamboo bills the 432 W D St policy to the
  // owner's home. That address is not the property, so it is not used: the
  // policy number and the carrier's accounts identify the account instead.
  else if (ins.policyNumber || period || ex.insurance?.policyNumber) ex.serviceAddress = null;
  ins.carrier ??= text.match(/underwritten\s+by\s*[:\-]?\s*([A-Z][A-Za-z&.,' ]{3,60}?)(?=\s*\n)/i)?.[1]?.trim() ?? null;
  ins.termPremium ??= (() => {
    const m = text.match(/(\d{1,2})-?\s*month\s+(?:policy\s+)?premium[^$\n]{0,60}\$\s*([\d,]+\.\d{2})/i)
      ?? text.match(/(?:total|term|policy)\s+premium[^$\n]{0,40}\$\s*([\d,]+\.\d{2})/i);
    return m ? money(m[m.length - 1]!) : null;
  })();
  // AmTrust's invoice: a policy row "WBP1234567 02 · Business Owners ·
  // 2/23/2026 · In Effect · Total Policy Cost · Total Billed To Date · Total
  // Paid To Date · Currently Due", then an "Installment Fee" row.
  {
    // pdf-parse joins the row: "2/23/2026In Effect$2,349.00$469.80…".
    const row = text.match(/(?<![A-Za-z])(In\s*Effect|Cancelled|Canceled|Pending|Expired|Active)\s*\$\s*([\d,]+\.\d{2})\s*\$\s*([\d,]+\.\d{2})\s*\$\s*([\d,]+\.\d{2})\s*\$\s*([\d,]+\.\d{2})(?:\s*installment\s*fee\s*\$\s*([\d,]+\.\d{2}))?/i);
    if (row && /total\s*policy\s*cost/i.test(text) && /total\s*billed\s*to\s*date/i.test(text)) {
      ins.policyCost = money(row[2]!); ins.billedToDate = money(row[3]!); ins.paidToDate = money(row[4]!); ins.currentlyDue = money(row[5]!);
      if (row[6]) ins.serviceCharge ??= money(row[6]!);
      ins.termPremium ??= ins.policyCost;
      if (/amtrust/i.test(text)) ex.providerName = 'AmTrust';
    }
    // The header labels come first and the values a block later.
    const eff = text.match(/policy\s*effective\s*date[\s\S]{0,1500}?(\d{1,2}\/\d{1,2}\/\d{4})/i);
    if (eff && !ins.coverageStart) ins.coverageStart = parseDate(eff[1]!);
  }
  ins.totalCost ??= (() => { const m = text.match(/\$\s*([\d,]+\.\d{2})\s*total\s+cost/i) ?? text.match(/total\s+cost[^$\n]{0,20}\$\s*([\d,]+\.\d{2})/i); return m ? money(m[1]!) : null; })();
  ins.serviceCharge ??= (() => {
    const m = text.match(/(?:installment|billing|service)\s*fee\s*of\s*\$\s*([\d,]+\.\d{2})/i)
      ?? text.match(/includes\s*a\s*\$\s*([\d,]+\.\d{2})\s*(?:installment|billing|service)\s*fee/i)
      ?? text.match(/\d{1,2}\/\d{1,2}\/\d{2,4}\s*\$\s*([\d,]+\.\d{2})\s*installment\s*fee/i);
    return m ? money(m[1]!) : null;
  })();
  ins.autoPay ??= /\bautomatic\s+payments?\b|\bauto-?pay\b|\bEFT\b|\bwill be (?:drafted|withdrawn|deducted)\b/i.test(text) ? true : null;
  ins.insuranceType ??= inferInsuranceType(text);

  if (!ins.paymentSchedule || ins.paymentSchedule.length === 0) {
    // Dated payment lines: "Sep 27, 2026 $467.21", "Oct 27, 2025 .......$408.80",
    // "10/27/2025 $408.80". Read from the schedule block when the document
    // has one, so "$467.21 on September 27, 2026 / $2,776.28 Total Cost" in
    // the prose above it is not taken for a second payment on that date.
    // The block ends at the fee footnote ("*Includes a $8.00 Installment
    // fee", "We included an installment fee") — not at a parenthetical
    // like "(Includes amount from current policy)" under the heading.
    // Only a schedule block counts. Without one, the dated amounts on a
    // bill are its due line, a late-fee line and a payment received — a
    // "schedule" read off those made the $10 late fee the regular installment.
    const block = text.match(/(?:automatic\s*)?payments?\s*schedule[\s\S]{0,2500}?(?=\*\s*includes|we\s*included|installment\s*fee|you\s*may\s*avoid|form\s+[A-Z0-9]+\s*\(|$)/i)?.[0]
      ?? text.match(/(?:installment\s*schedule|upcoming\s*bill\s*installments)[\s\S]{0,2500}?(?=\*\s*includes|installment\s*fee|you\s*may\s*avoid|important\s*messages|$)/i)?.[0]
      ?? '';
    // A leading minus is a payment received, not a payment to come. Dates
    // come before amounts ("Sep 27, 2026 $467.21") or after ("$283.34
    // 03/21/2026", Nationwide's schedule).
    const dateFirst = Array.from(block.matchAll(/([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4})\s*[.\s…:]*\$\s*([\d,]+\.\d{2})/g)).map(m => ({ d: m[1]!, a: m[2]! }));
    const amountFirst = Array.from(block.matchAll(/\$\s*([\d,]+\.\d{2})\s*(\d{1,2}\/\d{1,2}\/\d{4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})/g)).map(m => ({ d: m[2]!, a: m[1]! }));
    const lines = dateFirst.length >= 2 ? dateFirst : amountFirst;
    const seen = new Set<string>();
    const schedule = lines
      .map(m => ({ date: parseDate(m.d), amount: money(m.a) }))
      .filter((x): x is { date: string; amount: number } => !!x.date && x.amount > 0)
      .filter(x => ins.totalCost == null || Math.abs(x.amount - ins.totalCost) > 0.005)
      .filter(x => (seen.has(x.date) ? false : (seen.add(x.date), true)));
    // Keep only a run of at least two — a lone "date $amount" is a due line
    // on a bill, not a schedule.
    if (schedule.length >= 2) ins.paymentSchedule = schedule;
  }
  if (ins.installment == null && ins.paymentSchedule && ins.paymentSchedule.length) {
    // The regular installment is the amount most of the schedule repeats.
    // Schedule amounts include the per-payment fee; `installment` is kept
    // before the fee, as a billing statement's policy row prints it.
    const counts = new Map<number, number>();
    for (const p of ins.paymentSchedule) counts.set(p.amount, (counts.get(p.amount) ?? 0) + 1);
    const usual = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]![0];
    ins.installment = Number((usual - (ins.serviceCharge ?? 0)).toFixed(2));
  }
  if (ins.installmentsRemaining == null && ins.paymentSchedule) {
    const today = new Date().toISOString().slice(0, 10);
    ins.installmentsRemaining = ins.paymentSchedule.filter(p => p.date >= today).length || null;
  }
  const vehicles = Array.from(text.matchAll(/\b((?:19|20)\d{2}\s+[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z0-9-]+){1,4})\s+[A-HJ-NPR-Z0-9]{17}\b/g)).map(m => m[1]!.trim());
  if ((!ins.insuredItems || ins.insuredItems.length === 0) && vehicles.length) ins.insuredItems = [...new Set(vehicles)];

  // A policy number has letters and digits; "PolicyNumberPolicyType" (a
  // table header read with no spaces) and the billing account number are
  // not it. The policy table row reads "$2,137.50 03/20/26-03/20/27 $213.75
  // 57SBAAZ9S8E Active 12Pay", spaces or not.
  const acctDigits = (ex.accountNumber ?? '').replace(/\D/g, '');
  // At least three digits: "24-Hour" (from "Policy Number: / 24-Hour Claims:"
  // on a Safeco letter) is not a policy number.
  const wellFormed = (v: string | null | undefined) => !!v && v.length >= 6 && (v.match(/\d/g) ?? []).length >= 3 && !/^policy/i.test(v) && !/hour|claim|service/i.test(v);
  // Printed under its own label ("Policy Number: 912345678") it stands, even
  // when the carrier bills under the same number; found anywhere else, a
  // number that is the billing account's is not the policy's.
  // The first labelled value that is a number; a package prints the label
  // several times and the first may sit above a phone-line heading.
  const labelled = Array.from(text.matchAll(/policy\s*(?:number|no\.?|#)\s*[:\-]?\s*\n?\s*([A-Z0-9][A-Z0-9-]{5,20})(?![A-Za-z])/gi)).map(m => m[1]!).find(v => wellFormed(v)) ?? null;
  const plausible = (v: string | null | undefined) => wellFormed(v) && v!.replace(/\D/g, '') !== acctDigits;
  if (wellFormed(labelled)) {
    ins.policyNumber = labelled!;
    ins.policyNumberExplicit = true;
  } else if (!plausible(ins.policyNumber)) {
    const row = text.match(/\$[\d,]+\.\d{2}\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*\$[\d,]+\.\d{2}\s*([0-9A-Z]{7,16})\s*(?:Active|Past\s*Due|Cancel|Pending|Expired)/i);
    ins.policyNumber = row && plausible(row[3]) ? row[3]! : (plausible(ins.policyNumber) ? ins.policyNumber : null);
    if (row) { ins.coverageStart ??= parseDate(row[1]!); ins.coverageEnd ??= parseDate(row[2]!); }
  }
  {
    // Hartford: "$2,137.50 03/20/26-03/20/27 $213.75 57SBAAZ9S8E Active";
    // Nationwide / Safeco: "05/21/25- 05/21/26 $832.02 $277.34".
    const row = text.match(/\$[\d,]+\.\d{2}\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*\$[\d,]+\.\d{2}\s*[0-9A-Z]{7,16}\s*(?:Active|Past\s*Due|Cancel|Pending|Expired)/i)
      ?? text.match(/(\d{1,2}\/\d{1,2}\/\d{2,4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*\$\s*[\d,]+\.\d{2}\s*\$\s*[\d,]+\.\d{2}/);
    if (row) { ins.coverageStart ??= parseDate(row[1]!); ins.coverageEnd ??= parseDate(row[2]!); }
  }

  // An installment bill on a policy billed in equal payments (The Hartford's
  // "12Pay"): "Minimum Due" is what this bill asks for, "Balance" is what is
  // left of the policy — owed over the term, not now. Read with no spaces
  // ("MinimumDue", "PayTheMinimumByTheDueDate") as pdf-parse renders it.
  // The same three figures under different words:
  //   Hartford:   "TOTALS $2,145.50 $221.75" / "Pay The Minimum By The Due Date $221.75 05/20/26 15550123 $2,145.50"
  //   Nationwide: "Please pay $283.34 by 02/21/26." / "Current full account balance $838.02" / "Minimum amount due $283.34"
  const first = (...res: RegExp[]) => { for (const re of res) { const m = text.match(re); if (m) return m; } return null; };
  const totals = text.match(/TOTALS\s*\$\s*([\d,]+\.\d{2})\s*\$\s*([\d,]+\.\d{2})/i);
  const stub = text.match(/pay\s*the\s*minimum\s*by\s*the\s*due\s*date\s*\$\s*([\d,]+\.\d{2})\s*(\d{1,2}\/\d{1,2}\/\d{2,4})\s*(\d{6,12})?\s*\$\s*([\d,]+\.\d{2})/i);
  // AmTrust's coupon: account number, minimum payment due and due date on
  // three bare lines ("12345678 / $259.90 / 3/23/2026").
  const coupon = text.match(/^\s*(\d{7,12})\s*\n\s*\$\s*([\d,]+\.\d{2})\s*\n\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*$/m);
  const minM = totals ? { v: totals[2]! } : stub ? { v: stub[1]! } : coupon ? { v: coupon[2]! } : (() => {
    // "Please pay $449.58 by" first; "Minimum amount due (includes a $6.00
    // Service Charge) $449.58" names the fee before the figure.
    // Older layouts: "Amount due $283.33", or only the stub's "Monthly
    // Installment $283.33".
    const m = first(/please\s*pay\s*\$\s*([\d,]+\.\d{2})\s*by/i, /minimum\s*(?:amount\s*)?due\s*(?:\([^)]{0,80}\))?\s*:?\s*\$\s*([\d,]+\.\d{2})/i,
      /minimum\s*payment\s*due\s*:?\s*\$\s*([\d,]+\.\d{2})/i,
      /(?:total\s*)?amount\s*(?:now\s*)?due\s*(?:\([^)]{0,80}\))?\s*:?\s*\$\s*([\d,]+\.\d{2})/i, /monthly\s*installment\s*:?\s*\$\s*([\d,]+\.\d{2})/i);
    return m ? { v: m[1]! } : null;
  })();
  // "Payment In Full" is the policy cost less what has been paid, plus the fee.
  const balM = totals ? { v: totals[1]! } : stub ? { v: stub[4]! }
    : ins.policyCost != null && ins.paidToDate != null ? { v: (ins.policyCost - ins.paidToDate + (ins.serviceCharge ?? 0)).toFixed(2) } : (() => {
    const m = first(/current\s*full\s*account\s*balance\s*\$?\s*([\d,]+\.\d{2})/i, /full\s*balance\s*\$?\s*([\d,]+\.\d{2})/i, /account\s*balance\s*\$?\s*([\d,]+\.\d{2})/i, /(?:total|remaining|policy)\s*balance\s*\$?\s*([\d,]+\.\d{2})/i,
      /payment\s*in\s*full\s*:?\s*\$\s*([\d,]+\.\d{2})/i);
    return m ? { v: m[1]! } : null;
  })();
  const installmentBill = /minimum\s*(?:amount\s*|payment\s*)?due|monthly\s*installment|installment\s*(?:amount|due)/i.test(text)
    && /upcoming\s*bill\s*installments|bill\s*plan|installment\s*fee|installment\s*schedule|service\s*charge|monthly\s*installment|coverage\s*period.{0,40}installment/i.test(text)
    && minM && balM;
  if (installmentBill) {
    const minimumDue = money(minM!.v);
    const balance = money(balM!.v);
    const due = stub ? parseDate(stub[2]!) : coupon ? parseDate(coupon[3]!) : (() => {
      const m = first(/please\s*pay\s*\$\s*[\d,]+\.\d{2}\s*by\s*(?:payment\s*options\s*)?\.?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i, /please\s*pay\s*by\s*([A-Za-z]{3,9}\s*\d{1,2},?\s*\d{4})/i);
      return m ? parseDate(m[1]!) : findDateNear(text, [/due\s*date\s*:?/i]);
    })();
    const fee = ins.serviceCharge ?? 0;
    const sched = ins.paymentSchedule ?? [];
    // A late fee actually charged: a dated transaction line ("05/27/26
    // $35.00 Late Fee") or "Late Fee for Last Payment Due on 02/21/26 …
    // $10.00". "You'll be charged a $35.00 late fee" is a warning, not a fee.
    const lateFee = (() => {
      const m = first(/\d{1,2}\/\d{1,2}\/\d{2,4}\s*\$\s*([\d,]+\.\d{2})\s*late\s*fee/i, /late\s*fee\s*for[^$]{0,120}\$\s*([\d,]+\.\d{2})/i);
      return m ? money(m[1]!) : null;
    })();
    // The regular installment is the amount the upcoming schedule repeats;
    // with no schedule left (the last installment), the minimum less any
    // late fee. A past-due bill's minimum is that plus the missed one.
    const counts = new Map<number, number>();
    for (const p of sched) counts.set(p.amount, (counts.get(p.amount) ?? 0) + 1);
    const regular = counts.size ? [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0] : Number((minimumDue - (lateFee ?? 0)).toFixed(2));
    // Payments received, less any that bounced ("Protested Payment").
    const received = Array.from(text.matchAll(/-\s*\$\s*([\d,]+\.\d{2})\s*payment\s*received/gi)).reduce((t, m) => t + money(m[1]!), 0)
      + Array.from(text.matchAll(/payment\(?s?\)?\s*of\s*\$\s*([\d,]+\.\d{2})\s*received/gi)).reduce((t, m) => t + money(m[1]!), 0)
      - Array.from(text.matchAll(/\$\s*([\d,]+\.\d{2})\s*(?:protested|returned|reversed|nsf)\s*payment/gi)).reduce((t, m) => t + money(m[1]!), 0);
    // The billing account, not the bill's serial number from the remittance
    // line: "Bill Account Number … 15550123", "Billing account 200111222".
    // AmTrust prints "Account Number:" and, a block later, the value on a
    // line of its own.
    const acct = stub?.[3] ?? coupon?.[1] ?? first(/billing\s*account\s*(?:number)?\s*:?\s*(\d{6,12})\b/i, /account\s*number\s*:?\s*(\d{6,12})\b/i, /account\s*number\s*:?[\s\S]{0,600}?^\s*(\d{7,12})\s*$/im)?.[1] ?? null;
    if (acct) ex.accountNumber = acct;
    // A term premium is what the policy costs for the term ("Renewal
    // $5,323.00"); the running full balance an earlier read took for it is not.
    const renewal = text.match(/renewal\s*\$?\s*([\d,]+\.\d{2})/i);
    ins.termPremium = renewal ? money(renewal[1]!) : (ins.policyCost ?? null);
    // What the minimum asks beyond a regular installment is arrears: a missed
    // installment, and the late fee it drew. The fee is this bill's own
    // charge; the missed installment is carried from the bill before.
    const extra = Math.max(0, Number((minimumDue - regular).toFixed(2)));
    const carried = Math.max(0, Number((extra - (lateFee ?? 0)).toFixed(2)));
    const thisBill = Number((minimumDue - carried).toFixed(2));
    ex.documentKind = 'bill';
    ex.statedTotalDue = minimumDue;
    ex.totalAccountBalance = balance;
    // The row is filed under its period charge, and the late fee is this
    // bill's own charge: "Please pay $293.34" is the installment plus the
    // fee. Filing the installment alone showed $283.34 for a bill that
    // asked $293.34, and the fee was only ever visible on the fees tab.
    ex.currentCharges = thisBill;
    ex.amountDue = thisBill;
    // Zero, not null: a re-import must clear a carried figure an earlier
    // read put there (the policy balance, taken for arrears).
    ex.previousBalance = carried;
    ex.lateFee = lateFee;
    ex.paymentsReceived = received > 0 ? Number(received.toFixed(2)) : ex.paymentsReceived ?? null;
    if (due) ex.dueDate = due;
    ex.isPaid = false;
    // One installment covers a month, not the policy's whole term; the bill
    // is filed under the month it was issued, like any other monthly bill.
    ex.billingPeriodStart = null;
    ex.billingPeriodEnd = null;
    // The regular installment before the fee — not "Monthly Installment
    // $293.34" on a past-due bill, which has the late fee inside it.
    ins.installment = Number((regular - fee).toFixed(2));
    // No schedule printed: what is left, in installments of this size.
    ins.installmentsRemaining = sched.length || ins.installmentsRemaining || (regular > 0 && balance > regular ? Math.round(balance / regular) : null);
    if (!ex.chargeBreakdown || Object.keys(ex.chargeBreakdown).length === 0) {
      ex.chargeBreakdown = {
        'Premium installment': Number((regular - fee).toFixed(2)),
        ...(fee ? { 'Installment fee': fee } : {}),
        ...(carried > 0 ? { 'Past due installment': carried } : {}),
        ...(lateFee ? { 'Late fee': lateFee } : {}),
      };
    }
  }

  // A policy number printed on its own line ("WBP1234567 02" — the suffix
  // is the term's endorsement number, not part of the policy's identity).
  if (!wellFormed(ins.policyNumber)) {
    const lone = text.match(/(?<![A-Za-z0-9])([A-Z]{2,4}\d{6,})(?:\s+\d{2})?(?=[A-Z][a-z]|\s|$)/)?.[1] ?? null;
    if (lone) { ins.policyNumber = lone; ins.policyNumberExplicit = true; }
  }
  if (!ins.policyNumber && !ins.coverageStart && !ins.paymentSchedule && ins.policyCost == null) return;
  if (ins.coverageStart && !ins.coverageEnd && ins.policyCost != null) {
    const [y, m, d] = ins.coverageStart.split('-').map(Number) as [number, number, number];
    ins.coverageEnd = new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
  }
  ex.insurance = ins;
  if (installmentBill) return;

  // A bill's "period" that is the policy's term is not a billing period.
  // Every monthly bill of the term carried it, the importer took "same
  // period" for "same bill", and a year of statements collapsed into one
  // row. A monthly bill is filed under the month it was issued.
  if (ex.documentKind !== 'policy_document' && ex.billingPeriodStart && ex.billingPeriodEnd) {
    const span = (new Date(ex.billingPeriodEnd).getTime() - new Date(ex.billingPeriodStart).getTime()) / 86400000;
    const isTerm = ins.coverageStart && ins.coverageEnd
      && Math.abs(new Date(ex.billingPeriodStart).getTime() - new Date(ins.coverageStart).getTime()) < 4 * 86400000
      && Math.abs(new Date(ex.billingPeriodEnd).getTime() - new Date(ins.coverageEnd).getTime()) < 4 * 86400000;
    if (span > 45 || isTerm) { ex.billingPeriodStart = null; ex.billingPeriodEnd = null; }
  }

  // A document with a term and a payment schedule but no "amount due" of its
  // own describes the policy; it is not a bill for a period.
  // A bill prints a figure against its demand ("Amount Due $463.54"); a
  // letter that merely mentions "the amount due" in passing does not.
  const billsSomething = /\b(?:total\s+)?amount\s+(?:now\s+)?due\b[^$\n]{0,12}\$\s*[\d,]+\.\d{2}|\bminimum\s+(?:amount\s+)?due\b[^$\n]{0,12}\$|\bplease\s+pay\b|\bpay\s+this\s+amount\b|\bbalance\s+due\b[^$\n]{0,12}\$/i.test(text);
  const describesPolicy = /renewal|welcome|declarations?\s+page|id\s+cards?|payment\s+schedule|your\s+policy\s+documents/i.test(text);
  if ((ex.documentKind == null || ex.documentKind === 'bill') && ins.paymentSchedule && ins.paymentSchedule.length >= 2 && describesPolicy && !billsSomething) {
    ex.documentKind = 'policy_document';
  }
  // "THIS IS NOT A BILL" with a term and a premium is a policy document
  // even when it lists no schedule — Safeco's renewal says the bill comes
  // separately. Read as a bill it became a charge for a random figure.
  if ((ex.documentKind == null || ex.documentKind === 'bill') && describesPolicy && !billsSomething
      && (/this\s+is\s+not\s+a\s+bill/i.test(text) || (ins.termPremium != null && ins.coverageStart))) {
    ex.documentKind = 'policy_document';
  }
  // A billing document names the policy; an insurance account is known by
  // it when the text reader took a phone-line heading for the account.
  if (ins.policyNumber && !/\d{3}/.test(ex.accountNumber ?? '')) ex.accountNumber = ins.policyNumber;
  if (ex.documentKind === 'policy_document') {
    // The document's own date, not a bill date; nothing is billed by it.
    ex.amountDue = null; ex.currentCharges = null; ex.previousBalance = null; ex.dueDate = null;
    ex.statedTotalDue = null; ex.paymentsReceived = null; ex.lateFee = null;
    ex.billingPeriodStart = ins.coverageStart ?? ex.billingPeriodStart;
    ex.billingPeriodEnd = ins.coverageEnd ?? ex.billingPeriodEnd;
    ex.isPaid = false;
  }
}

/**
 * A policy's premium part by part, its agency fee, limits and deductible, from
 * the page-ordered text (lib/policyPremium.ts), checked against the totals it
 * prints. What the text gives where its parts add up stands over the model's
 * reading; the model's stands where the text gives nothing.
 */
export function applyPremiumBreakdownFromText(ex: ExtractedBillData, text: string): void {
  if (!ex.insurance && ex.documentKind !== 'policy_document') return;
  if (!/premium/i.test(text)) return;
  const ins: NonNullable<ExtractedBillData['insurance']> = {
    policyNumber: null, coverageStart: null, coverageEnd: null, termPremium: null, installment: null,
    serviceCharge: null, installmentsRemaining: null, renewedOn: null,
    ...(ex.insurance ?? {}),
  };
  const b = premiumBreakdownFromText(text);
  if (b && b.lines.length >= 2) {
    ins.premiumLines = b.lines;
    if (b.companyTotal != null) ins.termPremium = b.companyTotal;
    if (b.agencyFee != null) { ins.agencyFee = b.agencyFee; ins.totalCost = b.total; }
  } else if (b?.companyTotal != null && ins.termPremium == null) ins.termPremium = b.companyTotal;
  if (!ins.coverageLimits?.length) { const limits = coverageLimitsFromText(text); if (limits.length) ins.coverageLimits = limits; }
  ins.deductible ??= deductibleFromText(text);
  // "Proposed Effective date: 5/16/2025 … Policy Term: 12": a quote's term.
  if (!ins.coverageStart) {
    const eff = text.match(/effective\s+date\s*[:\-]?\s*(\d{1,2}\/\d{1,2}\/\d{2,4})/i)?.[1];
    if (eff) ins.coverageStart = parseDate(eff);
  }
  if (ins.coverageStart && !ins.coverageEnd) {
    const months = Number(text.match(/policy\s+term\s*[:\-]?\s*(\d{1,2})\b/i)?.[1] ?? 0);
    if (months >= 1 && months <= 24) {
      const [y, m, d] = ins.coverageStart.split('-').map(Number) as [number, number, number];
      ins.coverageEnd = new Date(Date.UTC(y, m - 1 + months, d)).toISOString().slice(0, 10);
    }
  }
  ex.insurance = ins;
}

/**
 * Scheduled rows standing for an installment whose real bill is on file
 * (statementId): any payment logged against them moves to the bill, and they
 * are removed. `around` are the dates such a row may carry as its due date.
 */
export async function replaceScheduledRows(utilityAccountId: string, statementId: string, around: Date[]): Promise<number> {
  const DAY = 86400000;
  const rows = await db.statement.findMany({
    where: { utilityAccountId, isScheduled: true, id: { not: statementId }, OR: around.map(d => ({ dueDate: { gte: new Date(d.getTime() - 3 * DAY), lte: new Date(d.getTime() + 3 * DAY) } })) },
    select: { id: true },
  });
  if (!rows.length) return 0;
  const ids = rows.map(r => r.id);
  await db.payment.updateMany({ where: { statementId: { in: ids } }, data: { statementId } });
  await db.statement.deleteMany({ where: { id: { in: ids } } });
  return ids.length;
}

/**
 * Fees a policy's installment table lists after a bill was printed (AmTrust:
 * "Late Fee $20.00 8/28/2026" after the Aug 3 bill), put on that bill once:
 * each its own dated line, added to its penalties and its charge. A line
 * already there (an earlier fetch, or the bill printed it) is not added again.
 */
async function addScheduleFees(statementId: string, fees: { label: string; amount: number; date: string }[]): Promise<void> {
  if (!fees.length) return;
  const s = await db.statement.findUnique({ where: { id: statementId }, select: { amountDue: true, penaltiesFees: true, rawDataJson: true } });
  if (!s) return;
  const raw = (s.rawDataJson && typeof s.rawDataJson === 'object' && !Array.isArray(s.rawDataJson) ? { ...(s.rawDataJson as Record<string, unknown>) } : {}) as Record<string, unknown>;
  const lines = { ...((raw.chargeBreakdown ?? {}) as Record<string, number>) };
  let added = 0;
  for (const f of fees) {
    const md = f.date.slice(5).replace('-', '/');
    const key = `${f.label} ${md}`;
    if (lines[key] != null) continue;
    // The bill printed this fee itself: same kind of line, same amount.
    const word = f.label.toLowerCase().split(/\s+/)[0] ?? '';
    if (Object.entries(lines).some(([k, v]) => k.toLowerCase().includes(word) && Math.abs(Number(v) - f.amount) < 0.01)) continue;
    lines[key] = f.amount;
    added += f.amount;
  }
  if (!added) return;
  raw.chargeBreakdown = lines;
  await db.statement.update({
    where: { id: statementId },
    data: {
      amountDue: Number((Number(s.amountDue ?? 0) + added).toFixed(2)),
      penaltiesFees: Number((Number(s.penaltiesFees ?? 0) + added).toFixed(2)),
      rawDataJson: raw as Prisma.InputJsonValue,
    },
  });
}

/**
 * File a policy document: bring the policy up to date and put each
 * scheduled installment on the account as a bill-to-come, so the account
 * shows what is due and when before the carrier's own statement arrives.
 * A real bill later takes the scheduled row's place (routes/import.ts).
 * Installments already taken by auto-pay read as paid. Returns how many
 * installments were filed.
 */
export async function applyPolicyDocument(utilityAccountId: string, ex: ExtractedBillData, pdfS3Key?: string | null): Promise<number> {
  const ins = ex.insurance;
  if (!ins) return 0;
  const account = await db.utilityAccount.findUnique({ where: { id: utilityAccountId }, select: { id: true, category: true } });
  if (!account) return 0;
  // A premium finance agreement is a loan, not a policy: the account's loan
  // carries its figures. Written up as a policy it read "$493.99 / annual".
  if (ex.premiumFinance) { await syncLoanFromPremiumFinance(utilityAccountId, ex); await fillPolicyFromFinance(utilityAccountId); }
  else { await syncPolicyFromDocument(utilityAccountId, ex, pdfS3Key ?? null); await fillPolicyFromFinance(utilityAccountId); }

  // A premium finance notice read as a bill earlier filed the whole
  // premium as one charge. Nothing was ever paid against it; it goes.
  const pf = ex.premiumFinance;
  if (pf && (pf.totalPremiums != null || pf.amountFinanced != null)) {
    await db.statement.deleteMany({
      where: {
        utilityAccountId, isScheduled: false, isDownPayment: false, payments: { none: {} },
        amountDue: { in: [pf.totalPremiums, pf.amountFinanced].filter((v): v is number => v != null) },
      },
    });
  }

  // This same document, imported earlier as if it were a bill, left a
  // statement dated the day the letter was written and covering the whole
  // term. Nothing was ever paid against it — it was never a bill — so it
  // goes, and the schedule below stands in its place.
  if (ex.statementDate) {
    const docDay = new Date(ex.statementDate);
    await db.statement.deleteMany({
      where: {
        utilityAccountId,
        isScheduled: false,
        isDownPayment: false,
        statementDate: { gte: docDay, lt: new Date(docDay.getTime() + 86400000) },
        payments: { none: {} },
        ...(ins.coverageStart ? { billingPeriodStart: { gte: new Date(new Date(ins.coverageStart).getTime() - 3 * 86400000), lte: new Date(new Date(ins.coverageStart).getTime() + 3 * 86400000) } } : {}),
      },
    });
  }

  const schedule = (ins.paymentSchedule ?? []).filter(p => p.date && p.amount > 0);
  console.log(`[PolicyDoc] account ${utilityAccountId}: ${ex.premiumFinance ? `premium finance loan ${ex.premiumFinance.loanNumber ?? '?'}` : `policy ${ins.policyNumber ?? '?'}`}, ${schedule.length} scheduled payment(s), ${ex.ledgerPayments?.length ?? 0} ledger payment(s), ${ex.premiumFinance?.fees?.length ?? 0} fee line(s)`);
  // A policy billed in full — or whose bill "will be sent separately" —
  // lists no schedule but states what the term costs and when it begins.
  // That is one bill to come: the term premium, due at the start of the
  // term. The carrier's bill replaces it when it arrives.
  // What it bills is the term's whole cost: the premium with its taxes and
  // fees and the agency's fee (lib/policyPremium.ts), over the term — not a
  // month. A term a premium finance agreement pays is billed by the finance
  // company's installments instead, so it gets no bill of its own.
  let termBill: { start: string | null; end: string | null; lines: { label: string; amount: number }[] } | null = null;
  const cost = termCost(ins);
  if (schedule.length === 0 && cost != null && cost > 0 && (ins.coverageStart || ex.statementDate)) {
    const loan = await db.loan.findUnique({ where: { utilityAccountId }, select: { loanType: true, originationDate: true } });
    const financed = !ex.premiumFinance && loan?.loanType === 'INSTALLMENT_PLAN' && loan.originationDate && ins.coverageStart
      && Math.abs(loan.originationDate.getTime() - new Date(ins.coverageStart).getTime()) < 45 * 86400000;
    if (financed) {
      console.log(`[PolicyDoc] account ${utilityAccountId}: term ${ins.coverageStart} is paid by its premium finance agreement; no term bill`);
      return 0;
    }
    const lines = (ins.premiumLines ?? []).filter(l => l.amount !== 0);
    const sum = Number(lines.reduce((t, l) => t + l.amount, 0).toFixed(2));
    termBill = { start: ins.coverageStart ?? null, end: ins.coverageEnd ?? null, lines: Math.abs(sum - cost) < 0.02 ? lines : [{ label: 'Premium', amount: cost }] };
    schedule.push({ date: (ins.coverageStart ?? ex.statementDate)!, amount: cost });
  }
  if (schedule.length === 0) return 0;
  const sorted = [...schedule].sort((a, b) => a.date.localeCompare(b.date));
  const today = new Date().toISOString().slice(0, 10);
  const docDate = ex.statementDate ? new Date(ex.statementDate) : new Date();
  // A lender's ledger says exactly which installments were paid and what
  // fees were charged. Each fee belongs to the last installment due on or
  // before its date; a waived fee (negative) nets against that one.
  const ledger = ex.ledgerPayments ?? [];
  const fromLedger = ledger.length > 0 || (ex.premiumFinance?.fees?.length ?? 0) > 0;
  // An insurer's installment table lists its fees among the installments
  // too (AmTrust: Late Fee 8/28, Reinstatement Fee 9/17).
  const feeRows = ex.premiumFinance?.fees?.length ? ex.premiumFinance.fees : (ins.fees ?? []);
  const feesByRow = new Map<number, { label: string; amount: number; date: string }[]>();
  for (const f of feeRows) {
    if (!f.date || !f.amount) continue;
    let idx = -1;
    for (const [j, p] of sorted.entries()) if (p.date <= f.date) idx = j;
    if (idx < 0) idx = 0;
    feesByRow.set(idx, [...(feesByRow.get(idx) ?? []), { label: f.label || 'Fee', amount: f.amount, date: f.date }]);
  }
  // A schedule dated by invoice (AmTrust's Policy Installments: 8/3/2026 is
  // the day the Aug bill was issued, due Aug 23). Read as due dates, no
  // real bill ever matched its row, and every month showed twice. Each
  // installment is issued on its date and due as long after as this
  // account's bills run (20 days when none says).
  const invoiceDated = ins.scheduleDates === 'invoice';
  let dueAfter = 20;
  if (invoiceDated) {
    const real = await db.statement.findFirst({ where: { utilityAccountId, isScheduled: false, isDownPayment: false, dueDate: { not: null } }, orderBy: { statementDate: 'desc' }, select: { statementDate: true, dueDate: true } });
    const gap = real?.dueDate ? Math.round((real.dueDate.getTime() - real.statementDate.getTime()) / 86400000) : null;
    if (gap != null && gap >= 5 && gap <= 45) dueAfter = gap;
  }
  const rowIds: { idx: number; id: string; due: string; amount: number }[] = [];
  let filed = 0;
  for (const [i, p] of sorted.entries()) {
    const issued = new Date(p.date);
    const due = invoiceDated ? new Date(issued.getTime() + dueAfter * 86400000) : issued;
    const window = 5 * 86400000;
    const existing = await db.statement.findFirst({
      where: {
        utilityAccountId, isDownPayment: false,
        OR: [
          { dueDate: { gte: new Date(due.getTime() - window), lte: new Date(due.getTime() + window) } },
          // The carrier's bill issued on the installment's invoice date, or
          // this installment's row filed before with that date as its due date.
          ...(invoiceDated ? [
            { isScheduled: false, statementDate: { gte: new Date(issued.getTime() - 3 * 86400000), lte: new Date(issued.getTime() + 3 * 86400000) } },
            { isScheduled: true, dueDate: { gte: new Date(issued.getTime() - 3 * 86400000), lte: new Date(issued.getTime() + 3 * 86400000) } },
          ] : []),
        ],
      },
      orderBy: { isScheduled: 'asc' },
      select: { id: true, isScheduled: true },
    });
    // The carrier's own bill for this installment is already here; leave it,
    // but put on it the fees charged after it was printed.
    if (existing && !existing.isScheduled) {
      await addScheduleFees(existing.id, feesByRow.get(i) ?? []);
      // This installment's scheduled row from before, beside the real bill: its payments move over, it goes.
      if (invoiceDated) await replaceScheduledRows(utilityAccountId, existing.id, [issued, due]);
      rowIds.push({ idx: i, id: existing.id, due: due.toISOString().slice(0, 10), amount: p.amount });
      continue;
    }
    // What the ledger charged on top of this installment, netted.
    const feeLines = (feesByRow.get(i) ?? []).reduce<Record<string, number>>((acc, f) => { acc[f.label] = Number(((acc[f.label] ?? 0) + f.amount).toFixed(2)); return acc; }, {});
    for (const k of Object.keys(feeLines)) if (Math.abs(feeLines[k]!) < 0.005) delete feeLines[k];
    const feeTotal = Number(Object.values(feeLines).reduce((t, v) => t + v, 0).toFixed(2));
    const rowTotal = Number((p.amount + feeTotal).toFixed(2));
    const breakdown: Record<string, number> = termBill ? Object.fromEntries(termBill.lines.map(l => [l.label, l.amount])) : p.principal != null && p.interest != null
      ? { Principal: p.principal, Interest: p.interest }
      : ins.serviceCharge != null ? { Premium: Number((p.amount - ins.serviceCharge).toFixed(2)), 'Installment fee': ins.serviceCharge } : { Premium: p.amount };
    Object.assign(breakdown, feeLines);
    // An installment is the payment for the month that ends on its due date
    // (the Sep 27 payment is September's), so its period runs from the day
    // after the previous due date to this one, and it is filed under the
    // month it falls due. Each row is "issued" at the start of its period,
    // so the rows stagger a month apart and the next one due is the newest
    // that is not still in the future.
    const prev = sorted[i - 1]?.date ? new Date(sorted[i - 1]!.date) : null;
    // A term's bill covers the term, issued on the document's day.
    const termStart = termBill?.start ? new Date(termBill.start) : null;
    const periodStart = termBill ? (docDate < due ? docDate : due) : invoiceDated ? issued : prev
      ? new Date(prev.getTime() + 86400000)
      : (ins.coverageStart && new Date(ins.coverageStart) < due ? new Date(ins.coverageStart) : new Date(due.getFullYear(), due.getMonth() - 1, due.getDate() + 1));
    const periodEnd = termBill?.end ? new Date(termBill.end) : due;
    // An installment already taken by auto-pay is paid. One well in the past
    // on a schedule that says nothing about auto-pay is assumed paid too —
    // the policy continued, so it was — and "↺ Unpaid" is there if not.
    // A ledger is the record: an installment is paid when it lists the
    // payment (recorded below), and nothing is assumed.
    const longPast = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
    const taken = !fromLedger && p.date < today && (ins.autoPay === true || p.date < longPast);
    const data = {
      statementDate: periodStart,
      dueDate: due,
      billingPeriodStart: termStart ?? periodStart,
      billingPeriodEnd: periodEnd,
      amountDue: rowTotal,
      balance: rowTotal,
      chargesExcludingFees: ins.serviceCharge != null ? Number((p.amount - ins.serviceCharge).toFixed(2)) : p.amount,
      penaltiesFees: feeTotal > 0 ? feeTotal : null,
      amountPaid: taken ? rowTotal : null,
      pastDueCarried: null,
      isScheduled: true,
      sourceType: 'MANUAL' as const,
      notes: termBill
        ? `The policy's premium for its term${termBill.start ? ` (${termBill.start}${termBill.end ? ` to ${termBill.end}` : ''})` : ''}, from the ${ex.statementDate ?? ''} policy document${ins.agencyFee != null ? `, with the agency's ${ins.agencyFee.toFixed(2)} fee` : ''}. The carrier's own bill replaces it when it comes.`
        : `Installment ${i + 1} of ${sorted.length} from the ${ex.statementDate ?? ''} ${fromLedger ? "lender's payment history" : ins.autoPay ? 'automatic payments schedule' : 'payment schedule'}${ins.serviceCharge != null ? ` (includes ${ins.serviceCharge.toFixed(2)} installment fee)` : ''}`,
      rawDataJson: { scheduled: true, fromDocument: ex.statementDate ?? null, installmentFee: ins.serviceCharge ?? null, scheduleDates: invoiceDated ? 'invoice' : 'due', chargeBreakdown: breakdown, ...(termBill ? { termPremium: { start: termBill.start, end: termBill.end } } : {}) } as Prisma.InputJsonValue,
      ...(pdfS3Key ? { pdfS3Key } : {}),
    };
    const row = existing
      ? await db.statement.update({ where: { id: existing.id }, data, select: { id: true } })
      : await db.statement.create({ data: { utilityAccountId, ...data }, select: { id: true } });
    rowIds.push({ idx: i, id: row.id, due: due.toISOString().slice(0, 10), amount: rowTotal });
    filed++;
    // A term already paid for is a bill a month, each with its share of the premium; one still to pay stays one bill until it is.
    if (termBill) { const { spreadTermPremium } = await import('./termPremium'); filed += Math.max(0, (await spreadTermPremium(row.id)) - 1); }
  }

  // The ledger's payments, each against the installment it settled: the
  // last one due on or before the payment date (a payment made early, before
  // its own due date, goes to the next one still open).
  if (ledger.length) {
    const DAY = 86400000;
    const key = ex.premiumFinance?.loanNumber ?? ex.accountNumber ?? 'ledger';
    const paidSoFar = new Map<string, number>();
    for (const [n, l] of ledger.entries()) {
      if (!l.date || !(l.amount > 0)) continue;
      const paymentDate = new Date(`${l.date}T12:00:00Z`);
      let target = [...rowIds].filter(r => r.due <= l.date).sort((a, b) => b.due.localeCompare(a.due))
        .find(r => (paidSoFar.get(r.id) ?? 0) < r.amount - 0.01)
        ?? [...rowIds].filter(r => r.due > l.date).sort((a, b) => a.due.localeCompare(b.due))[0]
        ?? null;
      if (!target) continue;
      const marker = `[ledger:${key}#${n + 1}]`;
      const existingPay = await db.payment.findFirst({ where: { utilityAccountId, notes: { contains: marker } }, select: { id: true } });
      const dup = existingPay ? null : await db.payment.findFirst({
        where: {
          utilityAccountId,
          amount: { gte: l.amount - 0.01, lte: l.amount + 0.01 },
          paymentDate: { gte: new Date(paymentDate.getTime() - 3 * DAY), lte: new Date(paymentDate.getTime() + 3 * DAY) },
        },
        select: { id: true, statementId: true },
      });
      const payData = {
        amount: l.amount,
        paymentDate,
        status: 'PAID' as const,
        statementId: target.id,
        paymentMethod: /e-?check|ach/i.test(l.description ?? '') ? 'CHECK' : /credit\s*card|card/i.test(l.description ?? '') ? 'CREDIT_CARD' : undefined,
        notes: `${l.description ?? 'Payment'} — from the lender's payment history. ${marker}`,
      };
      if (existingPay) await db.payment.update({ where: { id: existingPay.id }, data: payData });
      else if (dup) { if (!dup.statementId) await db.payment.update({ where: { id: dup.id }, data: { statementId: target.id } }); }
      else await db.payment.create({ data: { utilityAccountId, ...payData } });
      paidSoFar.set(target.id, (paidSoFar.get(target.id) ?? 0) + l.amount);
    }
    // An installment the ledger shows settled reads as paid.
    for (const r of rowIds) {
      const paid = paidSoFar.get(r.id) ?? 0;
      if (paid >= r.amount - 0.01) await db.statement.update({ where: { id: r.id }, data: { amountPaid: Number(paid.toFixed(2)) } });
    }
  }
  return filed;
}

// ── Premium finance agreements ───────────────────────────────────────────────
// A carrier that wants the term premium up front is paid by a premium
// finance company, which then bills the owner monthly with interest. The
// agreement's "Notice of Acceptance" reads like a loan, because it is one:
//
//   Notice Date: 4/24/2026        Loan Number: 6547326
//   Total Premiums: $5,769.34     Amount Financed: $4,064.34
//   Down Payment: $1,705.00       Finance Charge: $381.57
//   Payment: $493.99              Annual % Rate: 22%
//   Number of Payments: 8         Effective Date: 3/15/2026
//   First Due Date: 5/15/2026     Loan Balance: $3,951.92
//
// Read as a bill it became a $5,769.34 charge from "NOTICE OF ACCEPTANCE".
// It is filed instead the way a policy's payment schedule is: nothing is
// billed by it, each monthly payment goes on the account as a bill to come,
// and the account's loan carries the amount, rate, term and balance.

/** Reads the loan summary off a premium finance document into
 *  `ex.premiumFinance`, and shapes the rest of the extraction around it. */
export const PREMIUM_FINANCE_COMPANIES = /\b(Capital\s+Premium\s+Financing|IPFS|First\s+Insurance\s+Funding|Imperial\s+PFS|AFCO|BankDirect\s+Capital\s+Finance|BankDirect|Prime\s+Rate\s+Premium\s+Finance|US\s+Premium\s+Finance|Premium\s+Assignment\s+Corporation|Standard\s+Premium\s+Finance|Siuprem|ETI\s+Financial|Flatiron\s+Capital)\b/i;

export function applyPremiumFinanceFromText(ex: ExtractedBillData, text: string): void {
  const isFinance = /premium\s*financ|insurance\s*premium\s*finance\s*agreement|financing\s*your\s*insurance\s*premiums/i.test(text);
  const hasSummary = /amount\s*financed/i.test(text) && /(?:annual\s*%?\s*rate|APR|finance\s*charge)/i.test(text);
  if (!isFinance && !(hasSummary && /premium/i.test(text))) return;
  const money = (re: RegExp) => { const m = text.match(re); return m ? parseFloat(m[1]!.replace(/[$,\s]/g, '')) : null; };
  const date = (re: RegExp) => { const m = text.match(re); return m ? parseDate(m[1]!) : null; };
  const pf: NonNullable<ExtractedBillData['premiumFinance']> = {
    lender: null, loanNumber: null, totalPremiums: null, amountFinanced: null, downPayment: null, financeCharge: null,
    payment: null, apr: null, numberOfPayments: null, effectiveDate: null, firstDueDate: null, loanBalance: null,
    ...(ex.premiumFinance ?? {}),
  };
  // The premium finance company on the letterhead is the lender, not a bank
  // the agreement names as its funding source ("Ameris Bank (Lender)" on
  // Capital Premium's agreement): the account is with the finance company.
  const knownLender = text.match(PREMIUM_FINANCE_COMPANIES)?.[1]?.replace(/\s+/g, ' ') ?? null;
  if (knownLender && !(pf.lender && PREMIUM_FINANCE_COMPANIES.test(pf.lender))) pf.lender = knownLender;
  pf.lender ??= text.match(/(?:financing\s*your\s*insurance\s*premiums?\s*through|thank\s*you\s*for\s*choosing)\s*([A-Z][A-Za-z&' ]{3,50}?)(?:,?\s*(?:LLC|Inc\.?|Corp\.?|Company))?\s*(?:\n|$)/im)?.[1]?.trim()
    ?? text.match(/\b(Capital\s+Premium\s+Financing|IPFS|First\s+Insurance\s+Funding|Imperial\s+PFS|AFCO|BankDirect)\b/i)?.[1]?.replace(/\s+/g, ' ') ?? null;
  pf.loanNumber ??= text.match(/(?:loan|account)\s*(?:number|no\.?|#)\s*:?\s*([A-Z0-9-]{5,16})\b/i)?.[1] ?? null;
  pf.totalPremiums ??= money(/total\s*premiums?\s*:?\s*\$?\s*([\d,]+\.\d{2})/i);
  pf.amountFinanced ??= money(/amount\s*financed\s*:?\s*\$?\s*([\d,]+\.\d{2})/i);
  pf.downPayment ??= money(/down\s*payment\s*:?\s*\$?\s*([\d,]+\.\d{2})/i);
  pf.financeCharge ??= money(/finance\s*charge\s*:?\s*\$?\s*([\d,]+\.\d{2})/i);
  pf.payment ??= money(/(?:^|\n)\s*(?:monthly\s*)?payment\s*(?:amount)?\s*:?\s*\$?\s*([\d,]+\.\d{2})/i);
  pf.apr ??= (() => { const m = text.match(/annual\s*(?:%|percentage)\s*rate\s*:?\s*([\d.]+)\s*%/i) ?? text.match(/\bAPR\s*:?\s*([\d.]+)\s*%/i); return m ? parseFloat(m[1]!) : null; })();
  pf.numberOfPayments ??= (() => { const m = text.match(/number\s*of\s*payments\s*:?\s*(\d{1,3})\b/i); return m ? parseInt(m[1]!, 10) : null; })();
  pf.effectiveDate ??= date(/effective\s*date\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i);
  pf.firstDueDate ??= date(/first\s*(?:payment\s*)?due\s*(?:date)?\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i);
  pf.loanBalance ??= money(/loan\s*balance\s*:?\s*\$?\s*([\d,]+\.\d{2})/i);
  if (pf.amountFinanced == null && pf.payment == null) return;
  ex.premiumFinance = pf;
  const noticeDate = date(/(?:notice|statement|agreement)\s*date\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{2,4}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})/i);
  if (noticeDate) ex.statementDate = noticeDate;

  // The agreement and its acceptance notice bill nothing: the payments are
  // the schedule. A monthly billing statement from the lender ("Amount Due",
  // "Please pay") is a bill and is left as one.
  // A saved portal page prints its label and its figure in separate table
  // cells, often on separate lines ("Current Amount Due:" / "$645.77"), and
  // the lender's tabs ("Payment Schedule & History") on every page: a page
  // that states an amount or a fee due is a bill, whatever tabs it shows.
  const billsSomething = /\b(?:total\s+|current\s+)?amount\s+(?:now\s+)?due\b\s*:?\s*\$?\s*[\d,]+\.\d{2}|\b(?:total\s+)?amount\s+(?:now\s+)?due\b[^$\n]{0,12}\$\s*[\d,]+\.\d{2}|\blate\s+fees?\s+due\b\s*:?\s*\$?\s*[1-9][\d,]*\.\d{2}|\bplease\s+pay\b|\bpay\s+this\s+amount\b|\bminimum\s+(?:amount\s+)?due\b[^$\n]{0,12}\$/i.test(text);
  const describesLoan = /notice\s*of\s*acceptance|premium\s*finance\s*agreement|loan\s*summary|welcome|payment\s*(?:schedule\s*&?\s*)?history/i.test(text);
  shapePremiumFinance(ex, describesLoan && !billsSomething);
}

/**
 * Shapes an extraction that carries a premium finance loan, whether the
 * loan summary came off a PDF's text or Claude read it from a screenshot
 * of the lender's portal (which has no text layer at all). Fills what the
 * document implied but did not print, and, when it bills nothing, files it
 * as a schedule rather than a bill.
 */
export function shapePremiumFinance(ex: ExtractedBillData, isSchedule?: boolean): void {
  const pf = ex.premiumFinance;
  if (!pf) return;
  const listed = (ex.insurance?.paymentSchedule ?? []).filter(p => p.date && p.amount > 0).sort((a, b) => a.date.localeCompare(b.date));

  // The portal's ledger lists every scheduled payment with its principal
  // and interest: the loan is the sum of those columns, and the rate is
  // what the first month's interest says it is.
  const principal = listed.reduce((t, p) => t + (p.principal ?? 0), 0);
  const interest = listed.reduce((t, p) => t + (p.interest ?? 0), 0);
  if (pf.amountFinanced == null && principal > 0) pf.amountFinanced = Number(principal.toFixed(2));
  if (pf.financeCharge == null && interest > 0) pf.financeCharge = Number(interest.toFixed(2));
  if (pf.payment == null && listed.length) {
    const counts = new Map<number, number>();
    for (const p of listed) counts.set(p.amount, (counts.get(p.amount) ?? 0) + 1);
    pf.payment = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  }
  if (pf.numberOfPayments == null && listed.length) pf.numberOfPayments = listed.length;
  if (pf.firstDueDate == null && listed.length) pf.firstDueDate = listed[0]!.date;
  if (pf.apr == null && listed[0]?.interest != null && pf.amountFinanced) {
    pf.apr = Number(((listed[0].interest * 12) / pf.amountFinanced * 100).toFixed(2));
  }
  if (pf.totalPremiums == null && pf.amountFinanced != null && pf.downPayment != null) pf.totalPremiums = Number((pf.amountFinanced + pf.downPayment).toFixed(2));
  // A ledger prints no effective date; the loan began a month before its
  // first payment, which is where the balance projection needs to start.
  if (pf.effectiveDate == null && pf.firstDueDate) {
    const [y, m, d] = pf.firstDueDate.split('-').map(Number) as [number, number, number];
    pf.effectiveDate = new Date(Date.UTC(y, m - 2, d)).toISOString().slice(0, 10);
  }

  // The lender is the account's provider and the loan number its account
  // number — not the agent's name at the top of the page.
  if (pf.lender) ex.providerName = pf.lender;
  if (pf.loanNumber) ex.accountNumber = pf.loanNumber;
  ex.utilityType = 'other';
  // The address on a finance agreement or notice is where the borrower gets
  // mail, not the insured property; read as the service address it proposed
  // filing the loan under the owner's home.
  ex.serviceAddress = null;

  const schedule = isSchedule ?? ex.documentKind === 'policy_document';
  if (!schedule) return;

  // Equal payments a month apart from the first due date, when the document
  // states the terms but lists no dates.
  const generated: { date: string; amount: number }[] = [];
  if (!listed.length && pf.firstDueDate && pf.payment && pf.numberOfPayments) {
    const [y, m, d] = pf.firstDueDate.split('-').map(Number) as [number, number, number];
    for (let i = 0; i < pf.numberOfPayments; i++) {
      const due = new Date(Date.UTC(y, m - 1 + i, 1));
      const last = new Date(Date.UTC(due.getUTCFullYear(), due.getUTCMonth() + 1, 0)).getUTCDate();
      due.setUTCDate(Math.min(d, last));
      generated.push({ date: due.toISOString().slice(0, 10), amount: pf.payment });
    }
  }
  const effective = pf.effectiveDate;
  const termEnd = effective ? (() => { const [y, m, d] = effective.split('-').map(Number) as [number, number, number]; return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10); })() : null;
  ex.documentKind = 'policy_document';
  const prior = ex.insurance ?? ({} as Partial<NonNullable<ExtractedBillData['insurance']>>);
  ex.insurance = {
    policyNumber: prior.policyNumber ?? null,
    coverageStart: prior.coverageStart ?? effective,
    coverageEnd: prior.coverageEnd ?? termEnd,
    termPremium: prior.termPremium ?? pf.totalPremiums ?? pf.amountFinanced,
    installment: prior.installment ?? pf.payment,
    serviceCharge: prior.serviceCharge ?? null,
    installmentsRemaining: pf.numberOfPayments ?? prior.installmentsRemaining ?? null,
    renewedOn: prior.renewedOn ?? null,
    insuranceType: prior.insuranceType ?? null,
    carrier: prior.carrier ?? null,
    paymentSchedule: listed.length ? listed : generated.length ? generated : null,
    autoPay: prior.autoPay ?? null,
  };
  ex.amountDue = null; ex.currentCharges = null; ex.previousBalance = null; ex.dueDate = null;
  ex.statedTotalDue = null; ex.paymentsReceived = null; ex.lateFee = null; ex.totalAccountBalance = null;
  ex.billingPeriodStart = effective; ex.billingPeriodEnd = termEnd;
  ex.isPaid = false;
  ex.chargeBreakdown = null;
}

/**
 * Keep the account's loan in step with the premium finance agreement: the
 * premiums as the original amount (the amount financed is that less the
 * down payment, which is how the loan projection reads it), the rate, the
 * payment, the term and the balance. The loan is created when the account
 * has none — an account made by the importer has no loan yet, and an
 * INSTALLMENT_PLAN loan is what a premium finance agreement is.
 */
export async function syncLoanFromPremiumFinance(utilityAccountId: string, ex: ExtractedBillData): Promise<void> {
  const pf = ex.premiumFinance;
  if (!pf) return;
  const account = await db.utilityAccount.findUnique({
    where: { id: utilityAccountId },
    select: { id: true, propertyId: true, providerName: true, isActive: true, property: { select: { userId: true } } },
  });
  if (!account) return;
  const schedule = ex.insurance?.paymentSchedule ?? [];
  const lastDue = schedule.length ? [...schedule].sort((a, b) => a.date.localeCompare(b.date))[schedule.length - 1]!.date : null;
  const dueDay = pf.firstDueDate ? Number(pf.firstDueDate.slice(8, 10)) : null;
  const figures = {
    ...(pf.totalPremiums != null ? { originalAmount: pf.totalPremiums } : pf.amountFinanced != null ? { originalAmount: Number((pf.amountFinanced + (pf.downPayment ?? 0)).toFixed(2)) } : {}),
    ...(pf.downPayment != null ? { downPayment: pf.downPayment } : {}),
    ...(pf.apr != null ? { interestRate: pf.apr } : {}),
    ...(pf.payment != null ? { monthlyPayment: pf.payment } : {}),
    ...(pf.effectiveDate ? { originationDate: new Date(pf.effectiveDate) } : {}),
    ...(lastDue ? { maturityDate: new Date(lastDue) } : {}),
    ...(dueDay ? { dueDay } : {}),
    ...(pf.loanNumber ? { accountLast4: pf.loanNumber.slice(-4) } : {}),
  };
  const existing = await db.loan.findUnique({ where: { utilityAccountId }, select: { id: true, currentBalance: true, loanType: true } });
  if (existing) {
    await db.loan.update({
      where: { id: existing.id },
      data: {
        ...figures,
        ...(existing.loanType === 'OTHER' ? { loanType: 'INSTALLMENT_PLAN' } : {}),
        // The stated balance only fills a blank; payments logged since the
        // notice have moved it on, and the projection tracks that.
        ...(existing.currentBalance == null && pf.loanBalance != null ? { currentBalance: pf.loanBalance } : {}),
      },
    });
    return;
  }
  await db.loan.create({
    data: {
      userId: account.property.userId,
      propertyId: account.propertyId,
      utilityAccountId,
      lender: pf.lender ?? account.providerName,
      loanType: 'INSTALLMENT_PLAN',
      isActive: account.isActive,
      isPersonal: false,
      ...(pf.loanBalance != null ? { currentBalance: pf.loanBalance } : {}),
      notes: `Premium finance agreement${pf.loanNumber ? ` #${pf.loanNumber}` : ''}${pf.financeCharge != null ? ` — finance charge $${pf.financeCharge.toFixed(2)} over the term` : ''}`,
      ...figures,
    },
  });
}

// ── Cancellation / reinstatement notices ─────────────────────────────────────
// A commercial carrier (AmTrust / Wesco) sends a "Notice of Cancellation"
// when an installment is missed — the unpaid balance, a late fee, a
// reinstatement fee, their total, and the date coverage ends — and a
// "Notice of Reinstatement" once it is paid. Neither bills a period. The
// first is a past-due notice with a shut-off date; the second is a note
// that the shut-off did not happen. The values print as a label column
// followed by a value column, so they are read in sequence.
export function applyCancellationNoticeFromText(ex: ExtractedBillData, text: string): void {
  const kind = text.match(/notice\s+of\s+(cancellation|reinstatement|nonrenewal)/i)?.[1]?.toLowerCase() ?? null;
  if (!kind || !/policy\s*number\s*:/i.test(text)) return;
  const policy = text.match(/\n([A-Z]{2,4}\d{6,}(?:\s+\d{2})?)\s*\n/)?.[1]?.trim() ?? null;
  const period = text.match(/(\d{1,2}\/\d{1,2}\/\d{4})\s*-\s*(\d{1,2}\/\d{1,2}\/\d{4})/);
  // phone · date of notice · type · effective date · endorsement · reason · [unpaid · late · reinstatement · total]
  const seq = text.match(/\(?\d{3}\)?[\s-]*\d{3}[\s-]\d{4}\s*\n\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*\n\s*(Cancellation|Reinstatement|Nonrenewal)\s*\n\s*(\d{1,2}\/\d{1,2}\/\d{4})\s*\n\s*(\d+)\s*\n\s*([^\n]+?)\s*\n(?:\s*\$\s*([\d,]+\.\d{2})\s*\n\s*\$\s*([\d,]+\.\d{2})\s*\n\s*\$\s*([\d,]+\.\d{2})\s*\n\s*\$\s*([\d,]+\.\d{2}))?/i);
  const money = (v: string | undefined) => (v ? parseFloat(v.replace(/,/g, '')) : null);
  const noticeDate = seq ? parseDate(seq[1]!) : findDateNear(text, [/date\s+of\s+notice\s*:?/i]);
  const effective = seq ? parseDate(seq[3]!) : null;
  const reason = seq?.[5]?.trim() ?? null;
  const unpaid = money(seq?.[6]), late = money(seq?.[7]), reinst = money(seq?.[8]), total = money(seq?.[9]);
  const fmt = (n: number | null) => (n == null ? '' : `$${n.toFixed(2)}`);

  // The reinstatement notice never names the carrier; its service line does.
  if (/amtrust|877-528-7878/i.test(text)) ex.providerName = 'AmTrust';
  else if (/^important information/i.test(ex.providerName ?? '')) ex.providerName = null;
  if (policy) ex.accountNumber = policy.replace(/\s+\d{2}$/, '');
  // The notice prints the insured's mailing address (a trust's, at the
  // owner's home), not the property it covers; taken as the service address
  // it offered the wrong property. The policy number is what matches.
  ex.serviceAddress = null;
  ex.insurance = {
    policyNumber: policy ? policy.replace(/\s+\d{2}$/, '') : null, policyNumberExplicit: !!policy,
    coverageStart: period ? parseDate(period[1]!) : null, coverageEnd: period ? parseDate(period[2]!) : null,
    termPremium: null, installment: null, serviceCharge: null, installmentsRemaining: null, renewedOn: null,
    insuranceType: /commercial\s+lines|business/i.test(text) ? 'BUSINESS' : ex.insurance?.insuranceType ?? null,
    ...(ex.insurance?.policyNumber && !policy ? { policyNumber: ex.insurance.policyNumber } : {}),
  };
  ex.documentKind = 'past_due_notice';
  ex.statementDate = noticeDate ?? ex.statementDate;
  ex.billingPeriodStart = null; ex.billingPeriodEnd = null;
  ex.amountDue = null; ex.currentCharges = null; ex.paymentsReceived = null; ex.isPaid = false;
  ex.alerts = ex.alerts ?? [];
  if (kind === 'cancellation' || kind === 'nonrenewal') {
    ex.previousBalance = total ?? unpaid ?? ex.previousBalance;
    ex.statedTotalDue = total ?? unpaid ?? null;
    ex.lateFee = late != null || reinst != null ? Number(((late ?? 0) + (reinst ?? 0)).toFixed(2)) : null;
    ex.dueDate = effective ?? ex.dueDate;
    ex.penaltyDate = effective ?? ex.penaltyDate;
    const fees = [late ? `${fmt(late)} late fee` : '', reinst ? `${fmt(reinst)} reinstatement fee` : ''].filter(Boolean).join(' and ');
    ex.alerts.push(`Notice of ${kind} ${noticeDate ?? ''}: ${total != null ? `${fmt(total)} due` : 'payment due'}${effective ? ` by ${effective}` : ''} or coverage ends${reason ? ` (${reason.toLowerCase()})` : ''}${fees ? ` — includes ${fees}` : ''}`.replace(/\s+/g, ' ').trim());
  } else {
    ex.previousBalance = null; ex.statedTotalDue = null; ex.lateFee = null; ex.dueDate = null; ex.penaltyDate = null;
    ex.alerts.push(`Reinstated ${noticeDate ?? ''}: the cancellation effective ${effective ?? '—'} was superseded; coverage continued without lapse`.replace(/\s+/g, ' ').trim());
  }
}

/**
 * A water district's late notice (Vista Irrigation District, printed by InfoSend): "L A T E  N O T I C E",
 * the ending balance on the last bill, a LATE PAYMENT PENALTY and their total, the date mailed, and a
 * cut-off date by which "your water service will be discontinued" (5 PM). It bills nothing new — "the late
 * fee can be paid on the next regular cycle billing" — but the penalty read as new charges made it a bill:
 * a fake month due on the shut-off day, its $20 compared with the last bill ("down 96.6%"), and the past
 * due laid back onto bills already paid. Read here as the notice it is: the total demanded, the penalty
 * as a fee, the cut-off as the shut-off date. The page's own data tags (CUTOFF_DT, TOT_LATE_BAL, NO) are
 * taken first; the printed figures only when the ending balance and the penalty add up to the total.
 */
export function applyLateNoticeFromText(ex: ExtractedBillData, text: string): void {
  const spacedLate = /L\s?A\s?T\s?E\s+N\s?O\s?T\s?I\s?C\s?E/.test(text);
  const tagCutoff = /<\s*A:CUTOFF_DT\s*>\s*(\d{1,2}\/\d{1,2}\/\d{4})/i.exec(text);
  const discontinued = /service\s+will\s+be\s+discontinued|water\s+service\s+discontinued/i.test(text);
  if (!discontinued || !(spacedLate || tagCutoff)) return;
  // A regular bill prints new service (meter readings, a service period, "current charges"): never this.
  if (/TOTAL\s+CURRENT\s+CHARGES|Current\s+Reading|Prior\s+Reading/i.test(text)) return;
  const num = (s: string) => Number(s.replace(/,/g, ''));
  const tagTotal = /<\s*A:TOT_LATE_BAL\s*>\s*([\d,]+\.\d{2})/i.exec(text);
  let total = tagTotal ? num(tagTotal[1]!) : null;
  // "412.30 20.00 … 432.30": the ending balance on the last bill, the late payment penalty, their total.
  let ending: number | null = null, penalty: number | null = null;
  for (const m of text.matchAll(/(?<![\d.])([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})(?![\d])/g)) {
    const a = num(m[1]!), b = num(m[2]!), t = num(m[3]!);
    if (Math.abs(a + b - t) > 0.005 || b <= 0 || (total != null && Math.abs(t - total) > 0.005)) continue;
    ending = a; penalty = b; total = t;
    break;
  }
  if (total == null || total <= 0) return;
  const cutoff = tagCutoff ? parseDate(tagCutoff[1]!) : (() => {
    const m = /(\d{1,2}\/\d{1,2}\/\d{4})\s*To\s+avoid\s+having\s+your\s+water\s+service\s+discontinued/i.exec(text);
    return m ? parseDate(m[1]!) : null;
  })();
  // The date mailed prints against the total ("11/10/2026432.30").
  const totalText = total.toFixed(2);
  const mailed = new RegExp(`(\\d{2}\\/\\d{2}\\/\\d{4})\\s*${totalText.replace('.', '\\.')}`).exec(text);
  const acct = /<\s*A:NO\s*>\s*([\d-]{6,})/i.exec(text)?.[1] ?? /\b(\d{4}-\d{4}-\d{2})\b/.exec(text)?.[1] ?? null;
  const threatened = [...text.matchAll(/\$\s*([\d,]+\.\d{2})\s+fee\s+if\s+([A-Za-z]+)\s+delivers|additional\s+\$\s*([\d,]+\.\d{2})\s+if\s+water\s+service\s+is\s+disconnected/gi)];
  const doorHanger = threatened.filter(m => m[1]).map(m => `$${m[1]} if ${m[2]} delivers a door hanger`);
  const shutOffFee = threatened.find(m => m[3])?.[3];

  if (/vidwater|Vista\s+Irrigation/i.test(text)) ex.providerName = 'Vista Irrigation District';
  if (acct) ex.accountNumber = acct;
  ex.documentKind = 'past_due_notice';
  if (mailed) ex.statementDate = parseDate(mailed[1]!) ?? ex.statementDate;
  ex.billingPeriodStart = null; ex.billingPeriodEnd = null;
  ex.amountDue = null; ex.currentCharges = null; ex.paymentsReceived = null; ex.isPaid = false;
  ex.chargeBreakdown = null;
  ex.previousBalance = total;
  ex.statedTotalDue = total;
  ex.lateFee = penalty;
  ex.dueDate = cutoff ?? ex.dueDate;
  ex.penaltyDate = cutoff ?? ex.penaltyDate;
  ex.alerts = [
    `Late notice: ${'$' + total.toFixed(2)} due${cutoff ? ` by 5 PM ${new Date(`${cutoff}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}` : ''} or water service is discontinued`
      + (ending != null && penalty != null ? ` (${'$' + ending.toFixed(2)} past due + ${'$' + penalty.toFixed(2)} late payment penalty)` : ''),
    ...(doorHanger.length || shutOffFee ? [`Further fees: ${[...doorHanger, ...(shutOffFee ? [`$${shutOffFee} if service is disconnected`] : [])].join('; ')}`] : []),
  ];
}

export function sanitiseLateFee(ex: ExtractedBillData): void {
  const FEE_LINE = /late\s*(?:fee|charge|payment\s*(?:fee|charge|penalty))|penalt|overdue\s*charge|nsf|returned\s*(?:check|payment)|finance\s*charge|interest\s*charge|reinstatement\s*fee/i;
  if (ex.chargeBreakdown) {
    let fromLines = 0, seen = false;
    for (const [label, value] of Object.entries(ex.chargeBreakdown)) {
      if (FEE_LINE.test(label)) { fromLines += Number(value) || 0; seen = true; }
    }
    if (seen) { ex.lateFee = fromLines > 0 ? Number(fromLines.toFixed(2)) : null; return; }
  }
  if (ex.lateFee == null) return;
  const fee = Math.abs(ex.lateFee);
  if (fee === 0) { ex.lateFee = null; return; }
  const same = (v: number | null | undefined) => v != null && Math.abs(Math.abs(v) - fee) < 0.01;
  const grand = ex.amountDue != null && ex.previousBalance != null ? ex.amountDue + ex.previousBalance : null;
  if (same(ex.amountDue) || same(ex.currentCharges) || same(ex.previousBalance) || same(grand)) { ex.lateFee = null; return; }
  const charges = ex.currentCharges ?? ex.amountDue;
  if (charges != null && charges > 0 && fee > charges) ex.lateFee = null;
}

export function derivePaymentPlanFromBreakdown(ex: ExtractedBillData): void {
  // An insurer's installment bill is the policy's own payment plan, not an arrangement on arrears:
  // its "Premium installment" is the bill and its "Installment fee" a fee (insurance.serviceCharge).
  // Read as an arrangement, AmTrust's $15 fee showed as "Payment agreement $15" and "+ $15 plan".
  if (ex.insurance && !ex.paymentPlan) {
    const asPlan = ex.paymentPlanAmount;
    if (asPlan != null && asPlan > 0 && asPlan <= 50 && ex.insurance.serviceCharge == null) ex.insurance.serviceCharge = asPlan;
    ex.paymentPlanAmount = null;
    return;
  }
  if (ex.paymentPlanAmount != null || !ex.chargeBreakdown) return;
  const PLAN_LINE = /payment\s*plan|installment|arrears\s*(?:payment|repayment)?|payment\s*arrangement|deferred\s*payment/i;
  let plan = 0;
  for (const [label, value] of Object.entries(ex.chargeBreakdown)) {
    if (PLAN_LINE.test(label) && !/premium|fee/i.test(label)) plan += Number(value) || 0;
  }
  if (plan > 0) ex.paymentPlanAmount = Number(plan.toFixed(2));
}

/**
 * Files a past-due / disconnection notice against an account without minting
 * a statement.
 *
 * A notice is not a bill: it demands a balance the real bills already carry,
 * states no service period, and bills nothing new. Imported as a statement it
 * becomes a fake month of spending and counts the same debt twice. What a
 * notice does carry that bills usually do not is an aging table and a
 * shut-off date — exactly what payment prioritisation needs — so those are
 * written onto the account's newest statement at or before the notice date.
 */
export async function applyPastDueNotice(utilityAccountId: string, ex: ExtractedBillData): Promise<boolean> {
  const noticeDate = ex.statementDate ? new Date(ex.statementDate) : new Date();
  const target = await db.statement.findFirst({
    where: { utilityAccountId, statementDate: { lte: noticeDate } },
    orderBy: { statementDate: 'desc' },
  });
  if (!target) return false;

  const raw = (target.rawDataJson ?? {}) as Record<string, unknown>;
  const alerts = new Set<string>([...(Array.isArray(raw.alerts) ? raw.alerts as string[] : []), ...(ex.alerts ?? [])]);
  alerts.add(`Past-due notice ${ex.statementDate ?? ''}`.trim());

  await db.statement.update({
    where: { id: target.id },
    data: {
      ...(ex.agingBuckets ? { agingBuckets: ex.agingBuckets as object } : {}),
      ...(ex.penaltyDate ? { penaltyDate: new Date(ex.penaltyDate) } : {}),
      rawDataJson: { ...raw, alerts: [...alerts] } as object,
    },
  });
  return true;
}

/**
 * Records the payment a bill confirms receiving.
 *
 * Nearly every statement prints the provider's own acknowledgement —
 * "Payments Received, Thank You  $716.10" — which is a payment record in all
 * but name: the provider confirming money arrived during the cycle. It was
 * extracted as paymentsReceived and then discarded, which is why every
 * account shows "Payments (0)" against years of settled bills.
 *
 * The payment is dated by the statement that confirms it (the provider had
 * received it by then) and linked to the newest earlier statement, since a
 * cycle's incoming payment is what settled the previous bill. A marker in the
 * notes makes re-imports update the same record rather than log the payment
 * twice.
 */
/**
 * What of a bill's printed "payments received" is not in Sollux yet: the printed figure less every
 * payment logged from the bill before (`cycleStart`) up to this bill — by hand, by a bank or card
 * match, or a statement's own ledger lines — but not other bills' lump confirmations, which stand
 * for their own cycles.
 */
export async function unloggedOfConfirmation(utilityAccountId: string, statementId: string, confirmedOn: Date, amount: number, cycleStart: Date | null): Promise<number> {
  // At most 35 days back: with a bill missing in between (one never fetched) the bill before is two
  // cycles back, and the earlier cycle's payment is not this bill's.
  const floor = confirmedOn.getTime() - 35 * 24 * 60 * 60 * 1000;
  const from = new Date(Math.max(cycleStart?.getTime() ?? floor, floor));
  const inWindow = await db.payment.findMany({
    where: { utilityAccountId, status: { in: ['PAID', 'PARTIAL'] }, paymentDate: { gte: from, lte: confirmedOn } },
    select: { amount: true, notes: true },
  });
  const logged = inWindow
    .filter(p => !/\[from-statement:[^\]#]+\]/.test(p.notes ?? ''))
    .reduce((t, p) => t + Number(p.amount), 0);
  return Number(Math.max(0, amount - logged).toFixed(2));
}

/**
 * Once, over every account: confirmations recorded before the window was counted (services/
 * pdfImportService.ts recordConfirmedPayment) that repeat money already logged are taken off, or cut
 * to what was not logged.
 */
export async function dedupeConfirmedPayments(): Promise<{ removed: number; reduced: number }> {
  const lumps = await db.payment.findMany({
    where: { notes: { contains: '[from-statement:' } },
    select: { id: true, utilityAccountId: true, amount: true, notes: true },
  });
  let removed = 0, reduced = 0;
  for (const p of lumps) {
    const m = /\[from-statement:([^\]#]+)\]/.exec(p.notes ?? '');
    if (!m) continue;
    const bill = await db.statement.findUnique({ where: { id: m[1] }, select: { statementDate: true, rawDataJson: true } });
    if (!bill) continue;
    const printed = Math.abs(Number(((bill.rawDataJson ?? {}) as Record<string, unknown>).paymentsReceived ?? p.amount));
    const before = await db.statement.findFirst({
      where: { utilityAccountId: p.utilityAccountId, statementDate: { lt: bill.statementDate }, isDownPayment: false },
      orderBy: { statementDate: 'desc' }, select: { statementDate: true },
    });
    const left = await unloggedOfConfirmation(p.utilityAccountId, m[1], bill.statementDate, printed || Number(p.amount), before?.statementDate ?? null);
    if (left <= 0.01) { await db.payment.delete({ where: { id: p.id } }); removed++; }
    else if (left < Number(p.amount) - 0.01) { await db.payment.update({ where: { id: p.id }, data: { amount: left } }); reduced++; }
  }
  return { removed, reduced };
}

export async function recordConfirmedPayment(
  utilityAccountId: string,
  statementId: string,
  ex: ExtractedBillData,
): Promise<void> {
  if (ex.ledgerPayments && ex.ledgerPayments.length > 0) {
    await recordLedgerPayments(utilityAccountId, statementId, ex);
    return;
  }
  const amount = Math.abs(Number(ex.paymentsReceived ?? 0));
  if (!amount || amount <= 0.01) return;

  const marker = `[from-statement:${statementId}]`;
  // Dated the day BEFORE the statement that confirms it, not the same day.
  // The bill says the payment had already arrived when it was issued, and the
  // paid check counts payments from a statement's own date onward — dated
  // equal, the prior cycle's payment was counted against the very bill that
  // reported it, and every freshly imported bill read Paid.
  const confirmedOn = ex.statementDate ? new Date(ex.statementDate) : new Date();
  const paymentDate = new Date(confirmedOn.getTime() - 24 * 60 * 60 * 1000);
  // Which earlier bill did this payment settle? The one whose charge (or
  // open balance) matches the amount, newest first — not simply the bill
  // before this one. CR&R's Sep 1 statement confirmed $272.52 received; the
  // bill before it was the Aug 31 one for $278.26, and the $272.52 was the
  // July bill's. Position filed it under August; amount files it under July.
  const priors = await db.statement.findMany({
    where: { utilityAccountId, statementDate: { lt: confirmedOn }, id: { not: statementId }, isDownPayment: false },
    orderBy: { statementDate: 'desc' },
    take: 6,
    select: { id: true, statementDate: true, amountDue: true, pastDueCarried: true },
  });
  const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.05, b * 0.005);
  const prior = priors.find(p => p.amountDue != null && near(amount, Number(p.amountDue)))
    ?? priors.find(p => p.amountDue != null && near(amount, Number(p.amountDue) + Number(p.pastDueCarried ?? 0)))
    ?? priors[0]
    ?? null;

  const existing = await db.payment.findFirst({
    where: { utilityAccountId, notes: { contains: marker } },
  });

  // The owner may already have logged the money by hand — often split across
  // bills (one $70 card payment logged as $30 + $40). The bill's
  // "payments received" is everything received since the bill before, so what
  // is logged in that window counts toward it, however it was split; only what
  // is still missing is recorded. A single-payment match let a split payment
  // through: the confirmation recorded it again, the extra read as a credit and
  // paid the next bill, which showed Paid with nothing paid toward it.
  const remainder = await unloggedOfConfirmation(utilityAccountId, statementId, confirmedOn, amount, priors[0]?.statementDate ?? null);
  if (remainder <= 0.01) {
    if (existing) await db.payment.delete({ where: { id: existing.id } });
    return;
  }

  const data = {
    amount: remainder,
    paymentDate,
    status: 'PAID' as const,
    statementId: prior?.id ?? null,
    notes: `Confirmed by the ${ex.statementDate ?? 'imported'} statement ("Payments Received")${remainder < amount - 0.01 ? ` — $${remainder.toFixed(2)} of $${amount.toFixed(2)}; the rest is logged already` : ''}. ${marker}`,
  };

  if (existing) {
    await db.payment.update({ where: { id: existing.id }, data });
  } else {
    await db.payment.create({ data: { utilityAccountId, ...data } });
  }
  await liftMarksSettledBy(data.statementId);
}

/**
 * A ledger statement lists each payment on its own date. Each becomes its
 * own payment record, dated as printed and linked to the newest bill issued
 * on or before that date, since that is the bill the money answered. A
 * payment the owner already logged by hand for the same amount within a
 * few days is taken as the record. Re-imports update the same records, and
 * an earlier lump "payments received" record for this statement is
 * replaced, not doubled.
 */
async function recordLedgerPayments(utilityAccountId: string, statementId: string, ex: ExtractedBillData): Promise<void> {
  const rows = ex.ledgerPayments ?? [];
  const lumpMarker = `[from-statement:${statementId}]`;
  await db.payment.deleteMany({ where: { utilityAccountId, notes: { contains: lumpMarker } } });

  const bills = await db.statement.findMany({
    where: { utilityAccountId, isDownPayment: false },
    orderBy: { statementDate: 'desc' },
    select: { id: true, statementDate: true },
  });
  const DAY = 24 * 60 * 60 * 1000;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const marker = `[from-statement:${statementId}#${i + 1}]`;
    const paymentDate = new Date(`${row.date}T12:00:00Z`);
    const existing = await db.payment.findFirst({ where: { utilityAccountId, notes: { contains: marker } } });
    if (!existing) {
      // The same payment may already be on file: logged by hand, or
      // confirmed by an earlier statement that listed the same ledger line.
      const dup = await db.payment.findFirst({
        where: {
          utilityAccountId,
          amount: { gte: row.amount - 0.01, lte: row.amount + 0.01 },
          paymentDate: { gte: new Date(paymentDate.getTime() - 3 * DAY), lte: new Date(paymentDate.getTime() + 3 * DAY) },
        },
      });
      if (dup) continue;
    }
    const bill = bills.find(b => b.statementDate.getTime() <= paymentDate.getTime() && b.id !== statementId) ?? null;
    const data = {
      amount: row.amount,
      paymentDate,
      status: 'PAID' as const,
      statementId: bill?.id ?? null,
      paymentMethod: /e-?check/i.test(row.description) ? 'CHECK' : undefined,
      notes: `${row.description} — listed on the ${ex.statementDate ?? 'imported'} statement. ${marker}`,
    };
    if (existing) await db.payment.update({ where: { id: existing.id }, data });
    else await db.payment.create({ data: { utilityAccountId, ...data } });
    await liftMarksSettledBy(data.statementId);
  }
}

/**
 * The statement's own transaction table: "Previous Transaction Detail" on a
 * Westlake statement, "TRANSACTION DATE / DESCRIPTION / AMOUNT" on a
 * Mechanics Bank one, "Recent Transactions" or "Account Activity" elsewhere.
 * Read from the page-order text, where each row is one line: a date, what
 * happened, the amount, and sometimes a running balance after it (ignored).
 * The text layer is the statement itself, so rows found here replace what
 * Claude read of the table.
 */
const TXN_HEADING = /transaction\s+(?:detail|history|activity)|recent\s+(?:transactions|activity)|account\s+activity|activity\s+since|\bdate\s+description\s+amount\b/i;
const TXN_ROW = /^(\d{1,2}\/\d{1,2}\/\d{2,4})\s+(.*?[A-Za-z].*?)\s+(\(?-?\$?\s?-?[\d,]+\.\d{2}\)?(?:\s*CR)?)(?:\s+\(?-?\$?\s?[\d,]+\.\d{2}\)?)?\s*$/;

export function transactionKind(description: string): StatementTransaction['kind'] {
  const d = description.toLowerCase();
  // A payment that bounced puts the money back on the account.
  if (/payment\s+revers|revers\w*\s+(?:of\s+)?payment|returned\s+(?:payment|check|item)|protest|dishono|bounced|chargeback|\bnsf\b|insufficient/.test(d)) return 'fee';
  if (/revers|waive|refund|credit|adjust|rebate/.test(d)) return 'credit';
  if (/payment|\bpmt\b|\bpaid\b|autopay|remittance/.test(d)) return 'payment';
  if (/late|fee|penalt|charge-?off/.test(d)) return 'fee';
  return 'charge';
}

export function applyTransactionsFromText(ex: ExtractedBillData, text: string): void {
  const lines = text.split('\n').map(l => l.trim());
  const rows: StatementTransaction[] = [];
  const seen = new Set<number>();
  for (let h = 0; h < lines.length; h++) {
    if (!TXN_HEADING.test(lines[h])) continue;
    let misses = 0;
    for (let i = h + 1; i < lines.length && i < h + 60; i++) {
      const m = lines[i].replace(/\s+/g, ' ').match(TXN_ROW);
      if (!m) {
        // Rows can be interleaved with a side column's text; a long run of
        // lines that are not rows is the end of the table.
        if (++misses >= (rows.length ? 5 : 8)) break;
        continue;
      }
      misses = 0;
      if (seen.has(i)) continue;
      seen.add(i);
      const date = parseDate(m[1]);
      if (!date) continue;
      const description = m[2].trim();
      const printed = m[3];
      const magnitude = parseFloat(printed.replace(/[^\d.]/g, ''));
      if (!Number.isFinite(magnitude)) continue;
      const kind = transactionKind(description);
      const printedNegative = /-|\(|CR/i.test(printed);
      const negative = printedNegative || kind === 'payment' || kind === 'credit';
      rows.push({ date, description, amount: Number((negative ? -magnitude : magnitude).toFixed(2)), kind });
    }
  }
  if (rows.length) ex.transactions = rows;
}

/**
 * Payments in the transaction table are payments on file. Rows on the same
 * day are one payment — Mechanics Bank prints a single payment as its
 * PRINCIPAL PAYMENT and INTEREST PAYMENT halves. A statement that already
 * lists its payments as a ledger keeps that list.
 */
export function paymentsFromTransactions(ex: ExtractedBillData): void {
  if (ex.ledgerPayments?.length || !ex.transactions?.length) return;
  const DAY = 24 * 60 * 60 * 1000;
  const days = (a: string, b: string) => (new Date(b).getTime() - new Date(a).getTime()) / DAY;
  // A payment returned within a few weeks ("Protested Payment Invalid
  // Account" two days after "Payment Received", same amount) never arrived.
  const returned = ex.transactions.filter(t => t.kind === 'fee' && transactionKind(t.description) === 'fee'
    && /revers|return|protest|dishono|bounced|chargeback|nsf|insufficient/i.test(t.description));
  const bounced = new Set<StatementTransaction>();
  for (const r of returned) {
    const paid = ex.transactions.find(t => t.kind === 'payment' && !bounced.has(t)
      && Math.abs(Math.abs(t.amount) - Math.abs(r.amount)) < 0.01 && days(t.date, r.date) >= 0 && days(t.date, r.date) <= 30);
    if (paid) bounced.add(paid);
  }
  const byDate = new Map<string, { amount: number; parts: string[] }>();
  for (const t of ex.transactions) {
    if (t.kind !== 'payment' || t.amount >= 0 || bounced.has(t)) continue;
    if (ex.statementDate && t.date > ex.statementDate) continue;
    const g = byDate.get(t.date) ?? { amount: 0, parts: [] };
    g.amount += -t.amount;
    g.parts.push(`${t.description} ${Math.abs(t.amount).toFixed(2)}`);
    byDate.set(t.date, g);
  }
  if (!byDate.size) return;
  ex.ledgerPayments = [...byDate.entries()].map(([date, g]) => ({
    date, amount: Number(g.amount.toFixed(2)),
    description: g.parts.length > 1 ? `Payment (${g.parts.join(' + ')})` : g.parts[0].replace(/\s[\d.]+$/, ''),
  }));
}

/**
 * A bill that says in words that the account is in credit is in credit,
 * whatever sign the extractor gave its figures. "No payment is due. Your
 * account has a credit balance of $47.34" fixes the stated total at −47.34
 * and the account balance at −47.34; a "Total Account Balance - $47.34"
 * printed with a space after the minus does the same. Read from the PDF's
 * own text layer, so it corrects the AI path as well as the regex one —
 * the AI returned the credit as a positive 47.34, and the bill filed as a
 * $5.26 charge with no credit against it.
 */
export function applyCreditFromText(text: string, ex: ExtractedBillData): void {
  if (!text) return;
  let credit: number | null = null;
  const phrase = text.match(/credit\s+balance\s+of\s+-?\$?\s*([\d,]*\.\d{2})/i);
  if (phrase) credit = parseFloat(phrase[1].replace(/,/g, ''));
  if (credit == null) {
    const tab = findDollarNear(text, [/total\s+account\s+balance/i]);
    if (tab != null && tab < 0 && !ex.paymentPlan) credit = -tab;
  }
  if (credit == null || !(credit > 0)) return;
  ex.statedTotalDue = -credit;
  if (ex.totalAccountBalance == null || Math.abs(Math.abs(ex.totalAccountBalance) - credit) < 0.01) ex.totalAccountBalance = -credit;
  // The charge itself stays positive: the credit, not the charge, is what
  // makes nothing due.
  if (ex.amountDue != null && ex.amountDue < 0 && Math.abs(ex.amountDue + credit) < 0.01) {
    ex.amountDue = ex.currentCharges != null && ex.currentCharges > 0 ? ex.currentCharges : null;
  }
}

/**
 * One loan's statement, as a credit union prints it (SDCCU, made-up figures): a row of labels —
 * Beginning Balance · Ending Balance · Payment Amount · Past Due Amount · Total Amount Due ·
 * Payment Due Date · Annual Percentage Rate · Daily Periodic Rate · Year-To-Date Interest Charge —
 * and under it one row of values, run together in the text layer
 * ("$9,000.00$8,600.00$400.00$400.00$800.0004/30/20266.000%0.016438%$120.00"), then a table of
 * payments (posting date, transaction date, amount, fees, interest, principal, balance).
 * Read as a bill it was the total or nothing: a $400 payment with $400 past due read as an $800
 * bill with $400 carried ($1,200), a later one as $0.00, and the loan never heard of its balance.
 * Read here: the bill is the payment, the past due is carried, the total is what is asked; the
 * loan's balance, rate and payment go to the loan (services/loanStatements.ts).
 */
export function applyLoanStatementFromText(text: string, ex: ExtractedBillData): void {
  if (!text || !/beginning\s*balance/i.test(text) || !/ending\s*balance/i.test(text) || !/past\s*due\s*amount/i.test(text)
    || !/total\s*amount\s*due/i.test(text) || !/payment\s*due\s*date/i.test(text) || !/annual\s*percentage\s*rate/i.test(text)) return;
  const amt = '\\$\\s*([\\d,]+\\.\\d{2})\\s*';
  const row = new RegExp(`${amt}${amt}${amt}${amt}${amt}(\\d{1,2}\\/\\d{1,2}\\/\\d{4})\\s*([\\d.]+)\\s*%\\s*(?:[\\d.]+\\s*%\\s*)?(?:\\$\\s*([\\d,]+\\.\\d{2}))?`, 'g');
  const rows = [...text.matchAll(row)];
  if (rows.length !== 1) return;   // none, or several loans on one statement: not this reader's
  const m = rows[0]!;
  const n = (v?: string) => (v == null ? null : parseFloat(v.replace(/,/g, '')));
  const [beginningBalance, endingBalance, regularPayment, pastDue, totalDue] = [n(m[1]), n(m[2]), n(m[3]), n(m[4]), n(m[5])];
  const dueDate = parseDate(m[6]!);
  const apr = n(m[7]);
  const ytdInterest = n(m[8]);
  const description = /loan\s*-\s*\d+\s*:\s*([^\n]{3,60})/i.exec(text)?.[1]?.trim() ?? null;
  // Payments: posting date, transaction date, amount, fees, interest, principal, balance, "Payment".
  const pay = /^(\d{2}\/\d{2}\/\d{2})\s*(\d{2}\/\d{2}\/\d{2})\s*\$?\s*([\d,]*\d\.\d{2})\s*\$?\s*([\d,]*\d\.\d{2})\s*\$?\s*([\d,]*\d\.\d{2})\s*\$?\s*(-?[\d,]*\d\.\d{2})\s*\$?\s*([\d,]*\d\.\d{2})\s*(.*)$/;
  const payments: NonNullable<NonNullable<ExtractedBillData['loanStatement']>['payments']> = [];
  for (const line of text.split('\n')) {
    const p = pay.exec(line.trim());
    if (!p || !/payment/i.test(p[8] ?? '')) continue;
    const date = parseDate(p[2]!);
    if (!date) continue;
    payments.push({ date, amount: n(p[3])!, fees: n(p[4]), interest: n(p[5]), principal: Math.abs(n(p[6]) ?? 0), balance: n(p[7]) });
  }
  ex.loanStatement = { description, beginningBalance, endingBalance, regularPayment, pastDue, totalDue, dueDate, apr, ytdInterest, payments };
  // The bill's own figures, only when they add up: the payment plus what is past due is the total.
  if (regularPayment == null || totalDue == null || Math.abs(regularPayment + (pastDue ?? 0) - totalDue) > 0.02) return;
  ex.amountDue = regularPayment;
  ex.currentCharges = regularPayment;
  ex.previousBalance = pastDue ?? 0;
  ex.statedTotalDue = totalDue;
  if (dueDate) ex.dueDate = dueDate;
  ex.paymentsReceived = payments.length ? Number(payments.reduce((t, p) => t + p.amount, 0).toFixed(2)) : null;
  ex.ledgerPayments = payments.length ? payments.map(p => ({ date: p.date, amount: p.amount, description: 'Loan payment' })) : ex.ledgerPayments ?? null;
  ex.isPaid = totalDue <= 0.01;
  ex.documentKind = 'bill';
}

/**
 * A running-ledger statement (Seabreeze / CINC HOA managers): a DATE /
 * DESCRIPTION / CHARGES / CREDITS / BALANCE table opening with BALANCE
 * FORWARD, listing two or three months of assessments, fees and payments,
 * with a header box giving the Billing Date and the Amount Due. Read
 * naively it became a bill for every charge on the page, with the running
 * balance after the first payment taken as "past due" — 5,444.51 owed on
 * a statement that asked for 4,331.32.
 *
 * Read as a ledger: this period's charges are the lines dated in the
 * billing month (the 09/01 assessments for a Sep 1 billing date); the
 * carried balance is the Amount Due less those; the CREDITS column is the
 * payments, each kept on its own date. The ledger's own arithmetic — the
 * last running balance equals the Amount Due — is checked before any of
 * it is trusted.
 */
export function applyLedgerFromText(text: string, ex: ExtractedBillData): void {
  // Two shapes: Seabreeze / CINC open with BALANCE FORWARD and a CREDITS
  // column; Prescott (River Ranch) opens with "Opening Balance" and an
  // unsigned PAYMENTS column, its header saying "As Of Date".
  // pdf-parse runs Seabreeze's words together ("08/01/2026BALANCEFORWARD$3,822.35"), so no space is required.
  if (!text || !/balance\s*forward|opening\s*balance/i.test(text) || !/credits?|payments/i.test(text) || !/balance/i.test(text)) return;
  // Seabreeze's header box prints its labels apart from the values, which come on one run-together
  // line under the As of Date: "September20, 2026" / "123456654321Oct 1, 2026$2,830.00" (account
  // number, Billing Date, Amount Due). The Billing Date is the day the assessment is due.
  const MONTH_DATE = '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?\\s*\\d{1,2},?\\s*\\d{4}';
  const box = text.match(new RegExp(`(?:^|\\n)\\s*(${MONTH_DATE})\\s*\\n\\s*\\d{6,}\\s*(${MONTH_DATE})\\s*\\$?\\s*([\\d,]+\\.\\d{2})\\s*(?:\\n|$)`, 'i'));
  const spaced = (s: string) => s.replace(/([A-Za-z])(\d)/, '$1 $2').replace(/,(\d)/, ', $1');
  const boxAsOf = box ? parseDate(spaced(box[1]!)) : null;
  const boxBilling = box ? parseDate(spaced(box[2]!)) : null;
  const amountDue = box && boxAsOf && boxBilling ? parseFloat(box[3]!.replace(/,/g, '')) : findDollarNear(text, [/amount\s+due/i, /pay\s+this\s+amount/i]);
  const billingDate = boxAsOf && boxBilling ? boxAsOf : findDateNear(text, [/billing\s+date/i, /as\s+of\s+date/i]);
  const dueDate = boxAsOf && boxBilling ? boxBilling : findDateNear(text, [/due\s+date/i]);
  if (amountDue == null || !billingDate) return;

  const money = /\(?-?\$?\s*[\d,]+\.\d{2}\)?/g;
  type Row = { date: string; desc: string; charge: number; credit: number; balance: number };
  const rows: Row[] = [];
  let forward: number | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    // Prescott's text layer runs the date into the description ("07/31/202607-31-2026 …").
    const dm = line.match(/^(\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2}))\s*(.*)$/);
    if (!dm) continue;
    const date = parseDate(dm[1]);
    if (!date) continue;
    const rest = dm[2];
    const tokens = rest.match(money) ?? [];
    if (tokens.length === 0) continue;
    const num = (t: string) => parseFloat(t.replace(/[^\d.]/g, ''));
    const first = tokens[0]!;
    // Prescott repeats the date at the head of each description ("10-01-2026 HOA Assessment").
    const desc = rest.slice(0, rest.indexOf(first)).trim().replace(/^\d{1,2}-\d{1,2}-\d{2,4}\s*/, '').replace(/([a-z])([A-Z])/g, '$1 · $2');
    const balance = num(tokens[tokens.length - 1]!);
    if (/balance\s*forward|opening\s*balance/i.test(desc) && forward == null) { forward = balance; continue; }
    if (tokens.length < 2) continue;
    const amt = num(first);
    // Signed (parentheses, minus) when the statement signs it; otherwise the
    // running balance says which way the money went.
    const prev = rows.length ? rows[rows.length - 1].balance : forward;
    let isCredit = /^\(/.test(first) || /^-/.test(first.replace(/^\$/, ''));
    if (!isCredit && prev != null && Math.abs(prev - amt - balance) < 0.01 && Math.abs(prev + amt - balance) >= 0.01) isCredit = true;
    if (!isCredit && prev == null && /payment|credit|receipt/i.test(desc)) isCredit = true;
    rows.push({ date, desc, charge: isCredit ? 0 : amt, credit: isCredit ? amt : 0, balance });
  }
  if (forward == null || rows.length === 0) return;

  // The ledger must add up to what it asks for, or it is not being read right.
  let running = forward;
  for (const r of rows) running = Number((running + r.charge - r.credit).toFixed(2));
  if (Math.abs(running - amountDue) > 0.01 || Math.abs(rows[rows.length - 1].balance - amountDue) > 0.01) return;

  // This bill's charges: those dated in the month it is due for, when the
  // statement lists them ahead (Prescott bills October's assessment on a
  // 09/11 statement due 10/01); otherwise those in the billing-date month.
  // Every earlier line is carried in — the next statement lists it again,
  // and counting it as this bill's charge counted each month two or three
  // times (#193).
  const dueMonth = dueDate?.slice(0, 7);
  const billMonth = dueMonth && rows.some(r => r.charge > 0 && r.date.slice(0, 7) === dueMonth) ? dueMonth : billingDate.slice(0, 7);
  const current = rows.filter(r => r.charge > 0 && r.date.slice(0, 7) === billMonth);
  const currentTotal = Number(current.reduce((s, r) => s + r.charge, 0).toFixed(2));
  if (currentTotal <= 0) return;
  const credits = rows.filter(r => r.credit > 0);

  ex.statementDate = billingDate;
  if (box && dueDate) ex.dueDate = dueDate;
  ex.billingPeriodStart = `${billMonth}-01`;
  ex.billingPeriodEnd = new Date(Date.UTC(Number(billMonth.slice(0, 4)), Number(billMonth.slice(5, 7)), 0)).toISOString().slice(0, 10);
  ex.currentCharges = currentTotal;
  ex.amountDue = currentTotal;
  ex.statedTotalDue = amountDue;
  ex.previousBalance = Number((amountDue - currentTotal).toFixed(2));
  ex.paymentsReceived = credits.length > 0 ? Number(credits.reduce((s, r) => s + r.credit, 0).toFixed(2)) : null;
  ex.ledgerPayments = credits.map(r => ({ date: r.date, amount: r.credit, description: r.desc }));
  ex.chargeBreakdown = Object.fromEntries(current.map((r, i) => [current.filter((o, j) => j < i && o.desc === r.desc).length ? `${r.desc} (${i + 1})` : r.desc, r.charge]));
  ex.lateFee = null;
  ex.isPaid = amountDue <= 0.01;
  ex.documentKind = 'bill';
}

/**
 * A net-metering (solar) bill bills almost nothing month to month. SDG&E's
 * account summary reads "Current Charges − 49.36 / Total Amount Due $944.45"
 * while the "Net Metering Account Summary" beside it carries the real
 * energy cost: "Previous NEM YTD Balance $659.62 / Current Charges + 560.48
 * / NEM Year-to-Date Balance $1,220.10 — Payment not required for NEM
 * charges. Your account will true up on Dec 3, 2026." Read as an ordinary
 * bill, the $511.12 of charges and the $944.45 asked for could not be
 * reconciled, and the carried balance came out wrong every month.
 *
 * The energy cost stays as this period's charge (it is what the month cost,
 * and what the true-up will collect); the deferred part is recorded so what
 * is payable now is charge − deferred + carried.
 */
export function applyNetMeteringFromText(text: string, ex: ExtractedBillData): void {
  if (!text || !/net\s+metering|NEM\s+year/i.test(text)) return;
  const ytd = findDollarNear(text, [/NEM\s+year-?to-?date\s+balance/i]);
  const prevYtd = findDollarNear(text, [/previous\s+NEM\s+YTD\s+balance/i]);
  // The deferred charge is the line between them: "Current Charges + 560.48".
  let deferred: number | null = null;
  const block = text.match(/previous\s+NEM\s+YTD\s+balance[\s\S]{0,120}?current\s+charges\s*([+-]?)\s*\$?\s*([\d,]*\.\d{2})/i);
  if (block) deferred = (block[1] === '-' ? -1 : 1) * parseFloat(block[2]!.replace(/,/g, ''));
  if (deferred == null && ytd != null && prevYtd != null) deferred = Number((ytd - prevYtd).toFixed(2));
  if (deferred == null) return;

  const trueUp = findDateNear(text, [/true[\s-]*up\s+on/i, /true[\s-]*up\s+date\s*:?/i, /will\s+true[\s-]*up\s+on/i]);
  const start = findDateNear(text, [/start\s+date\s*:?/i]);
  ex.netMetering = {
    deferred: Number(deferred.toFixed(2)),
    previousYtd: prevYtd,
    ytdBalance: ytd,
    trueUpDate: trueUp,
    periodStart: start,
  };
  // What the account summary bills this month is the charge less the
  // deferred part — the California Climate Credit alone on a high-solar
  // month. If the charge came out as that billed figure, restore the cost.
  const billedNow = findDollarNear(text, [/account\s+summary[\s\S]{0,200}?current\s+charges/i]);
  if (ex.currentCharges != null && billedNow != null && Math.abs(ex.currentCharges - billedNow) < 0.01) {
    ex.currentCharges = Number((billedNow + deferred).toFixed(2));
  }
  if (ex.amountDue != null && billedNow != null && Math.abs(ex.amountDue - billedNow) < 0.01) {
    ex.amountDue = Number((billedNow + deferred).toFixed(2));
  }
  if (ex.currentCharges == null && ex.amountDue != null) ex.currentCharges = ex.amountDue;
}

/** A card statement read from its text, in the shape a bill read takes (documentKind 'credit_card_statement'). */
function cardStatementBill(c: CardTextReading): ExtractedBillData {
  return {
    providerName: c.issuer ?? c.cardName, serviceAddress: null, accountNumber: c.last4,
    statementDate: c.closingDate, dueDate: c.dueDate, billingPeriodStart: c.periodStart, billingPeriodEnd: c.closingDate,
    amountDue: c.minimumPayment, previousBalance: c.previousBalance, paymentsReceived: c.paymentsCredits, currentCharges: c.purchases,
    paymentPlanAmount: null, statedTotalDue: c.newBalance,
    documentKind: 'credit_card_statement',
    creditCard: {
      issuer: c.issuer, cardName: c.cardName, network: c.network, last4: c.last4, cardholderName: c.cardholderName,
      closingDate: c.closingDate, periodStart: c.periodStart, dueDate: c.dueDate,
      previousBalance: c.previousBalance, paymentsCredits: c.paymentsCredits, purchases: c.purchases, feesCharged: c.feesCharged, interestCharged: c.interestCharged,
      newBalance: c.newBalance, minimumPayment: c.minimumPayment, creditLimit: c.creditLimit, availableCredit: c.availableCredit, purchaseApr: c.purchaseApr,
      cashAdvanceApr: c.cashAdvanceApr, daysInCycle: c.daysInCycle, minPayoffMonths: c.minPayoffMonths, minPayoffTotal: c.minPayoffTotal,
      pastDueAmount: c.pastDueAmount, feesYtd: c.feesYtd, interestYtd: c.interestYtd, rewardsEarned: c.rewardsEarned, promotions: c.promotions,
      terms: {
        cashAdvanceLimit: c.cashAdvanceLimit, balanceTransferApr: c.balanceTransferApr, penaltyApr: c.penaltyApr,
        introApr: c.introApr, introAprType: c.introAprType, introAprEndDate: c.introAprEndDate,
        lateFee: c.lateFee, annualFee: c.annualFee, phone: c.phone, loginUrl: c.loginUrl, rewardsProgram: c.rewardsProgram, rewardsType: c.rewardsType,
      },
      transactions: c.transactions,
    },
    penaltyDate: null, amountAfterDueDate: null, agingBuckets: null,
    lateFee: null, usageValue: null, usageUnit: null, ratePlan: null, isPaid: false, utilityType: 'other',
    chargeBreakdown: null, alerts: [],
  };
}

// ── Main entry point ──────────────────────────────────────────────────────────

export async function parseBill(
  buffer: Buffer,
  filename: string,
  userId: string,
  method: 'ai' | 'regex' = 'ai',
): Promise<ParsedBill> {
  let extractedBy: 'ai' | 'text' = method === 'regex' ? 'text' : 'ai';
  let extractionNote: string | undefined;

  try {
    let extracted: ExtractedBillData;
    // A photo or scan has no text layer to parse: it is always read by
    // Claude, whatever extraction method was chosen.
    const isImage = imageMediaType(buffer) != null;
    // A PDF whose pages are pictures of text (a scan, or a portal export
    // that draws each word as an image) has nothing for the text reader.
    // It is read by Claude whatever method was chosen, and its text is
    // transcribed so the readers that work off the bill's own wording
    // still run.
    // A fillable-form statement (Westlake) keeps every figure in its form
    // fields, which no text reader sees and some renderers skip. Drawn into
    // the page, they are read like any other text — by Claude as well.
    const flattened = isImage ? null : await flattenFormFields(buffer);
    if (flattened) buffer = flattened;
    let layerText = '';
    if (!isImage) { try { layerText = flattened ? await layoutText(buffer) : (await pdfParse(buffer)).text; } catch { /* no text layer */ } }
    const scanned = !isImage && noTextLayer(layerText);
    // A credit card statement whose own summary adds up is read from its
    // text, for free, whichever method was chosen; Claude reads the rest.
    const cardText = !isImage && !scanned && /Minimum\s+Payment|Payment\s+Due\s+By/i.test(layerText)
      ? readCardStatementText(flattened ? layerText : await layoutText(buffer)) : null;
    if (cardText) {
      extractedBy = 'text';
      extracted = cardStatementBill(cardText);
    } else if (isImage) {
      extractedBy = 'ai';
      if (method === 'regex') extractionNote = 'Images are always read by Claude; text extraction needs a PDF.';
      extracted = await extractWithClaude(buffer, filename);
    } else if (method === 'regex' && !scanned) {
      extracted = await extractWithRegex(buffer, filename, flattened ? layerText : undefined);
    } else if (scanned) {
      extractedBy = 'ai';
      if (method === 'regex') extractionNote = 'No text layer (a scanned bill) — read by Claude.';
      extracted = await extractWithClaude(buffer, filename);
    } else {
      try {
        extracted = await extractWithClaude(buffer, filename);
      } catch (aiErr) {
        // A PDF the API refuses to open can often still be read locally: the
        // regex extractor runs on the text layer and does not care about
        // encryption flags or producer quirks. Losing the bill entirely is a
        // worse outcome than extracting it less accurately, so fall back
        // rather than fail. Errors that are about credentials or quota are
        // rethrown — retrying those as regex would silently mask a broken key.
        const message = aiErr instanceof Error ? aiErr.message : String(aiErr);
        if (!/not valid|Cannot read |could not be processed|unsupported|maximum of \d+ PDF pages/i.test(message)) throw aiErr;
        console.warn(`[PDFImport] ${filename}: AI extraction unavailable (${message}) — falling back to text extraction.`);
        // Record the downgrade rather than only logging it. Until now this was
        // a server-side console line, so an import run with AI extraction on
        // could quietly file some bills through the text path — with no charge
        // breakdown, an inferred billing period, and the whole balance read as
        // the month's charge — and nothing on screen said which ones.
        extractedBy = 'text';
        extractionNote = message;
        extracted = await extractWithRegex(buffer, filename, flattened ? layerText : undefined);
      }
    }
    // Some bills print no issue date at all — Fallbrook PUD gives only a due
    // date and a service period. Without this, the statement date fell back to
    // the day of import, so thirty statements imported together all read
    // "billed Sep 4" and sorted in arbitrary order. A cycle is billed when it
    // ends; the period end is the honest stand-in.
    if (!extracted.statementDate && extracted.billingPeriodEnd) {
      extracted.statementDate = extracted.billingPeriodEnd;
    }
    // A document with new charges is a bill, whatever banner it wears. EDCO
    // prints "PAST DUE — SUBJECT TO SUSPENSION" across a regular invoice that
    // also bills the next two months of service; classified as a notice it
    // was attached instead of filed, and the cycle went missing. The
    // classification is only trusted when the document truly bills nothing.
    // A late payment penalty the notice itself adds is not a new period's service: Vista Irrigation
    // District's late notice charges $20 and bills nothing else, and read as a bill it became a fake month.
    const onlyPenalty = (extracted.currentCharges ?? 0) > 0 && extracted.lateFee != null
      && (extracted.currentCharges ?? 0) <= Math.abs(extracted.lateFee) + 0.01;
    if (extracted.documentKind === 'past_due_notice'
        && (((extracted.currentCharges ?? 0) > 0 && !onlyPenalty) || extracted.billingPeriodStart || extracted.billingPeriodEnd)) {
      extracted.documentKind = 'bill';
    }
    // A card statement keeps its figures as read: the fixers below are for
    // utility bills, and the Home Depot card's "a credit balance of $1.00 or
    // more" notice turned a $40.00 credit into a $1.00 one.
    const isCard = extracted.documentKind === 'credit_card_statement';
    if (!isCard) repairMisreadPeriodYear(extracted);
    // The text layer settles what the figures cannot: a bill in credit.
    // A scanned PDF's text is transcribed by Claude; if that fails, the
    // figures stand as read.
    let text = layerText;
    if (scanned) {
      try { text = await transcribeWithClaude(buffer, filename); }
      catch (e) { console.warn(`[PDFImport] ${filename}: transcription failed (${e instanceof Error ? e.message : e})`); text = ''; }
    }
    if (text && !isCard) {
      try {
        if (!extracted.providerWebsite) extracted.providerWebsite = websiteFromText(text);
        applyLedgerFromText(text, extracted);
        applyLoanStatementFromText(text, extracted);
        applyNetMeteringFromText(text, extracted);
        applyCreditFromText(text, extracted);
        applyLoanGroupsFromText(extracted, text);
        applyInsuranceFromText(extracted, text);
        applyPayInFullFromText(extracted, text);
        applyCancellationNoticeFromText(extracted, text);
        applyLateNoticeFromText(extracted, text);
        applyPremiumFinanceFromText(extracted, text);
        applyBalanceForwardFromText(text, extracted);
        applyStudentLoanFromText(text, extracted);
      } catch { /* an unreadable text layer changes nothing */ }
      // A statement's transaction table, read in page order so each row's
      // date, description and amount sit on one line.
      try {
        const rowsText = scanned || flattened ? text : await layoutText(buffer);
        applyTransactionsFromText(extracted, rowsText);
        applyAdjustmentChargesFromText(extracted, rowsText);
        // Label and amount side by side: only the page-ordered text keeps them on one line.
        applyPreviousBalanceBoxFromText(rowsText, extracted);
        applyIidFromText(rowsText, extracted);
        applyBalanceLedgerFromText(rowsText, extracted);
        applyPremiumBreakdownFromText(extracted, rowsText);
      } catch { /* the table stays as Claude read it */ }
    }
    if (!isCard) {
      paymentsFromTransactions(extracted);
      // A screenshot has no text layer; what Claude read of a premium finance
      // ledger is shaped here.
      shapePremiumFinance(extracted);
      reconcileWithStatedTotal(extracted);
      sanitiseLateFee(extracted);
      sanitiseCurrentCharges(extracted);
      derivePaymentPlanFromBreakdown(extracted);
    }
    const match     = await matchToAccount(extracted, userId);
    // A bill for a period the owner entered by hand, with a different
    // amount, waits for the owner's choice instead of overwriting it.
    if (match.utilityAccountId && (extracted.documentKind ?? 'bill') === 'bill') {
      try {
        const cmp = await compareWithOwner(match.utilityAccountId, extracted);
        if (cmp.kind === 'conflict') match.conflict = cmp.conflict;
      } catch { /* the comparison is advisory */ }
    }
    return { filename, extracted, match, extractedBy, extractionNote };
  } catch (err) {
    console.error(`[PDFImport] Error parsing ${filename}:`, err instanceof Error ? err.message : err);
    return {
      filename,
      extracted: {
        providerName: null, serviceAddress: null, accountNumber: null,
        statementDate: null, dueDate: null, billingPeriodStart: null,
        billingPeriodEnd: null, amountDue: null, previousBalance: null,
        paymentsReceived: null, currentCharges: null, paymentPlanAmount: null, statedTotalDue: null, totalAccountBalance: null, paymentPlan: null, insurance: null,
        penaltyDate: null, amountAfterDueDate: null, agingBuckets: null,
        lateFee: null, usageValue: null,
        usageUnit: null, ratePlan: null, isPaid: false,
        utilityType: 'other', chargeBreakdown: null, alerts: [],
      },
      match: {
        confidence: 'none', method: 'parse_error',
        utilityAccountId: null, propertyId: null,
        propertyName: null, providerName: null,
      },
      extractedBy,
      extractionNote,
      error: err instanceof Error ? err.message : 'Unknown error',
    };
  }
}

/**
 * A bill with a net-metering summary marks its account as a true-up account
 * and keeps the next true-up date current. Only the newest bill may move
 * the date; an older bill imported later must not roll it back.
 */
export async function syncTrueUpFromBill(utilityAccountId: string, ex: ExtractedBillData): Promise<void> {
  const nem = ex.netMetering;
  if (!nem) return;
  const billDate = ex.statementDate ? new Date(ex.statementDate) : new Date();
  const newer = await db.statement.findFirst({ where: { utilityAccountId, statementDate: { gt: billDate }, isDownPayment: false }, select: { id: true } });
  await db.utilityAccount.update({
    where: { id: utilityAccountId },
    data: { hasTrueUp: true, ...(!newer && nem.trueUpDate ? { trueUpDate: new Date(nem.trueUpDate) } : {}) },
  });
}
