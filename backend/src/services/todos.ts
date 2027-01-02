/**
 * To-dos for each property (`property_tasks`): the owner's own, ones read from emails (ai/todoReader.ts) and
 * ones made from Sollux's records (`syncRecordTodos`: a shut-off notice, a tax installment coming due, a
 * policy or lease ending, an open repair, a bill past due). Each that Sollux can check against its records
 * (`checkJson`, lib/todoChecks.ts) is marked done when they show it (`verifyTodos`); what it cannot confirm —
 * an email that says it is done, a date passed on one it cannot check — waits for the owner: approve (done)
 * or deny (still to do; that evidence is not asked about again).
 */
import { Prisma, type PropertyTask } from '@prisma/client';
import { db } from '../config/db';
import { askOwnerNow, checkWords, cleanCheck, DUE_PASSED, sameTodo, saysNotDone, type KnownIds, type TodoCheck, TODO_CATEGORIES, TODO_PRIORITIES } from '../lib/todoChecks';
import { recordsVersion } from '../lib/recordChanges';

const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const short = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** Every id of the owner's that a to-do may point at. */
export async function knownIdsFor(userId: string): Promise<KnownIds> {
  const ids = (rows: { id: string }[]) => new Set(rows.map(r => r.id));
  const [properties, accounts, leases, loans, policies, notices, repairs, taxYears] = await Promise.all([
    db.property.findMany({ where: { userId }, select: { id: true } }),
    db.utilityAccount.findMany({ where: { property: { userId } }, select: { id: true } }),
    db.lease.findMany({ where: { unit: { property: { userId } } }, select: { id: true } }),
    db.loan.findMany({ where: { userId }, select: { id: true } }),
    db.insurancePolicy.findMany({ where: { property: { userId } }, select: { id: true } }),
    db.serviceNotice.findMany({ where: { userId }, select: { id: true } }),
    db.maintenanceRequest.findMany({ where: { ownerUserId: userId }, select: { id: true } }),
    db.taxAssessment.findMany({ where: { property: { userId } }, select: { id: true } }),
  ]);
  return { properties: ids(properties), accounts: ids(accounts), leases: ids(leases), loans: ids(loans), policies: ids(policies), notices: ids(notices), repairs: ids(repairs), taxYears: ids(taxYears) };
}

const monthRange = (m: string) => {
  const start = new Date(`${m}-01T00:00:00Z`);
  return { start, end: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) };
};

const paidWords = (pays: { amount: unknown; paymentDate: Date }[]) => {
  const sum = pays.reduce((s, p) => s + Number(p.amount), 0);
  return `${pays.length === 1 ? `A payment of ${money(sum)}` : `${pays.length} payments, ${money(sum)} in all,`} logged ${short(pays[pays.length - 1].paymentDate)}`;
};

