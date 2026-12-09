/**
 * The pure parts of a property's files (services/propertyFiles.ts): which
 * drawer each kind of file goes in, how a bill's month is named, and the
 * reference a file is opened by.
 */

/** The drawers on the property's Documents tab; the first ten match an uploaded document's category. */
export type FileCategory =
  | 'TAX' | 'UTILITY' | 'INSURANCE' | 'HOA' | 'LOAN' | 'LEASE' | 'LEGAL' | 'EXPENSE_RECEIPT' | 'MAINTENANCE' | 'OTHER'
  | 'APPLICATION' | 'IDENTITY' | 'SCREENING' | 'CONTRACT' | 'COURT_FILING' | 'CORRESPONDENCE';

/** Where a file came from, and so how it is opened. */
export type FileKind =
  | 'document'          // uploaded or scanned on its own (documents)
  | 'tax-bill'          // a tax year's bill (tax_assessments.documentS3Key)
  | 'tax-document'      // a 1098, a 1099 … filed for the property (tax_documents.documents[n])
  | 'statement'         // a bill's PDF (statements.pdfS3Key)
  | 'service-notice'    // a shut-off or cancellation notice (service_notices.pdfS3Key)
  | 'lease'             // the lease agreement (leases.documentUrl)
  | 'rent-notice'       // a 3-day notice, drawn when opened (rent_notices)
  | 'expense'           // an expense's receipt or invoice (expenses.documentUrl)
  | 'repair'            // an improvement's paperwork (improvements.documentUrl)
  | 'repair-photo'      // a repair request's photo (maintenance_requests.photoKeys[n])
  | 'policy'            // an insurance policy's document (insurance_policies.documentUrl)
  | 'compliance'        // a citation or inspection's pages (compliance_items.documents[n])
  | 'legal'             // a legal matter's document (legal_matters.documentUrl)
  | 'manager-statement';// a property manager's monthly statement with lines for this property

export interface PropertyFile {
  /** `<kind>:<id>` or `<kind>:<id>:<n>`: what GET …/files/open takes. */
  ref: string;
  kind: FileKind;
  category: FileCategory;
  title: string;
  /** The amount, the account, what it is for. */
  detail: string | null;
  /** YYYY-MM-DD: the bill's date, the tax year's first installment, when it was added. */
  date: string | null;
  /** Files of one account or one tax year together ("SDG&E ···1234"). */
  group: string | null;
  /** The property page's tab the record behind it lives on. */
  tab: string | null;
  /** Uploaded on its own, so it can be deleted here. */
  uploaded: boolean;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const iso = (d: Date | string | null | undefined) => (d == null ? '' : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10));

/** "Nov 2026" from a day, without the time zone moving it. */
export function monthName(d: Date | string | null | undefined): string {
  const s = iso(d);
  const m = s.match(/^(\d{4})-(\d{2})/);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '';
}

/**
 * The month a bill is labelled by, as the Bills grid places it (frontend
 * lib/date.ts billMonthLabel): the month it is due; without a due date the
 * later of the month it was issued and the month it covers.
 */
export function billMonth(s: { statementDate?: Date | string | null; billingPeriodEnd?: Date | string | null; dueDate?: Date | string | null }): string {
  if (s.dueDate) return monthName(s.dueDate);
  const issued = iso(s.statementDate).slice(0, 7);
  const covers = iso(s.billingPeriodEnd).slice(0, 7);
  return monthName(issued && covers ? (covers > issued ? s.billingPeriodEnd : s.statementDate) : (s.statementDate || s.billingPeriodEnd));
}

/** The drawer an account's bills go in. */
export function accountCategory(category: string): FileCategory {
  switch (category) {
    case 'INSURANCE': return 'INSURANCE';
    case 'HOA': return 'HOA';
    case 'TAXES': return 'TAX';
    case 'LOAN': return 'LOAN';
    case 'CREDIT_CARD': return 'OTHER';
    default: return 'UTILITY';
  }
}

/** An uploaded document's category, as a drawer. */
export function documentCategory(category: string): FileCategory {
  return category as FileCategory;
}

const KINDS: FileKind[] = ['document', 'tax-bill', 'tax-document', 'statement', 'service-notice', 'lease', 'rent-notice', 'expense', 'repair',
  'repair-photo', 'policy', 'compliance', 'legal', 'manager-statement'];

export function fileRef(kind: FileKind, id: string, n?: number): string {
  return n == null ? `${kind}:${id}` : `${kind}:${id}:${n}`;
}

/** A ref back into its kind, id and page; null for anything else. */
export function parseRef(ref: string): { kind: FileKind; id: string; n: number | null } | null {
  const m = /^([a-z-]+):([A-Za-z0-9_-]{1,64})(?::(\d{1,3}))?$/.exec(ref ?? '');
  if (!m || !KINDS.includes(m[1] as FileKind)) return null;
  return { kind: m[1] as FileKind, id: m[2], n: m[3] != null ? Number(m[3]) : null };
}

/** A stored value that is a link someone typed, not a key in Sollux's storage. */
export function isLink(v: string): boolean {
  return /^https?:\/\//i.test(v);
}

/** Newest first; undated last; then by title. */
export function sortFiles(files: PropertyFile[]): PropertyFile[] {
  return [...files].sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.title.localeCompare(b.title));
}

/** YYYY-MM-DD, or null. */
export const dayOf = (d: Date | string | null | undefined): string | null => iso(d) || null;

/** "Nov 15, 2026" from a day, without the time zone moving it. */
export function dayName(d: Date | string | null | undefined): string {
  const m = iso(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : '';
}
