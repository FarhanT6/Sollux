/**
 * To-dos: the pure parts (services/todos.ts holds the rest). How Sollux can tell from its own records that
 * a to-do is done (`TodoCheck`), the words for it, a check proposed by the email reader made safe (only ids
 * the owner has), the email reader's answer cleaned, and when a to-do Sollux cannot check is put to the owner.
 */

export const TODO_CATEGORIES = ['BILL', 'REPAIR', 'TENANT', 'TAX', 'INSURANCE', 'LOAN', 'LEGAL', 'PAPERWORK', 'OTHER'] as const;
export const TODO_PRIORITIES = ['HIGH', 'NORMAL', 'LOW'] as const;
export type TodoCategory = typeof TODO_CATEGORIES[number];
export type TodoPriority = typeof TODO_PRIORITIES[number];

/** What in Sollux's records shows a to-do done. */
export type TodoCheck =
  /** A payment of at least `amount` (any, when none) logged on the account since `since`. */
  | { kind: 'account_paid'; utilityAccountId: string; amount?: number | null; since: string }
  /** The account owes nothing past due any more (the Bills page's own figure). */
  | { kind: 'account_current'; utilityAccountId: string }
  /** A statement on the account filed since `since`. */
  | { kind: 'statement_filed'; utilityAccountId: string; since: string }
  /** The shut-off / cancellation / past-due notice closed. */
  | { kind: 'notice_resolved'; noticeId: string }
  /** The tax year's installment (or the whole year) paid. */
  | { kind: 'tax_paid'; taxAssessmentId: string; installment?: 1 | 2 | null }
  /** The policy runs past `expiration`, or another active policy on the property does. */
  | { kind: 'policy_renewed'; policyId: string; expiration: string }
  /** The lease ends after `endDate`, has no end date any more, or is no longer active. */
  | { kind: 'lease_renewed'; leaseId: string; endDate: string }
  /** The repair request completed or cancelled. */
  | { kind: 'repair_closed'; repairId: string }
  /** The loan's payment for `month` (YYYY-MM) logged. */
  | { kind: 'loan_paid'; loanId: string; month: string; amount?: number | null }
  /** The lease's rent for `month` (YYYY-MM) received. */
  | { kind: 'rent_received'; leaseId: string; month: string; amount?: number | null }
  /** A document filed on the property since `since`, naming one of `words` when given. */
  | { kind: 'document_added'; propertyId: string; since: string; words?: string[] };

export type CheckKind = TodoCheck['kind'];
export const CHECK_KINDS: CheckKind[] = ['account_paid', 'account_current', 'statement_filed', 'notice_resolved', 'tax_paid', 'policy_renewed', 'lease_renewed', 'repair_closed', 'loan_paid', 'rent_received', 'document_added'];

/** The owner's own ids, by kind, that a check may name. */
export interface KnownIds {
  properties: Set<string>;
  accounts: Set<string>;
  leases: Set<string>;
  loans: Set<string>;
  policies: Set<string>;
  notices: Set<string>;
  repairs: Set<string>;
  taxYears: Set<string>;
}

const iso = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const month = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}/.test(v) ? v.slice(0, 7) : null);
const amount = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) || Number(v) <= 0 ? null : Math.round(Number(v) * 100) / 100);
const words = (v: unknown) => (Array.isArray(v) ? v.filter((w): w is string => typeof w === 'string' && w.trim().length >= 3).map(w => w.trim().slice(0, 40)).slice(0, 6) : undefined);