/** What in the records shows the to-do done, in words; null while nothing does. `since`: when the to-do was made. */
export async function evaluateCheck(userId: string, c: TodoCheck, ctx: { pastDue: () => Promise<Map<string, number>>; since?: Date }): Promise<string | null> {
  switch (c.kind) {
    case 'account_paid': {
      const pays = await db.payment.findMany({
        where: { utilityAccountId: c.utilityAccountId, utilityAccount: { property: { userId } }, status: { in: ['PAID', 'PARTIAL'] }, paymentDate: { gte: new Date(`${c.since}T00:00:00Z`) } },
        select: { amount: true, paymentDate: true }, orderBy: { paymentDate: 'asc' },
      });
      const sum = pays.reduce((s, p) => s + Number(p.amount), 0);
      return !pays.length || sum + 1 < (c.amount ?? 0.01) ? null : paidWords(pays);
    }
    case 'account_current': {
      const owed = (await ctx.pastDue()).get(c.utilityAccountId) ?? 0;
      if (owed >= 1) return null;
      // The payment that settled it, when one was logged since the to-do was made.
      const pays = ctx.since ? await db.payment.findMany({
        where: { utilityAccountId: c.utilityAccountId, utilityAccount: { property: { userId } }, status: { in: ['PAID', 'PARTIAL'] }, createdAt: { gte: ctx.since } },
        select: { amount: true, paymentDate: true }, orderBy: { paymentDate: 'asc' },
      }) : [];
      return pays.length ? `${paidWords(pays)}. Nothing past due on the account now` : 'Nothing past due on the account now';
    }
    case 'statement_filed': {
      const s = await db.statement.findFirst({ where: { utilityAccountId: c.utilityAccountId, utilityAccount: { property: { userId } }, createdAt: { gte: new Date(`${c.since}T00:00:00Z`) }, isScheduled: false }, orderBy: { statementDate: 'desc' }, select: { statementDate: true } });
      return s ? `The statement dated ${short(s.statementDate)} is on file` : null;
    }
    case 'notice_resolved': {
      const n = await db.serviceNotice.findFirst({ where: { id: c.noticeId, userId }, select: { status: true, resolvedReason: true } });
      return n && n.status !== 'OPEN' ? (n.resolvedReason ? `The notice is closed: ${n.resolvedReason}` : 'The notice is closed') : null;
    }
    case 'tax_paid': {
      const t = await db.taxAssessment.findFirst({ where: { id: c.taxAssessmentId, property: { userId } }, select: { status: true, installment1Paid: true, installment2Paid: true, taxYear: true } });
      if (!t) return null;
      if (t.status === 'PAID') return `The ${t.taxYear} tax year is paid`;
      const paid = c.installment === 1 ? t.installment1Paid : c.installment === 2 ? t.installment2Paid : null;
      return paid ? `Installment ${c.installment} of ${t.taxYear} paid ${short(paid)}` : null;
    }
    case 'policy_renewed': {
      const old = new Date(`${c.expiration}T00:00:00Z`);
      const p = await db.insurancePolicy.findFirst({ where: { id: c.policyId, property: { userId } }, select: { expirationDate: true, propertyId: true, policyType: true } });
      if (!p) return null;
      if (p.expirationDate && p.expirationDate > old) return `The policy now runs to ${short(p.expirationDate)}`;
      const next = await db.insurancePolicy.findFirst({ where: { propertyId: p.propertyId, policyType: p.policyType, isActive: true, id: { not: c.policyId }, expirationDate: { gt: old } }, select: { carrier: true, expirationDate: true } });
      return next ? `${next.carrier}'s policy runs to ${short(next.expirationDate!)}` : null;
    }
    case 'lease_renewed': {
      const l = await db.lease.findFirst({ where: { id: c.leaseId, unit: { property: { userId } } }, select: { endDate: true, status: true } });
      if (!l) return null;
      if (l.status !== 'ACTIVE') return `The lease is ${l.status.toLowerCase()}`;
      if (!l.endDate) return 'The lease runs month to month now';
      return l.endDate > new Date(`${c.endDate}T00:00:00Z`) ? `The lease now ends ${short(l.endDate)}` : null;
    }
    case 'repair_closed': {
      const r = await db.maintenanceRequest.findFirst({ where: { id: c.repairId, ownerUserId: userId }, select: { status: true, completedAt: true } });
      return r && (r.status === 'COMPLETED' || r.status === 'CANCELLED') ? (r.status === 'COMPLETED' ? `Completed${r.completedAt ? ` ${short(r.completedAt)}` : ''}` : 'The repair request was cancelled') : null;
    }
    case 'loan_paid': {
      const { start, end } = monthRange(c.month);
      const loan = await db.loan.findFirst({ where: { id: c.loanId, userId }, select: { monthlyPayment: true } });
      if (!loan) return null;
      const pays = await db.loanPayment.findMany({ where: { loanId: c.loanId, OR: [{ periodDate: { gte: start, lt: end } }, { periodDate: null, date: { gte: start, lt: end } }] }, select: { amount: true, date: true } });
      const sum = pays.reduce((s, p) => s + Number(p.amount), 0);
      const need = c.amount ?? (loan.monthlyPayment != null ? Number(loan.monthlyPayment) : 0.01);
      return pays.length && sum + 1 >= need ? `${money(sum)} logged for the month` : null;
    }
    case 'rent_received': {
      const { start, end } = monthRange(c.month);
      const lease = await db.lease.findFirst({ where: { id: c.leaseId, unit: { property: { userId } } }, select: { rentAmount: true } });
      if (!lease) return null;
      const pays = await db.rentPayment.findMany({ where: { leaseId: c.leaseId, status: 'RECEIVED', periodDate: { gte: start, lt: end } }, select: { amount: true } });
      const sum = pays.reduce((s, p) => s + Number(p.amount), 0);
      return pays.length && sum + 1 >= (c.amount ?? Number(lease.rentAmount)) ? `${money(sum)} received for the month` : null;
    }
    case 'document_added': {
      const docs = await db.document.findMany({ where: { userId, propertyId: c.propertyId, createdAt: { gte: new Date(`${c.since}T00:00:00Z`) } }, select: { title: true, notes: true }, orderBy: { createdAt: 'desc' }, take: 50 });
      const hit = docs.find(d => !c.words?.length || c.words.some(w => `${d.title} ${d.notes ?? ''}`.toLowerCase().includes(w.toLowerCase())));
      return hit ? `"${hit.title}" was filed` : null;
    }
  }
}

/** The bill's own figure (the Bills page's): what each account has past due now. Throws when it cannot be read — "nothing read" is not "nothing past due". */
async function pastDueByAccount(userId: string): Promise<Map<string, number>> {
  const { getPaymentPriorities } = await import('./paymentPriority');
  const rows = await getPaymentPriorities(userId);
  return new Map(rows.map(r => [r.accountId, r.pastDue]));
}

