/**
 * Reading a property manager's monthly statement — the one that nets rent
 * collected against the management fee, repairs, and sometimes a loan
 * payment, and sends the owner what is left. The owner uploads the PDF (or
 * a photo); the lines are read, each is matched to a property, a lease, a
 * loan (lib/managerStatementMatch.ts), and rent already on record for that
 * lease and month is flagged so it is not counted twice. Nothing is saved
 * here: the owner reviews the draft and applies it (routes/reconciliation).
 */
import Anthropic from '@anthropic-ai/sdk';
import { db } from '../config/db';
import { askClaude, jsonIn, needsJson } from '../ai/models';
import { fileBlockForClaude } from './pdfImportService';
import { best, categoryFor, leaseScore, lenderScore, pickLoan, propertyScore, words, lineKey, type LineKind, type LineRule, type LoanSplit } from '../lib/managerStatementMatch';

const PROMPT = `This is a property manager's statement to an owner (an owner statement): rent the manager collected, minus what the manager paid or deducted, and what was sent to the owner.

Return ONLY a JSON object, no commentary:
{
  "manager": string or null — the management company or person issuing it,
  "periodStart": "YYYY-MM-DD" or null, "periodEnd": "YYYY-MM-DD" or null, "statementDate": "YYYY-MM-DD" or null,
  "beginningBalance": number or null, "endingBalance": number or null,
  "lines": [{
    "date": "YYYY-MM-DD" or null,
    "property": string or null — the property the line belongs to, as printed (street address or name),
    "payee": string or null — the tenant (for rent), vendor (for a repair), lender (for a loan payment), as printed,
    "unit": string or null,
    "description": string — as printed,
    "kind": "RENT" | "MANAGEMENT_FEE" | "REPAIR" | "UTILITY" | "LOAN_PAYMENT" | "OTHER_EXPENSE" | "REIMBURSEMENT" | "OWNER_PAYMENT" | "OWNER_DRAW" | "OTHER",
    "amount": number — positive,
    "direction": "IN" (money collected for the owner) | "OUT" (money paid out or deducted, including what was sent to the owner)
  }]
}

Rules:
- One line per transaction as printed; do not merge or invent lines, and leave out subtotals and running balances.
- RENT is rent (and late fees or other charges) collected from a tenant. MANAGEMENT_FEE is the manager's own fee or commission. REPAIR is maintenance, repairs, cleaning, landscaping, a handyman. UTILITY is a utility bill the manager paid. LOAN_PAYMENT is a mortgage or loan payment made from the owner's money. OWNER_DRAW is money sent to the owner (owner distribution, draw). OWNER_PAYMENT is money the owner paid in to the manager ("Transfer from Owner", owner contribution) to cover the costs. OTHER_EXPENSE is any other cost (property taxes paid, insurance); REIMBURSEMENT is money paid back toward a cost (a tenant's tax or insurance reimbursement). OTHER anything else (a deposit held, a reserve).
- A statement covering several properties names each line's property; carry the section's property onto its lines.`;

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY) throw Object.assign(new Error('Reading statements needs the AI key (ANTHROPIC_API_KEY).'), { status: 503 });
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

export interface DraftLine {
  date: string | null; description: string; kind: LineKind; amount: number; direction: 'IN' | 'OUT';
  propertyHint: string | null; payee: string | null; unit: string | null;
  /** Matched records; null when the owner has to choose. */
  propertyId: string | null; leaseId: string | null; loanId: string | null;
  /** The expense category a cost line is filed under. */
  category: string | null;
  /** Rent already recorded for this lease in this month, close to this amount: left out unless the owner says otherwise. */
  alreadyRecorded: boolean;
  /** On an earlier statement from this manager already (a year-to-date statement repeats every month's lines): left out. */
  onEarlierStatement?: boolean;
  /** Recorded already when the statement came in by email (it records itself). */
  recordedNow?: boolean;
  /** For "you paid the manager": the owner's account it came out of. */
  bankAccountId?: string | null;
  /** Filled in from what the owner chose for this line on an earlier statement. */
  learned?: boolean;
  /** A loan line split across loans (it paid two at once); the parts add up to the amount. */
  splits?: LoanSplit[] | null;
  include: boolean;
}