/** A check from outside (the owner's form, the email reader) made safe: only ids the owner has, dates and amounts as they must be. */
export function cleanCheck(raw: unknown, known: KnownIds, today: string): TodoCheck | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = (k: string) => (typeof r[k] === 'string' ? r[k] as string : '');
  switch (r.kind) {
    case 'account_paid': return known.accounts.has(id('utilityAccountId')) ? { kind: 'account_paid', utilityAccountId: id('utilityAccountId'), amount: amount(r.amount), since: iso(r.since) ?? today } : null;
    case 'account_current': return known.accounts.has(id('utilityAccountId')) ? { kind: 'account_current', utilityAccountId: id('utilityAccountId') } : null;
    case 'statement_filed': return known.accounts.has(id('utilityAccountId')) ? { kind: 'statement_filed', utilityAccountId: id('utilityAccountId'), since: iso(r.since) ?? today } : null;
    case 'notice_resolved': return known.notices.has(id('noticeId')) ? { kind: 'notice_resolved', noticeId: id('noticeId') } : null;
    case 'tax_paid': return known.taxYears.has(id('taxAssessmentId')) ? { kind: 'tax_paid', taxAssessmentId: id('taxAssessmentId'), installment: r.installment === 1 || r.installment === 2 ? r.installment : null } : null;
    case 'policy_renewed': { const e = iso(r.expiration); return known.policies.has(id('policyId')) && e ? { kind: 'policy_renewed', policyId: id('policyId'), expiration: e } : null; }
    case 'lease_renewed': { const e = iso(r.endDate); return known.leases.has(id('leaseId')) && e ? { kind: 'lease_renewed', leaseId: id('leaseId'), endDate: e } : null; }
    case 'repair_closed': return known.repairs.has(id('repairId')) ? { kind: 'repair_closed', repairId: id('repairId') } : null;
    case 'loan_paid': { const m = month(r.month); return known.loans.has(id('loanId')) && m ? { kind: 'loan_paid', loanId: id('loanId'), month: m, amount: amount(r.amount) } : null; }
    case 'rent_received': { const m = month(r.month); return known.leases.has(id('leaseId')) && m ? { kind: 'rent_received', leaseId: id('leaseId'), month: m, amount: amount(r.amount) } : null; }
    case 'document_added': return known.properties.has(id('propertyId')) ? { kind: 'document_added', propertyId: id('propertyId'), since: iso(r.since) ?? today, ...(words(r.words) ? { words: words(r.words) } : {}) } : null;
    default: return null;
  }
}

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthName = (m: string) => new Date(`${m}-15T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** How Sollux will know, in words. `name` gives each linked thing's name (the account's company, the lease's unit…). */
export function checkWords(c: TodoCheck, name: (kind: 'account' | 'lease' | 'loan' | 'policy' | 'notice' | 'repair' | 'tax', id: string) => string): string {
  switch (c.kind) {
    case 'account_paid': return `Done when a payment${c.amount ? ` of ${money(c.amount)}` : ''} to ${name('account', c.utilityAccountId)} is logged`;
    case 'account_current': return `Done when ${name('account', c.utilityAccountId)} has nothing past due`;
    case 'statement_filed': return `Done when a new ${name('account', c.utilityAccountId)} statement is on file`;
    case 'notice_resolved': return `Done when ${name('notice', c.noticeId)} is settled`;
    case 'tax_paid': return `Done when ${c.installment ? `installment ${c.installment} of ` : ''}${name('tax', c.taxAssessmentId)} is paid`;
    case 'policy_renewed': return `Done when ${name('policy', c.policyId)} is renewed past its end date`;
    case 'lease_renewed': return `Done when the lease for ${name('lease', c.leaseId)} is renewed or ended`;
    case 'repair_closed': return `Done when the repair "${name('repair', c.repairId)}" is completed`;
    case 'loan_paid': return `Done when ${name('loan', c.loanId)}'s ${monthName(c.month)} payment is logged`;
    case 'rent_received': return `Done when ${monthName(c.month)} rent for ${name('lease', c.leaseId)} is received`;
    case 'document_added': return `Done when a document${c.words?.length ? ` mentioning ${c.words.join(' or ')}` : ''} is filed on the property`;
  }
}