const lazy = <T>(f: () => Promise<T>) => { let p: Promise<T> | null = null; return () => (p ??= f()); };

type PastDue = () => Promise<Map<string, number>>;

/**
 * Every open to-do checked against the records: done when they show it (Sollux says what showed it, and not by
 * what the owner already turned down); one it cannot check is put to the owner once its date has passed. One put
 * to the owner on an email that in fact says it is still going on goes back to open (`saysNotDone`).
 */
export async function verifyTodos(userId: string, opts: { ids?: string[]; pastDue?: PastDue } = {}): Promise<{ checked: number; done: number; asked: number }> {
  const tasks = await db.propertyTask.findMany({ where: { userId, status: { in: ['OPEN', 'REVIEW'] }, ...(opts.ids ? { id: { in: opts.ids } } : {}) } });
  const pastDue = opts.pastDue ?? lazy(() => pastDueByAccount(userId));
  const now = new Date();
  let done = 0, asked = 0;
  const seen: string[] = [];
  await Promise.all(tasks.map(async t => {
    const check = t.checkJson as TodoCheck | null;
    if (check) {
      const evidence = await evaluateCheck(userId, check, { pastDue, since: t.createdAt }).catch(() => null);
      if (evidence && evidence !== t.deniedEvidence) {
        await db.propertyTask.update({ where: { id: t.id }, data: { status: 'DONE', doneAt: now, doneBy: 'SOLLUX', doneNote: evidence, reviewReason: null, lastCheckedAt: now } });
        done++;
        return;
      }
    } else if (askOwnerNow(t, now)) {
      await db.propertyTask.update({ where: { id: t.id }, data: { status: 'REVIEW', reviewReason: `Its date (${short(t.dueDate!)}) has passed and Sollux has nothing in its records that shows it — is it done?`, reviewEvidence: DUE_PASSED, reviewAt: now, lastCheckedAt: now } });
      asked++;
      return;
    }
    if (t.status === 'REVIEW' && t.reviewEvidence && t.reviewEvidence !== DUE_PASSED && saysNotDone(t.reviewEvidence)) {
      await db.propertyTask.update({ where: { id: t.id }, data: { status: 'OPEN', reviewReason: null, reviewEvidence: null, reviewAt: null, lastCheckedAt: now } });
      return;
    }
    seen.push(t.id);
  }));
  if (seen.length) await db.propertyTask.updateMany({ where: { id: { in: seen } }, data: { lastCheckedAt: now } });
  return { checked: tasks.length, done, asked };
}

/**
 * Something says the to-do may be done (an email: "your permit was approved"). Records that show it close it;
 * otherwise the owner is asked, unless they already turned this evidence down.
 */
export async function proposeDone(userId: string, taskId: string, evidence: string): Promise<'done' | 'asked' | 'skipped'> {
  const t = await db.propertyTask.findFirst({ where: { id: taskId, userId, status: { in: ['OPEN', 'REVIEW'] } } });
  if (!t) return 'skipped';
  const check = t.checkJson as TodoCheck | null;
  const now = new Date();
  if (check) {
    const shown = await evaluateCheck(userId, check, { pastDue: lazy(() => pastDueByAccount(userId)), since: t.createdAt }).catch(() => null);
    if (shown && shown !== t.deniedEvidence) { await db.propertyTask.update({ where: { id: t.id }, data: { status: 'DONE', doneAt: now, doneBy: 'SOLLUX', doneNote: shown, reviewReason: null } }); return 'done'; }
  }
  if (t.deniedEvidence === evidence) return 'skipped';
  await db.propertyTask.update({ where: { id: t.id }, data: { status: 'REVIEW', reviewReason: check ? 'An email says it is done, but Sollux has no record of it yet — is it done?' : 'An email says it is done — is it?', reviewEvidence: evidence, reviewAt: now } });
  return 'asked';
}

export type TodoAction = 'done' | 'approve' | 'deny' | 'dismiss' | 'reopen';