export interface StatementDraft {
  manager: string | null; periodStart: string | null; periodEnd: string | null; statementDate: string | null;
  beginningBalance: number | null; endingBalance: number | null;
  profileId: string | null; lines: DraftLine[];
  totals: { in: number; out: number; toOwner: number };
}

const iso = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const KINDS: LineKind[] = ['RENT', 'MANAGEMENT_FEE', 'REPAIR', 'UTILITY', 'LOAN_PAYMENT', 'OTHER_EXPENSE', 'REIMBURSEMENT', 'OWNER_PAYMENT', 'OWNER_DRAW', 'OTHER'];

export async function readManagerStatement(userId: string, file: Buffer, name: string, profileId?: string | null): Promise<StatementDraft> {
  const { text } = await askClaude(anthropic(), {
    label: name, feature: 'manager-statement', maxTokens: 8000, check: needsJson,
    messages: [{ role: 'user', content: [await fileBlockForClaude(file, name), { type: 'text', text: PROMPT }] }],
  });
  const raw = jsonIn(text);
  if (!raw || !Array.isArray(raw.lines)) throw Object.assign(new Error(`Could not read a statement from ${name}.`), { status: 422 });
  return matchManagerStatement(userId, raw, profileId);
}

/**
 * The statement as read (the model's JSON) matched to the owner's records: each line's property,
 * lease or loan; rent and loan months already on record, and lines already on an earlier
 * statement from this manager, left out. Separate from the read so it can be tested without one.
 */