const STOP = new Set(['the', 'a', 'an', 'to', 'for', 'of', 'and', 'or', 'on', 'at', 'in', 'by', 'with', 'your', 'my', 'is', 'be', 'it', 'this', 'that', 'from', 'about']);
const tokens = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9$.\s]/g, ' ').split(/\s+/).filter(w => w.length > 1 && !STOP.has(w)));
/** Two to-dos that say the same thing (a reminder email about one inspection, sent twice). */
export function sameTodo(a: string, b: string): boolean {
  const x = tokens(a), y = tokens(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.min(x.size, y.size) >= 0.8 && both / Math.max(x.size, y.size) >= 0.6;
}

const DAY = 86_400_000;
/**
 * A to-do Sollux cannot check is put to the owner once its date has passed (a day's grace): done, or not?
 * Turned down, it is asked again a week later at the soonest.
 */
export function askOwnerNow(t: { status: string; checkJson: unknown; dueDate: Date | null; deniedAt: Date | null; deniedEvidence: string | null }, now: Date): boolean {
  if (t.status !== 'OPEN' || t.checkJson || !t.dueDate) return false;
  if (t.dueDate.getTime() + DAY > now.getTime()) return false;
  return !(t.deniedEvidence === DUE_PASSED && t.deniedAt && now.getTime() - t.deniedAt.getTime() < 7 * DAY);
}
/** The evidence recorded when Sollux asks because the date passed. */
export const DUE_PASSED = 'due date passed';

/**
 * Words that say a thing is not done. The email reader once listed a to-do as done and gave as its evidence that
 * another alert "is a continuation, not new evidence of resolution — no closure shown, kept open": the owner was
 * asked "An email says it is done — is it?". When in doubt the to-do simply stays open.
 */
const NOT_DONE = [
  /\b(?:not|never|isn['’]?t|wasn['’]?t|hasn['’]?t been|has not been|yet to be) (?:yet |been |fully |actually |currently )*(?:done|resolved|completed?|closed|finished|settled|fixed|repaired|approved|paid)\b/i,
  /\b(?:no|not|without|lacks?) (?:any |a |new |clear |real |further )*(?:evidence|proof|sign|indication|confirmation|mention) (?:of|that)\b.{0,60}\b(?:resol|clos|complet|done|finish|fix|paid|payment|settl)/i,
  /\bno (?:closure|resolution|completion)\b/i,
  /\b(?:still|remains?|stays?|stay(?:ing)?|kept|keep(?:ing)?|left|leave) (?:it |this |the (?:task|to-?do|item) |as )?(?:open|ongoing|unresolved|outstanding|unpaid|pending|overdue|needed|required)\b/i,
  /\bunresolved\b/i,
];
export function saysNotDone(evidence: string): boolean { return NOT_DONE.some(r => r.test(evidence)); }

export interface EmailTodo {
  email: number; propertyId: string | null; title: string; detail: string | null; dueDate: string | null;
  priority: TodoPriority; category: TodoCategory; check: TodoCheck | null;
  links: { utilityAccountId?: string; leaseId?: string; loanId?: string; policyId?: string; repairId?: string; taxAssessmentId?: string };
}
export interface EmailDone { email: number; taskId: string; evidence: string }

/**
 * The email reader's answer, made safe: the email it names exists, ids are the owner's, words are trimmed; one
 * listed as done only when it says the thing is finished and its evidence does not say otherwise.
 */
export function cleanEmailTodos(raw: unknown, emails: number, known: KnownIds, openTasks: Set<string>, today: string): { tasks: EmailTodo[]; done: EmailDone[] } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const n = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= emails ? Number(v) : null);
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const own = (set: Set<string>, v: unknown) => (typeof v === 'string' && set.has(v) ? v : undefined);
  const tasks: EmailTodo[] = [];
  for (const t of Array.isArray(r.tasks) ? r.tasks : []) {
    if (!t || typeof t !== 'object') continue;
    const o = t as Record<string, unknown>;
    const email = n(o.email), title = str(o.title, 140);
    if (!email || !title) continue;
    const links = {
      utilityAccountId: own(known.accounts, o.utilityAccountId), leaseId: own(known.leases, o.leaseId), loanId: own(known.loans, o.loanId),
      policyId: own(known.policies, o.policyId), repairId: own(known.repairs, o.repairId), taxAssessmentId: own(known.taxYears, o.taxAssessmentId),
    };
    tasks.push({
      email, title, detail: str(o.detail, 600), dueDate: iso(o.dueDate),
      propertyId: own(known.properties, o.propertyId) ?? null,
      priority: (TODO_PRIORITIES as readonly string[]).includes(String(o.priority)) ? o.priority as TodoPriority : 'NORMAL',
      category: (TODO_CATEGORIES as readonly string[]).includes(String(o.category)) ? o.category as TodoCategory : 'OTHER',
      check: cleanCheck(o.check, known, today),
      links: Object.fromEntries(Object.entries(links).filter(([, v]) => v)) as EmailTodo['links'],
    });
  }
  const done: EmailDone[] = [];
  for (const d of Array.isArray(r.done) ? r.done : []) {
    if (!d || typeof d !== 'object') continue;
    const o = d as Record<string, unknown>;
    const email = n(o.email), evidence = str(o.evidence, 300);
    if (o.finished !== true || (evidence && saysNotDone(evidence))) continue;
    if (email && evidence && typeof o.taskId === 'string' && openTasks.has(o.taskId)) done.push({ email, taskId: o.taskId, evidence });
  }
  return { tasks, done };
}