/** The owner's word on a to-do. */
export async function actOnTodo(userId: string, id: string, action: TodoAction, note?: string | null): Promise<PropertyTask | null> {
  const t = await db.propertyTask.findFirst({ where: { id, userId } });
  if (!t) return null;
  const now = new Date();
  const data: Prisma.PropertyTaskUpdateInput =
    action === 'done' ? { status: 'DONE', doneAt: now, doneBy: 'OWNER', doneNote: note?.trim().slice(0, 500) || 'Marked done by you', reviewReason: null }
    : action === 'approve' ? { status: 'DONE', doneAt: now, doneBy: 'OWNER', doneNote: t.reviewEvidence && t.reviewEvidence !== DUE_PASSED ? `You confirmed it: ${t.reviewEvidence}` : 'You confirmed it is done', reviewReason: null }
    : action === 'deny' ? { status: 'OPEN', deniedEvidence: t.reviewEvidence, deniedAt: now, reviewReason: null, reviewEvidence: null, reviewAt: null }
    : action === 'dismiss' ? { status: 'DISMISSED', reviewReason: null }
    // One Sollux had closed: what it went by is turned down, or the next check would close it again at once.
    : { status: 'OPEN', doneAt: null, doneBy: null, doneNote: null, reviewReason: null, ...(t.doneBy === 'SOLLUX' ? { deniedEvidence: t.doneNote, deniedAt: now } : {}) };
  return db.propertyTask.update({ where: { id }, data });
}

export interface TodoInput {
  title: string; detail?: string | null; propertyId?: string | null; dueDate?: string | null;
  priority?: string; category?: string; check?: unknown;
  utilityAccountId?: string | null; leaseId?: string | null; loanId?: string | null; policyId?: string | null; repairId?: string | null; taxAssessmentId?: string | null;
}

class TodoError extends Error { constructor(message: string, public status = 400) { super(message); } }

/** The input made safe: the property and every linked thing must be the owner's. */
async function cleanInput(userId: string, input: Partial<TodoInput>): Promise<Prisma.PropertyTaskUncheckedUpdateInput> {
  const known = await knownIdsFor(userId);
  const own = (set: Set<string>, v: string | null | undefined, what: string) => {
    if (v == null || v === '') return null;
    if (!set.has(v)) throw new TodoError(`That ${what} is not one of yours.`, 404);
    return v;
  };
  const out: Prisma.PropertyTaskUncheckedUpdateInput = {};
  if (input.title !== undefined) { const t = input.title.trim(); if (!t) throw new TodoError('Say what needs doing.'); out.title = t.slice(0, 200); }
  if (input.detail !== undefined) out.detail = input.detail?.trim().slice(0, 2000) || null;
  if (input.propertyId !== undefined) out.propertyId = own(known.properties, input.propertyId, 'property');
  if (input.dueDate !== undefined) out.dueDate = input.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(input.dueDate) ? new Date(`${input.dueDate}T00:00:00Z`) : null;
  if (input.priority !== undefined) out.priority = (TODO_PRIORITIES as readonly string[]).includes(String(input.priority)) ? input.priority : 'NORMAL';
  if (input.category !== undefined) out.category = (TODO_CATEGORIES as readonly string[]).includes(String(input.category)) ? input.category : 'OTHER';
  if (input.utilityAccountId !== undefined) out.utilityAccountId = own(known.accounts, input.utilityAccountId, 'account');
  if (input.leaseId !== undefined) out.leaseId = own(known.leases, input.leaseId, 'lease');
  if (input.loanId !== undefined) out.loanId = own(known.loans, input.loanId, 'loan');
  if (input.policyId !== undefined) out.policyId = own(known.policies, input.policyId, 'policy');
  if (input.repairId !== undefined) out.repairId = own(known.repairs, input.repairId, 'repair');
  if (input.taxAssessmentId !== undefined) out.taxAssessmentId = own(known.taxYears, input.taxAssessmentId, 'tax year');
  if (input.check !== undefined) {
    const c = input.check == null ? null : cleanCheck(input.check, known, today());
    if (input.check != null && !c) throw new TodoError("Sollux can't check that — pick what it should look for again.");
    out.checkJson = c ? (c as unknown as Prisma.InputJsonValue) : Prisma.DbNull;
  }
  return out;
}

export async function createTodo(userId: string, input: TodoInput): Promise<PropertyTask> {
  const data = await cleanInput(userId, input);
  const t = await db.propertyTask.create({ data: { ...(data as Prisma.PropertyTaskUncheckedCreateInput), userId, title: String(data.title), source: 'OWNER' } });
  // Already done by the records? Say so at once.
  if (t.checkJson) await verifyTodos(userId, { ids: [t.id] });
  return (await db.propertyTask.findUnique({ where: { id: t.id } }))!;
}

export async function updateTodo(userId: string, id: string, input: Partial<TodoInput>): Promise<PropertyTask | null> {
  const t = await db.propertyTask.findFirst({ where: { id, userId }, select: { id: true } });
  if (!t) return null;
  const data = await cleanInput(userId, input);
  await db.propertyTask.update({ where: { id }, data });
  if (input.check) await verifyTodos(userId, { ids: [id] });
  return db.propertyTask.findUnique({ where: { id } });
}

/** One the owner added goes; one from an email or the records is dismissed, so it is not made again. */
export async function removeTodo(userId: string, id: string): Promise<boolean> {
  const t = await db.propertyTask.findFirst({ where: { id, userId }, select: { source: true } });
  if (!t) return false;
  if (t.source === 'OWNER') await db.propertyTask.delete({ where: { id } });
  else await db.propertyTask.update({ where: { id }, data: { status: 'DISMISSED' } });
  return true;
}