export async function matchManagerStatement(userId: string, raw: any, profileId?: string | null): Promise<StatementDraft> {

  const [properties, leases, loans, profiles] = await Promise.all([
    db.property.findMany({ where: { userId }, select: { id: true, address: true, nickname: true } }),
    db.lease.findMany({
      where: { unit: { property: { userId } } },
      select: { id: true, status: true, startDate: true, unit: { select: { unitLabel: true, propertyId: true } }, leaseTenants: { select: { tenant: { select: { fullName: true } } } } },
    }),
    // Paid-off loans too: a remembered choice can point at one (an earlier month paid a loan since paid off).
    db.loan.findMany({ where: { userId }, select: { id: true, lender: true, propertyId: true, isActive: true, paidOffAt: true, originationDate: true, collateral: { where: { releasedAt: null }, select: { propertyId: true } } } }),
    db.reconciliationProfile.findMany({ where: { userId }, select: { id: true, name: true, propertyId: true, loanIds: true, lineRules: true } }),
  ]);
  const manager = typeof raw.manager === 'string' ? raw.manager.trim() : null;
  // The manager: the one this came from (an emailed statement's sender), else the one the statement names.
  const profile = (profileId ? profiles.find(p => p.id === profileId) : null)
    ?? (manager ? best(profiles, p => {
      // Either name inside the other: a manager merged from two names ("Monty James · Pacific Coast Executive Realty") is found by either.
      const a = words(p.name), b = words(manager);
      return a.length && b.length && (a.every(w => b.includes(w)) || b.every(w => a.includes(w))) ? 2 : 0;
    }) : null);
  const rules = (profile?.lineRules && typeof profile.lineRules === 'object' && !Array.isArray(profile.lineRules) ? profile.lineRules : {}) as unknown as Record<string, LineRule>;
  const exists = { property: new Set(properties.map(p => p.id)), lease: new Set(leases.map(x => x.id)), loan: new Set(loans.map(x => x.id)) };

  const lines: DraftLine[] = [];
  for (const l of raw.lines as any[]) {
    const amount = Math.abs(Number(l?.amount));
    if (!(amount > 0)) continue;
    // What the owner chose for this line before decides its kind and record; the reading only fills what it leaves open.
    const rule = rules[lineKey(String(l?.description ?? ''))] as LineRule | undefined;
    const kind: LineKind = rule && KINDS.includes(rule.kind) ? rule.kind : KINDS.includes(l?.kind) ? l.kind : 'OTHER';
    const propertyHint = typeof l?.property === 'string' ? l.property : null;
    const payee = typeof l?.payee === 'string' ? l.payee : null;
    const unit = typeof l?.unit === 'string' ? l.unit : null;
    // The property: as printed, else the manager's own property, else the only one a lease or loan points at.
    let property = rule?.propertyId && exists.property.has(rule.propertyId) ? properties.find(p => p.id === rule.propertyId)! : null;
    property ??= propertyHint ? best(properties, p => propertyScore(propertyHint, p)) : null;
    if (!property && profile?.propertyId) property = properties.find(p => p.id === profile.propertyId) ?? null;

    let leaseId: string | null = kind === 'RENT' && rule?.leaseId && exists.lease.has(rule.leaseId) ? rule.leaseId : null;
    // A line of exactly a total the owner split before is split the same way; otherwise the loan chosen for it.
    const amt = Math.abs(Number(l?.amount));
    const split = kind === 'LOAN_PAYMENT' ? rule?.splits?.find(sp => Math.abs(sp.total - amt) < 0.005 && sp.parts.every(p => exists.loan.has(p.loanId))) : undefined;
    let loanId: string | null = split ? split.parts[0].loanId : kind === 'LOAN_PAYMENT' && rule?.loanId && exists.loan.has(rule.loanId) ? rule.loanId : null;
    if (kind === 'RENT' && !leaseId) {
      const pool = leases.filter(x => !property || x.unit.propertyId === property.id)
        .map(x => ({ id: x.id, propertyId: x.unit.propertyId, active: x.status === 'ACTIVE', unitLabel: x.unit.unitLabel, tenantNames: x.leaseTenants.map(t => t.tenant.fullName) }));
      const hint = [payee, unit].filter(Boolean).join(' ');
      // An active lease before an ended one with the same tenant.
      const m = best(pool, x => leaseScore(hint, x) * 2 + (x.active ? 1 : 0))
        ?? (property && pool.filter(x => x.active).length === 1 ? pool.find(x => x.active)! : null);
      if (m) { leaseId = m.id; if (!property) property = properties.find(p => p.id === m.propertyId) ?? null; }
    }
    if (kind === 'LOAN_PAYMENT' && !loanId) {
      const mine = profile ? (profile.loanIds as string[] | null) ?? [] : [];
      // The loans running on the line's date: active ones and one paid off since (a refinance), not one made after it;
      // a cross-collateralized loan is on each property it secures.
      const lineDay = iso(l?.date) ?? iso(raw.periodEnd) ?? iso(raw.statementDate);
      const running = loans.filter(x => (x.isActive || (!!lineDay && !!x.paidOffAt && x.paidOffAt.toISOString().slice(0, 10) >= lineDay))
        && !(lineDay && x.originationDate && x.originationDate.toISOString().slice(0, 10) > lineDay))
        .map(x => ({ ...x, propertyIds: [x.propertyId, ...x.collateral.map(c => c.propertyId)] }));
      const m = pickLoan([payee, l?.description].filter(Boolean).join(' '), running, { propertyId: property?.id ?? null, mine });
      if (m) { loanId = m.id; if (!property && m.propertyId) property = properties.find(p => p.id === m.propertyId) ?? null; }
    }
    lines.push({
      date: iso(l?.date), description: String(l?.description ?? '').slice(0, 300), kind, amount,
      direction: l?.direction === 'IN' ? 'IN' : 'OUT', propertyHint, payee, unit,
      propertyId: property?.id ?? null, leaseId, loanId, category: rule?.category ?? categoryFor(kind),
      bankAccountId: kind === 'OWNER_PAYMENT' ? rule?.bankAccountId ?? null : null, learned: !!rule,
      splits: split ? split.parts : null,
      // A payment the owner made to the manager is kept (it is what the month cost them), not recorded as a cost.
      alreadyRecorded: false, include: kind !== 'OWNER_DRAW' && kind !== 'OTHER',
    });
  }

  // Rent already on record for the lease that month (a tenant portal payment, a deposit matched earlier).
  const rentLines = lines.filter(x => x.kind === 'RENT' && x.leaseId);
  if (rentLines.length) {
    const fallback = iso(raw.periodEnd) ?? iso(raw.statementDate);
    const recorded = await db.rentPayment.findMany({
      where: { leaseId: { in: rentLines.map(x => x.leaseId!) } },
      select: { leaseId: true, amount: true, periodDate: true, paidDate: true },
    });
    for (const x of rentLines) {
      const month = (x.date ?? fallback)?.slice(0, 7);
      if (!month) continue;
      x.alreadyRecorded = recorded.some(r => r.leaseId === x.leaseId
        && (r.periodDate.toISOString().slice(0, 7) === month || r.paidDate.toISOString().slice(0, 7) === month)
        && Math.abs(Number(r.amount) - x.amount) <= Math.max(1, x.amount * 0.02));
      if (x.alreadyRecorded) x.include = false;
    }
  }

  // A loan month already paid (logged by hand, or marked paid to date): not paid again.
  const loanLines = lines.filter(x => x.kind === 'LOAN_PAYMENT' && x.loanId && x.include);
  if (loanLines.length) {
    const paid = await db.loanPayment.findMany({
      where: { loanId: { in: [...new Set(loanLines.map(x => x.loanId!))] }, status: 'PAID' },
      select: { loanId: true, amount: true, date: true, periodDate: true },
    });
    const fallback = iso(raw.periodEnd) ?? iso(raw.statementDate);
    for (const x of loanLines) {
      const month = (x.date ?? fallback)?.slice(0, 7);
      if (!month) continue;
      x.alreadyRecorded = paid.some(r => r.loanId === x.loanId
        && (r.periodDate ?? r.date).toISOString().slice(0, 7) === month
        && Math.abs(Number(r.amount) - x.amount) <= Math.max(1, x.amount * 0.02));
      if (x.alreadyRecorded) x.include = false;
    }
  }

  // A year-to-date statement repeats every earlier month's lines. Lines already on an earlier
  // statement from this manager (same date, amount, direction and wording) are left out, so
  // nothing is recorded twice; repeated lines are counted, so two equal fees on one statement stay.
  // Only lines that were recorded count: one left unrecorded (no loan chosen) comes back to be recorded now.
  const earlier = await db.reconciliationStatement.findMany({
    where: { userId, status: 'APPLIED', ...(profile ? { profileId: profile.id } : {}) }, select: { lineItems: true },
  });
  const key = (date: string | null, amount: number, credit: boolean, description: string) =>
    `${date ?? ''}|${amount.toFixed(2)}|${credit ? 'C' : 'D'}|${description.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
  const seen = new Map<string, number>();
  for (const st of earlier) {
    const counts = new Map<string, number>();
    for (const li of (Array.isArray(st.lineItems) ? st.lineItems : []) as any[]) {
      if (li?.include === false) continue;
      const k = key(li?.date ?? null, Number(li?.amount ?? 0), li?.direction === 'CREDIT', String(li?.description ?? ''));
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    for (const [k, n] of counts) seen.set(k, Math.max(seen.get(k) ?? 0, n));
  }
  for (const x of lines) {
    const k = key(x.date, x.amount, x.direction === 'IN', x.description);
    const left = seen.get(k) ?? 0;
    if (left > 0) { x.onEarlierStatement = true; x.include = false; seen.set(k, left - 1); }
  }

  const sum = (f: (x: DraftLine) => boolean) => Math.round(lines.filter(f).reduce((t, x) => t + x.amount, 0) * 100) / 100;
  return {
    manager, periodStart: iso(raw.periodStart), periodEnd: iso(raw.periodEnd), statementDate: iso(raw.statementDate),
    beginningBalance: Number.isFinite(Number(raw.beginningBalance)) && raw.beginningBalance != null ? Number(raw.beginningBalance) : null,
    endingBalance: Number.isFinite(Number(raw.endingBalance)) && raw.endingBalance != null ? Number(raw.endingBalance) : null,
    profileId: profile?.id ?? null, lines,
    totals: { in: sum(x => x.direction === 'IN'), out: sum(x => x.direction === 'OUT' && x.kind !== 'OWNER_DRAW'), toOwner: sum(x => x.kind === 'OWNER_DRAW') },
  };
}