export interface TodoView extends Omit<PropertyTask, 'checkJson'> {
  check: TodoCheck | null;
  checkWords: string | null;
  propertyName: string | null;
  /** Names of what it points at, for its links. */
  accountName: string | null; leaseName: string | null; loanName: string | null; policyName: string | null; repairName: string | null; taxYear: string | null;
  overdue: boolean;
  /** Papers kept with it (a receipt, a confirmation) — linkedType 'PropertyTask'. */
  documents: { id: string; title: string }[];
}

/** The to-dos, with what each points at named: waiting on the owner first, then open by priority and date, then done. */
export async function listTodos(userId: string, opts: { propertyId?: string; utilityAccountId?: string; status?: 'open' | 'review' | 'done' | 'all' } = {}): Promise<TodoView[]> {
  const where: Prisma.PropertyTaskWhereInput = {
    userId,
    ...(opts.propertyId ? { propertyId: opts.propertyId === 'none' ? null : opts.propertyId } : {}),
    ...(opts.utilityAccountId ? { utilityAccountId: opts.utilityAccountId } : {}),
    ...(opts.status === 'open' ? { status: { in: ['OPEN', 'REVIEW'] } } : opts.status === 'review' ? { status: 'REVIEW' } : opts.status === 'done' ? { status: 'DONE' } : opts.status === 'all' ? {} : { status: { not: 'DISMISSED' } }),
  };
  const rows = await db.propertyTask.findMany({ where, include: { property: { select: { nickname: true, address: true } } }, orderBy: { createdAt: 'desc' }, take: 500 });
  const pick = (k: keyof PropertyTask) => [...new Set(rows.map(r => r[k] as string | null).filter((v): v is string => !!v))];
  const [accounts, leases, loans, policies, repairs, taxes, notices] = await Promise.all([
    db.utilityAccount.findMany({ where: { id: { in: pick('utilityAccountId') } }, select: { id: true, providerName: true } }),
    db.lease.findMany({ where: { id: { in: pick('leaseId') } }, select: { id: true, unit: { select: { unitLabel: true } } } }),
    db.loan.findMany({ where: { id: { in: pick('loanId') } }, select: { id: true, lender: true } }),
    db.insurancePolicy.findMany({ where: { id: { in: pick('policyId') } }, select: { id: true, carrier: true } }),
    db.maintenanceRequest.findMany({ where: { id: { in: pick('repairId') } }, select: { id: true, title: true } }),
    db.taxAssessment.findMany({ where: { id: { in: pick('taxAssessmentId') } }, select: { id: true, taxYear: true } }),
    db.serviceNotice.findMany({ where: { id: { in: pick('noticeId') } }, select: { id: true, provider: true } }),
  ]);
  const nameOf = {
    account: new Map(accounts.map(a => [a.id, a.providerName])), lease: new Map(leases.map(l => [l.id, l.unit.unitLabel])),
    loan: new Map(loans.map(l => [l.id, l.lender])), policy: new Map(policies.map(p => [p.id, `the ${p.carrier} policy`])),
    repair: new Map(repairs.map(r => [r.id, r.title])), tax: new Map(taxes.map(t => [t.id, `the ${t.taxYear} property tax`])),
    notice: new Map(notices.map(n => [n.id, n.provider ? `the ${n.provider} notice` : 'the notice'])),
  };
  // Check words name what the check points at, which may not be what the to-do links to.
  const missing = (k: keyof typeof nameOf, id: string) => nameOf[k].get(id) ?? ({ account: 'the account', lease: 'the lease', loan: 'the loan', policy: 'the policy', repair: 'the repair', tax: 'the tax year', notice: 'the notice' } as const)[k];
  const docs = rows.length ? await db.document.findMany({ where: { userId, linkedType: 'PropertyTask', linkedId: { in: rows.map(r => r.id) } }, select: { id: true, title: true, linkedId: true }, orderBy: { createdAt: 'asc' } }) : [];
  const now = Date.now();
  const views: TodoView[] = rows.map(({ checkJson, property, ...r }) => {
    const check = (checkJson as TodoCheck | null) ?? null;
    return {
      ...r, check, checkWords: check ? checkWords(check, missing) : null,
      propertyName: property ? property.nickname || property.address : null,
      accountName: r.utilityAccountId ? nameOf.account.get(r.utilityAccountId) ?? null : null,
      leaseName: r.leaseId ? nameOf.lease.get(r.leaseId) ?? null : null,
      loanName: r.loanId ? nameOf.loan.get(r.loanId) ?? null : null,
      policyName: r.policyId ? nameOf.policy.get(r.policyId) ?? null : null,
      repairName: r.repairId ? nameOf.repair.get(r.repairId) ?? null : null,
      taxYear: r.taxAssessmentId ? taxes.find(t => t.id === r.taxAssessmentId)?.taxYear ?? null : null,
      overdue: (r.status === 'OPEN' || r.status === 'REVIEW') && !!r.dueDate && r.dueDate.getTime() + DAY < now,
      documents: docs.filter(d => d.linkedId === r.id).map(d => ({ id: d.id, title: d.title })),
    };
  });
  const rankStatus: Record<string, number> = { REVIEW: 0, OPEN: 1, DONE: 2, DISMISSED: 3 };
  const rankPriority: Record<string, number> = { HIGH: 0, NORMAL: 1, LOW: 2 };
  return views.sort((a, b) => (rankStatus[a.status] - rankStatus[b.status])
    || (a.status === 'DONE' ? (b.doneAt?.getTime() ?? 0) - (a.doneAt?.getTime() ?? 0) : 0)
    || (rankPriority[a.priority] - rankPriority[b.priority])
    || ((a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity))
    || (b.createdAt.getTime() - a.createdAt.getTime()));
}

/** How many wait on the owner, are open, and are past their date — for Needs you and the menu. */
export async function todoCounts(userId: string): Promise<{ open: number; review: number; overdue: number }> {
  const [open, review, overdue] = await Promise.all([
    db.propertyTask.count({ where: { userId, status: 'OPEN' } }),
    db.propertyTask.count({ where: { userId, status: 'REVIEW' } }),
    db.propertyTask.count({ where: { userId, status: 'OPEN', dueDate: { lt: new Date(Date.now() - DAY) } } }),
  ]);
  return { open, review, overdue };
}

interface RecordTodo {
  sourceRef: string; title: string; detail?: string; propertyId: string | null; dueDate?: Date | null;
  priority: 'HIGH' | 'NORMAL' | 'LOW'; category: string; check: TodoCheck;
  links: { utilityAccountId?: string; leaseId?: string; loanId?: string; policyId?: string; noticeId?: string; repairId?: string; taxAssessmentId?: string };
  /** One open at a time for the same thing (a bill still past due next month is the same to-do). */
  family?: string;
}

/**
 * The to-dos Sollux's records already hold for each property: a shut-off or past-due notice, a tax installment
 * due within 30 days, a policy ending within 30 days, a lease ending within 60, an open repair request, and a
 * bill past due (the Bills page's own figure). Each made once (by `sourceRef`; one dismissed, or that the owner
 * marked done, is not made again) and each checked against the same records, so it closes itself when the thing
 * is done — and opens again when they stop showing it (the payment that closed it deleted, or returned). A bill
 * past due says what is past due now: what is left of it once part is paid.
 */
export async function syncRecordTodos(userId: string, opts: { pastDue?: PastDue } = {}): Promise<number> {
  const now = new Date();
  const pastDue = opts.pastDue ?? lazy(() => pastDueByAccount(userId));
  const soon = (days: number) => new Date(now.getTime() + days * DAY);
  const made: RecordTodo[] = [];

  const accounts = new Map((await db.utilityAccount.findMany({ where: { property: { userId } }, select: { id: true, propertyId: true, providerName: true, isPersonal: true, category: true } })).map(a => [a.id, a]));
  const propertyOf = (accountId: string | null) => { const a = accountId ? accounts.get(accountId) : null; return a && !a.isPersonal ? a.propertyId : null; };

  // Shut-off, cancellation and past-due notices still open.
  for (const n of await db.serviceNotice.findMany({ where: { userId, status: 'OPEN', utilityAccountId: { not: null } } })) {
    const amt = n.amountDemanded != null ? ` ${money(Number(n.amountDemanded))}` : '';
    const who = n.provider ?? accounts.get(n.utilityAccountId!)?.providerName ?? 'the provider';
    const title = n.kind === 'DISCONNECTION' ? `Pay${amt} to ${who} to stop the shut-off${n.cutoffDate ? ` on ${short(n.cutoffDate)}` : ''}`
      : n.kind === 'CANCELLATION' ? `Pay${amt} to keep the ${who} policy${n.cutoffDate ? ` (cancels ${short(n.cutoffDate)})` : ''}`
      : `Deal with ${who}'s past-due notice${amt ? ` (${amt.trim()})` : ''}`;
    made.push({ sourceRef: `notice:${n.id}`, title, detail: n.summary ?? undefined, propertyId: propertyOf(n.utilityAccountId), dueDate: n.cutoffDate, priority: 'HIGH',
      category: n.kind === 'CANCELLATION' ? 'INSURANCE' : 'BILL', check: { kind: 'notice_resolved', noticeId: n.id }, links: { noticeId: n.id, utilityAccountId: n.utilityAccountId! } });
  }

  // Tax installments coming due (or late) that the owner pays — not from escrow.
  for (const t of await db.taxAssessment.findMany({ where: { property: { userId }, status: { not: 'PAID' }, escrowLoanId: null }, select: { id: true, propertyId: true, taxYear: true, installment1Due: true, installment2Due: true, installment1Paid: true, installment2Paid: true, installment1Amount: true, installment2Amount: true } })) {
    for (const n of [1, 2] as const) {
      const due = n === 1 ? t.installment1Due : t.installment2Due;
      const paid = n === 1 ? t.installment1Paid : t.installment2Paid;
      const amt = n === 1 ? t.installment1Amount : t.installment2Amount;
      if (!due || paid || due > soon(30) || due < new Date(now.getTime() - 120 * DAY)) continue;
      made.push({ sourceRef: `tax:${t.id}:${n}`, title: `Pay the ${t.taxYear} property tax, installment ${n}${amt != null ? ` (${money(Number(amt))})` : ''}`, propertyId: t.propertyId, dueDate: due,
        priority: due.getTime() - now.getTime() < 7 * DAY ? 'HIGH' : 'NORMAL', category: 'TAX', check: { kind: 'tax_paid', taxAssessmentId: t.id, installment: n }, links: { taxAssessmentId: t.id } });
    }
  }

  // Policies ending within 30 days (or just ended).
  for (const p of await db.insurancePolicy.findMany({ where: { property: { userId }, isActive: true, expirationDate: { gte: new Date(now.getTime() - 15 * DAY), lte: soon(30) } }, select: { id: true, propertyId: true, carrier: true, policyType: true, expirationDate: true } })) {
    made.push({ sourceRef: `policy:${p.id}:${ymd(p.expirationDate!)}`, title: `Renew the ${p.carrier} ${String(p.policyType).toLowerCase().replace(/_/g, ' ')} policy (ends ${short(p.expirationDate!)})`, propertyId: p.propertyId, dueDate: p.expirationDate,
      priority: 'HIGH', category: 'INSURANCE', check: { kind: 'policy_renewed', policyId: p.id, expiration: ymd(p.expirationDate!) }, links: { policyId: p.id } });
  }

  // Leases ending within 60 days.
  for (const l of await db.lease.findMany({ where: { unit: { property: { userId } }, status: 'ACTIVE', endDate: { gte: new Date(now.getTime() - 30 * DAY), lte: soon(60) } }, select: { id: true, endDate: true, unit: { select: { unitLabel: true, propertyId: true } } } })) {
    made.push({ sourceRef: `lease:${l.id}:${ymd(l.endDate!)}`, title: `Lease for ${l.unit.unitLabel} ends ${short(l.endDate!)} — renew it or plan the move-out`, propertyId: l.unit.propertyId, dueDate: l.endDate,
      priority: 'NORMAL', category: 'TENANT', check: { kind: 'lease_renewed', leaseId: l.id, endDate: ymd(l.endDate!) }, links: { leaseId: l.id } });
  }

  // Repair requests still open.
  for (const r of await db.maintenanceRequest.findMany({ where: { ownerUserId: userId, status: { notIn: ['COMPLETED', 'CANCELLED'] } }, select: { id: true, propertyId: true, title: true, urgency: true, scheduledFor: true } })) {
    made.push({ sourceRef: `repair:${r.id}`, title: `Repair: ${r.title}`, propertyId: r.propertyId, dueDate: r.scheduledFor, priority: r.urgency === 'ROUTINE' ? 'NORMAL' : 'HIGH',
      category: 'REPAIR', check: { kind: 'repair_closed', repairId: r.id }, links: { repairId: r.id } });
  }

  // Bills past due: the Bills page's figure, one to-do per account at a time.
  for (const [accountId, owed] of await pastDue().catch(() => new Map<string, number>())) {
    if (owed < 5) continue;
    const a = accounts.get(accountId);
    if (!a) continue;
    made.push({ sourceRef: `pastdue:${accountId}:${ymd(now).slice(0, 7)}`, family: `pastdue:${accountId}:`, title: `Pay ${a.providerName} — ${money(owed)} past due`, propertyId: propertyOf(accountId),
      priority: 'HIGH', category: a.category === 'INSURANCE' ? 'INSURANCE' : a.category === 'LOAN' ? 'LOAN' : 'BILL', check: { kind: 'account_current', utilityAccountId: accountId }, links: { utilityAccountId: accountId } });
  }

  if (!made.length) return 0;
  const existing = await db.propertyTask.findMany({ where: { userId, source: 'SOLLUX' }, select: { id: true, sourceRef: true, status: true, doneBy: true, title: true, createdAt: true } });
  const have = new Map(existing.map(e => [e.sourceRef, e]));
  const open = existing.filter(e => e.status === 'OPEN' || e.status === 'REVIEW');
  const openOf = (m: RecordTodo) => (m.family ? open.find(e => e.sourceRef?.startsWith(m.family!)) : undefined);
  let reopened = 0;
  for (const m of made) {
    const on = openOf(m);
    // Part of it paid, or a month more added: the to-do says the figure as it is (one the owner reworded is left).
    if (on) {
      if (on.title !== m.title && PAST_DUE_TITLE.test(on.title)) await db.propertyTask.update({ where: { id: on.id }, data: { title: m.title.slice(0, 200) } });
      continue;
    }
    const was = have.get(m.sourceRef);
    if (was?.status !== 'DONE' || was.doneBy !== 'SOLLUX') continue;
    // Closed by Sollux and wanted again: open again only if nothing in the records shows it done any more.
    const shown = await evaluateCheck(userId, m.check, { pastDue, since: was.createdAt }).catch(() => 'not known');
    if (shown) continue;
    await db.propertyTask.update({ where: { id: was.id }, data: { status: 'OPEN', title: m.title.slice(0, 200), dueDate: m.dueDate ?? null, doneAt: null, doneBy: null, doneNote: null, reviewReason: null } });
    reopened++;
  }
  const fresh = made.filter(m => !have.has(m.sourceRef) && !openOf(m));
  if (!fresh.length) return reopened;
  const r = await db.propertyTask.createMany({
    skipDuplicates: true,
    data: fresh.map(m => ({
      userId, source: 'SOLLUX', sourceRef: m.sourceRef, title: m.title.slice(0, 200), detail: m.detail?.slice(0, 2000) ?? null, propertyId: m.propertyId,
      dueDate: m.dueDate ?? null, priority: m.priority, category: m.category, checkJson: m.check as unknown as Prisma.InputJsonValue, ...m.links,
    })),
  });
  return r.count + reopened;
}
/** The title `syncRecordTodos` gives a bill past due. */
const PAST_DUE_TITLE = /^Pay .+ — \$[\d,]+\.\d{2} past due$/;

/** When each owner's to-dos were last checked at what version of their records (lib/recordChanges.ts), and the check going on. */
const checkedAt = new Map<string, number>();
const turns = new Map<string, Promise<void>>();
const refreshedKey = (userId: string) => `todos:refreshed:${userId}`;

/**
 * The records' to-dos made and every to-do checked, before a list is shown: at once when the owner has saved
 * anything since the last check (a payment logged checks its to-do off then, not up to ten minutes later), else
 * at most every 10 minutes; `force` by the workers each hour. `ifChanged`: only when something was saved (the
 * menu's count, Needs you). One check at a time for an owner: the second waits and uses the first's.
 */
export async function refreshTodos(userId: string, opts: { force?: boolean; ifChanged?: boolean } = {}): Promise<void> {
  const changed = () => recordsVersion(userId) !== (checkedAt.get(userId) ?? 0);
  if (opts.ifChanged && !changed()) return;
  const turn = (turns.get(userId) ?? Promise.resolve()).then(async () => {
    if (!opts.force && !changed()) {
      if (opts.ifChanged) return;
      const last = await db.appSetting.findUnique({ where: { key: refreshedKey(userId) } }).catch(() => null);
      if (last && Date.now() - Number(last.value) < 10 * 60_000) return;
    }
    const version = recordsVersion(userId);
    await db.appSetting.upsert({ where: { key: refreshedKey(userId) }, create: { key: refreshedKey(userId), value: String(Date.now()) }, update: { value: String(Date.now()) } });
    const pastDue = lazy(() => pastDueByAccount(userId));
    await syncRecordTodos(userId, { pastDue }).catch(err => console.warn('[Todos] records:', err instanceof Error ? err.message : err));
    await verifyTodos(userId, { pastDue }).catch(err => console.warn('[Todos] verify:', err instanceof Error ? err.message : err));
    checkedAt.set(userId, version);
  });
  const kept = turn.catch(() => {});
  turns.set(userId, kept);
  try { await turn; } finally { if (turns.get(userId) === kept) turns.delete(userId); }
}

/** Records changed by the workers (a bill filed, a bank line matched to a payment), another process: the next list opened checks again. */
export async function todosToCheck(userId: string): Promise<void> {
  await db.appSetting.deleteMany({ where: { key: refreshedKey(userId) } }).catch(() => {});
}

/** An open to-do already says the same thing on that property (a reminder email sent twice). */
export async function alreadyListed(userId: string, propertyId: string | null, title: string): Promise<boolean> {
  const open = await db.propertyTask.findMany({ where: { userId, propertyId, status: { in: ['OPEN', 'REVIEW'] } }, select: { title: true } });
  return open.some(t => sameTodo(t.title, title));
}

export { TodoError };
