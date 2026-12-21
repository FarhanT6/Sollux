/**
 * Refinancing: one or more loans paid off from a new loan's proceeds, recorded as one thing that Undo takes back.
 *
 * - The old loans are paid off on the closing day (inactive, balance 0, `paidOffAt`, `payoffAmount`, `endReason`
 *   REFINANCED): kept as history, shown in the tracker through that month and counted in costs until then.
 * - The new loan is made (under a lender already on file — its payment details copied from that lender's loan — or a
 *   new one), or one already in Sollux is used. It is secured by the properties kept (the first is its property, the
 *   rest its collateral); the old loans' other properties are released, free and clear.
 * - Where the rest of the proceeds went: property tax paid at closing (a tax payment on the parcels, installments
 *   marked paid when picked), closing costs (an expense, debt service), other bills (an expense), held back by the
 *   lender (noted), kept as cash (a pending deposit on the account until the bank shows it).
 * - Accounts the old loans paid from escrow move to the new loan, or come off escrow.
 * - A property manager who sends statements: the manager's loans list the new loan in the old ones' place (and the
 *   lender's own manager profile gets it), so the monthly statements' loan lines find it; statements already on file
 *   from after closing are named so they can be recorded again.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { addsUp, lenderBase, newLoanName, proceeds, securedBy, shortStreet, USE_KINDS, type UseKind } from '../lib/refinance';
import { logTaxPayment, undoTaxPayment, type PartInput } from './taxPayments';
import { words } from '../lib/managerStatementMatch';

const r2 = (n: number) => Math.round(n * 100) / 100;
const at = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00.000Z`);
const day = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export class RefinanceError extends Error { constructor(message: string, public status = 400) { super(message); } }

const LOAN_TYPES = ['MORTGAGE', 'HELOC', 'SELLER_FINANCING', 'DSCR', 'COMMERCIAL', 'HARD_MONEY', 'PERSONAL', 'OTHER'] as const;

export interface UseInput {
  kind: UseKind;
  amount: number;
  label?: string | null;
  propertyId?: string | null;
  /** CASH_OUT: the account it went into; `inAccount` when the bank already shows it (no pending deposit). */
  bankAccountId?: string | null;
  inAccount?: boolean;
  /** EXPENSE: the expense category (OTHER when not given). */
  category?: string | null;
  /** PROPERTY_TAX: what it paid on file (installments, an unpaid year); none is a tax payment on the property alone. */
  taxParts?: PartInput[] | null;
}
export interface NewLoanInput {
  /** 'create': a new loan (lenderFrom copies a lender's payment details); 'existing': a loan already in Sollux. */
  mode: 'create' | 'existing';
  loanId?: string | null;
  lenderFrom?: string | null;
  lender?: string | null;
  loanType?: string | null;
  interestRate?: number | null;
  paymentType?: 'INTEREST_ONLY' | 'PRINCIPAL_AND_INTEREST' | null;
  monthlyPayment?: number | null;
  maturityDate?: string | null;
  firstPaymentDate?: string | null;
  dueDay?: number | null;
  gracePeriodDays?: number | null;
  accountLast4?: string | null;
  balloonPaymentAmount?: number | null;
  escrowAmount?: number | null;
}
export interface RefinanceInput {
  date: string;
  amount: number;
  payoffs: { loanId: string; amount: number }[];
  newLoan: NewLoanInput;
  /** The properties the new loan secures, its own first; the old loans' others are released. */
  keep: string[];
  /** Properties the old loan was also secured by that were not on file: added to it, then kept or released with the rest. */
  oldAlso?: string[];
  /** Accounts and tax years the old loans paid from escrow: onto the new loan, or off escrow. */
  escrow?: 'move' | 'drop';
  uses: UseInput[];
  notes?: string | null;
}

type LoanSnap = { isActive: boolean; currentBalance: string | null; paidOffAt: string | null; payoffAmount: string | null; endReason: string | null; refinancedById: string | null };
type UseRecord = UseInput & { ref?: string | null };
interface CollateralJson {
  kept: string[]; released: string[];
  /** Collateral rows as they were before (old loans' and, for an existing new loan, its own). */
  before: { loanId: string; propertyId: string; releasedAt: string | null; releaseNote: string | null; existed: boolean }[];
  newLoanBefore?: { propertyId: string | null } | null;
  escrow: { accounts: { id: string; from: string | null }[]; taxes: { id: string; from: string | null }[] };
  profiles: { id: string; loanIds: string[] }[];
}

/** The lenders on file: the name before its parenthesis, each with its loans and payment details to copy. */
async function lendersOf(userId: string) {
  const loans = await db.loan.findMany({
    where: { userId }, orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    select: { id: true, lender: true, isActive: true, monthlyPayment: true, currentBalance: true, dueDay: true, gracePeriodDays: true, paymentMethods: true, paymentInstructions: true, property: { select: { address: true, nickname: true } } },
  });
  const by = new Map<string, { name: string; loans: { id: string; lender: string; isActive: boolean; property: string | null; balance: number | null; monthlyPayment: number | null }[]; copyFrom: string; dueDay: number | null; gracePeriodDays: number | null; paymentMethods: string[]; paymentInstructions: string | null }>();
  for (const l of loans) {
    const name = lenderBase(l.lender);
    const key = name.toLowerCase();
    const g = by.get(key) ?? { name, loans: [], copyFrom: l.id, dueDay: l.dueDay, gracePeriodDays: l.gracePeriodDays, paymentMethods: l.paymentMethods, paymentInstructions: l.paymentInstructions };
    g.loans.push({ id: l.id, lender: l.lender, isActive: l.isActive, property: l.property ? l.property.nickname || l.property.address : null, balance: l.currentBalance != null ? Number(l.currentBalance) : null, monthlyPayment: l.monthlyPayment != null ? Number(l.monthlyPayment) : null });
    by.set(key, g);
  }
  return [...by.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** What the refinance dialog starts from: the loan, what secures it, the other loans, the lenders, escrow and the manager. */
export async function refinanceOptions(userId: string, loanId: string) {
  const loan = await db.loan.findFirst({
    where: { id: loanId, userId },
    include: { property: { select: { id: true, address: true, nickname: true } }, collateral: { include: { property: { select: { id: true, address: true, nickname: true } } } }, escrowedAccounts: { select: { id: true, providerName: true, category: true } } },
  });
  if (!loan) throw new RefinanceError('Loan not found.', 404);
  const name = (p: { address: string; nickname: string | null }) => p.nickname || p.address;
  const secured = [
    ...(loan.property ? [{ propertyId: loan.property.id, name: name(loan.property), own: true }] : []),
    ...loan.collateral.filter(c => !c.releasedAt).map(c => ({ propertyId: c.propertyId, name: name(c.property), own: false })),
  ];
  const others = await db.loan.findMany({
    where: { userId, isActive: true, id: { not: loan.id }, utilityAccountId: null },
    select: { id: true, lender: true, currentBalance: true, propertyId: true, property: { select: { address: true, nickname: true } } }, orderBy: { lender: 'asc' },
  });
  const taxesEscrowed = await db.taxAssessment.count({ where: { escrowLoanId: loan.id, status: { not: 'PAID' } } });
  return {
    loan: {
      id: loan.id, lender: loan.lender, isActive: loan.isActive, balance: loan.currentBalance != null ? Number(loan.currentBalance) : null,
      interestRate: loan.interestRate != null ? Number(loan.interestRate) : null, monthlyPayment: loan.monthlyPayment != null ? Number(loan.monthlyPayment) : null,
      paymentType: loan.paymentType, dueDay: loan.dueDay,
    },
    secured,
    otherLoans: others.map(o => ({ id: o.id, lender: o.lender, balance: o.currentBalance != null ? Number(o.currentBalance) : null, propertyId: o.propertyId, property: o.property ? name(o.property) : null })),
    lenders: await lendersOf(userId),
    escrowed: { accounts: loan.escrowedAccounts.map(a => ({ id: a.id, name: a.providerName, category: a.category })), taxYears: taxesEscrowed },
  };
}

/** Managers whose statements may carry the new loan's payments: the ones listing an old loan, and the lender's own. */
async function managerProfiles(userId: string, oldIds: string[], lender: string) {
  const all = await db.reconciliationProfile.findMany({ where: { userId }, select: { id: true, name: true, loanIds: true } });
  const lw = words(lenderBase(lender));
  return all.filter(p => {
    const ids = (p.loanIds as string[] | null) ?? [];
    if (ids.some(id => oldIds.includes(id))) return true;
    const pw = words(p.name);
    // The lender is the manager ("Dana Whitfield" in "Dana Whitfield · Harborline Realty"): every word of the lender's name in the manager's.
    return lw.length > 0 && lw.every(w => pw.includes(w));
  });
}

/** Record a refinance. Everything it changes is kept on it for Undo. */
export async function createRefinance(userId: string, input: RefinanceInput) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new RefinanceError('Give the closing date.');
  const amount = r2(Number(input.amount));
  if (!(amount > 0)) throw new RefinanceError('Give the new loan’s amount.');
  const payoffs = input.payoffs.filter(p => p.amount > 0.005);
  if (!payoffs.length) throw new RefinanceError('Pick the loan the refinance paid off.');
  const uses = input.uses.filter(u => u.amount > 0.005);
  for (const u of uses) if (!USE_KINDS.includes(u.kind)) throw new RefinanceError('Unknown use of the proceeds.');
  const sum = proceeds(amount, payoffs, uses);
  if (!addsUp(sum.left)) {
    throw new RefinanceError(sum.left > 0
      ? `${usd(sum.left)} of the ${usd(amount)} is not placed yet — add where it went (kept as cash, closing costs…).`
      : `The payoffs and uses come to ${usd(r2(sum.paidOff + sum.used))}, ${usd(-sum.left)} more than the ${usd(amount)} loan.`);
  }
  const oldLoans = await db.loan.findMany({ where: { userId, id: { in: payoffs.map(p => p.loanId) } }, include: { collateral: true } });
  if (oldLoans.length !== new Set(payoffs.map(p => p.loanId)).size) throw new RefinanceError('Loan not found.', 404);
  if (oldLoans.some(l => !l.isActive)) throw new RefinanceError('A loan picked to pay off is already paid off.');
  const keep = [...new Set(input.keep)];
  if (!keep.length) throw new RefinanceError('Pick the property the new loan is secured by.');
  const oldAlso = [...new Set(input.oldAlso ?? [])];
  const propIds = [...new Set([...keep, ...oldAlso, ...uses.map(u => u.propertyId).filter(Boolean) as string[]])];
  const props = await db.property.findMany({ where: { userId, id: { in: propIds } }, select: { id: true, address: true, nickname: true } });
  if (props.length !== propIds.length) throw new RefinanceError('Property not found.', 404);
  for (const u of uses) {
    if (u.kind === 'CASH_OUT' && u.bankAccountId && !(await db.bankAccount.findFirst({ where: { id: u.bankAccountId, userId }, select: { id: true } }))) throw new RefinanceError('Bank account not found.', 404);
    if ((u.kind === 'PROPERTY_TAX' || u.kind === 'CLOSING_COSTS' || u.kind === 'EXPENSE') && !u.propertyId && !keep[0]) throw new RefinanceError('Pick the property it was for.');
    if (u.kind === 'PROPERTY_TAX' && u.taxParts?.length && Math.abs(u.taxParts.reduce((t, p) => t + p.amount, 0) - u.amount) > 0.5) throw new RefinanceError('The tax installments picked do not add up to the tax line.');
  }

  // The old loans' properties (and any it also covered that were not on file): the ones kept secure the new loan, the rest are released.
  const oldSecured = [...new Set([...oldLoans.flatMap(l => securedBy(l)), ...oldAlso])];
  const released = oldSecured.filter(p => !keep.includes(p));

  // The new loan: one already on file, or made now (under a lender on file, its payment details copied).
  const nl = input.newLoan;
  let existing: Awaited<ReturnType<typeof db.loan.findFirst>> & { collateral?: { propertyId: string; releasedAt: Date | null; releaseNote: string | null }[] } | null = null;
  if (nl.mode === 'existing') {
    existing = await db.loan.findFirst({ where: { id: nl.loanId ?? '', userId }, include: { collateral: true } });
    if (!existing) throw new RefinanceError('New loan not found.', 404);
    if (payoffs.some(p => p.loanId === existing!.id)) throw new RefinanceError('The new loan cannot be one it paid off.');
  }
  const from = nl.mode === 'create' && nl.lenderFrom ? await db.loan.findFirst({ where: { id: nl.lenderFrom, userId } }) : null;
  if (nl.mode === 'create' && nl.lenderFrom && !from) throw new RefinanceError('Lender not found.', 404);
  const lenderName = (nl.mode === 'existing' ? existing!.lender : nl.lender?.trim()) || (from ? lenderBase(from.lender) : '');
  if (!lenderName) throw new RefinanceError('Give the new loan’s lender.');
  const loanType = LOAN_TYPES.includes((nl.loanType ?? '') as any) ? nl.loanType! : 'MORTGAGE';

  const profiles = await managerProfiles(userId, oldLoans.map(l => l.id), lenderName);

  const refi = await db.$transaction(async tx => {
    let newLoanId: string;
    if (existing) {
      newLoanId = existing.id;
      if (!existing.propertyId) await tx.loan.update({ where: { id: existing.id }, data: { propertyId: keep[0] } });
    } else {
      const made = await tx.loan.create({
        data: {
          userId, propertyId: keep[0], lender: lenderName.slice(0, 200), loanType: loanType as any,
          originalAmount: amount, currentBalance: amount, originationDate: at(input.date),
          interestRate: nl.interestRate ?? null, paymentType: nl.paymentType ?? 'PRINCIPAL_AND_INTEREST',
          monthlyPayment: nl.monthlyPayment ?? null, escrowAmount: nl.escrowAmount ?? null,
          balloonPaymentAmount: nl.balloonPaymentAmount ?? null,
          maturityDate: nl.maturityDate ? at(nl.maturityDate) : null, firstPaymentDate: nl.firstPaymentDate ? at(nl.firstPaymentDate) : null,
          dueDay: nl.dueDay ?? from?.dueDay ?? 1, gracePeriodDays: nl.gracePeriodDays ?? from?.gracePeriodDays ?? null,
          accountLast4: nl.accountLast4?.replace(/\D/g, '').slice(-4) || null,
          // How this lender is paid: as their other loan is (the manager deducts it, the bank they take deposits at…).
          paymentMethods: from?.paymentMethods ?? [], paymentInstructions: from?.paymentInstructions ?? null, mailingAddress: from?.mailingAddress ?? null,
          payeeBankName: from?.payeeBankName ?? null, payeeAccountLast4: from?.payeeAccountLast4 ?? null, paymentUrl: from?.paymentUrl ?? null,
          payFromBankAccountId: from?.payFromBankAccountId ?? null,
          notes: `Refinance of ${oldLoans.map(l => l.lender).join(', ')} on ${input.date}.`,
        },
      });
      newLoanId = made.id;
    }
    const target = existing ?? { id: newLoanId, propertyId: keep[0], collateral: [] as { propertyId: string; releasedAt: Date | null; releaseNote: string | null }[] };
    const before: CollateralJson['before'] = [];
    // The new loan's other properties.
    const ownProp = existing?.propertyId ?? keep[0];
    for (const p of keep.filter(x => x !== ownProp)) {
      const row = (target.collateral ?? []).find(c => c.propertyId === p);
      before.push({ loanId: newLoanId, propertyId: p, releasedAt: day(row?.releasedAt), releaseNote: row?.releaseNote ?? null, existed: !!row });
      await tx.loanCollateral.upsert({ where: { loanId_propertyId: { loanId: newLoanId, propertyId: p } }, create: { loanId: newLoanId, propertyId: p }, update: { releasedAt: null, releaseNote: null } });
    }
    const refiRow = await tx.loanRefinance.create({
      data: { userId, date: at(input.date), newLoanId, newLoanCreated: !existing, newAmount: amount, paidOffJson: [], usesJson: [], collateralJson: {}, notes: input.notes?.trim() || null },
    });
    // A property the old loan also covered, not on file: put on it now so it is released with it (Undo takes it off).
    const first = oldLoans[0];
    for (const p of oldAlso.filter(p => !securedBy(first).includes(p))) {
      const row = await tx.loanCollateral.upsert({ where: { loanId_propertyId: { loanId: first.id, propertyId: p } }, create: { loanId: first.id, propertyId: p }, update: {} });
      if (!first.collateral.some(c => c.propertyId === p)) { before.push({ loanId: first.id, propertyId: p, releasedAt: null, releaseNote: null, existed: false }); first.collateral.push(row); }
    }
    // The old loans: paid off by it, their properties released with them.
    const paidOff: { loanId: string; lender: string; payoff: number; before: LoanSnap }[] = [];
    for (const l of oldLoans) {
      const payoff = r2(payoffs.find(p => p.loanId === l.id)!.amount);
      paidOff.push({
        loanId: l.id, lender: l.lender, payoff,
        before: { isActive: l.isActive, currentBalance: l.currentBalance?.toString() ?? null, paidOffAt: day(l.paidOffAt), payoffAmount: l.payoffAmount?.toString() ?? null, endReason: l.endReason, refinancedById: l.refinancedById },
      });
      await tx.loan.update({ where: { id: l.id }, data: { isActive: false, currentBalance: 0, paidOffAt: at(input.date), payoffAmount: payoff, endReason: 'REFINANCED', refinancedById: refiRow.id } });
      for (const c of l.collateral.filter(c => !c.releasedAt)) {
        if (!before.some(b => b.loanId === l.id && b.propertyId === c.propertyId)) before.push({ loanId: l.id, propertyId: c.propertyId, releasedAt: null, releaseNote: c.releaseNote, existed: true });
        await tx.loanCollateral.update({ where: { id: c.id }, data: { releasedAt: at(input.date), releaseNote: keep.includes(c.propertyId) ? `Paid off by the refinance with ${lenderName}` : `Released — paid off by the refinance with ${lenderName}` } });
      }
    }
    // Escrow: what the old loans paid from escrow, onto the new loan or off escrow.
    const oldIds = oldLoans.map(l => l.id);
    const escrowTo = input.escrow === 'move' ? newLoanId : null;
    const accounts = await tx.utilityAccount.findMany({ where: { escrowLoanId: { in: oldIds } }, select: { id: true, escrowLoanId: true } });
    const taxes = await tx.taxAssessment.findMany({ where: { escrowLoanId: { in: oldIds }, status: { not: 'PAID' } }, select: { id: true, escrowLoanId: true } });
    if (accounts.length) await tx.utilityAccount.updateMany({ where: { id: { in: accounts.map(a => a.id) } }, data: { escrowLoanId: escrowTo } });
    if (taxes.length) await tx.taxAssessment.updateMany({ where: { id: { in: taxes.map(t => t.id) } }, data: { escrowLoanId: escrowTo } });
    // The manager's loans: the new loan in the old ones' place, and on the lender's own manager profile.
    const profileBefore: CollateralJson['profiles'] = [];
    for (const p of profiles) {
      const ids = (p.loanIds as string[] | null) ?? [];
      profileBefore.push({ id: p.id, loanIds: ids });
      const next = [...new Set([...ids.filter(id => !oldIds.includes(id)), newLoanId])];
      await tx.reconciliationProfile.update({ where: { id: p.id }, data: { loanIds: next } });
    }
    const collateralJson: CollateralJson = {
      kept: keep, released, before, newLoanBefore: existing ? { propertyId: existing.propertyId } : null,
      escrow: { accounts: accounts.map(a => ({ id: a.id, from: a.escrowLoanId })), taxes: taxes.map(t => ({ id: t.id, from: t.escrowLoanId })) },
      profiles: profileBefore,
    };
    return tx.loanRefinance.update({ where: { id: refiRow.id }, data: { paidOffJson: paidOff as any, collateralJson: collateralJson as any } });
  });

  // Where the rest went, each recorded where it belongs. A failure takes the whole refinance back.
  const recorded: UseRecord[] = [];
  try {
    for (const u of uses) {
      const propertyId = u.propertyId || keep[0];
      const what = `refinance with ${lenderName}`;
      let ref: string | null = null;
      if (u.kind === 'PROPERTY_TAX') {
        const parts: PartInput[] = u.taxParts?.length ? u.taxParts : [{ propertyId, kind: 'OTHER', taxYear: u.label?.trim() || null, amount: u.amount }];
        const paid = await logTaxPayment(userId, { date: input.date, method: 'OTHER', notes: `Paid at closing — ${what}`, parts });
        ref = `taxpay:${paid.groupId}`;
      } else if (u.kind === 'CLOSING_COSTS' || u.kind === 'EXPENSE') {
        const e = await db.expense.create({
          data: {
            userId, propertyId, amount: r2(u.amount), date: at(input.date), vendor: u.kind === 'CLOSING_COSTS' ? lenderName.slice(0, 200) : null,
            category: (u.kind === 'CLOSING_COSTS' ? 'MORTGAGE_DEBT_SERVICE' : (u.category || 'OTHER')) as any,
            description: `${u.label?.trim() || (u.kind === 'CLOSING_COSTS' ? 'Loan closing costs' : 'Paid')} — paid at closing, ${what}`.slice(0, 300),
          },
        });
        ref = `expense:${e.id}`;
      } else if (u.kind === 'CASH_OUT' && u.bankAccountId && !u.inAccount) {
        const p = await db.pendingOutflow.create({
          data: { userId, bankAccountId: u.bankAccountId, amount: r2(u.amount), direction: 'IN', kind: 'TRANSFER', description: `Cash out — ${what}`.slice(0, 300), expectedDate: at(input.date), sourceRef: `refi:${refi.id}` },
        });
        ref = `pending:${p.id}`;
      }
      recorded.push({ ...u, propertyId: u.kind === 'CASH_OUT' || u.kind === 'HELD_BY_LENDER' || u.kind === 'OTHER' ? u.propertyId ?? null : propertyId, ref });
    }
  } catch (err) {
    await db.loanRefinance.update({ where: { id: refi.id }, data: { usesJson: recorded as any } });
    await undoRefinance(userId, refi.id).catch(() => null);
    throw err;
  }
  await db.loanRefinance.update({ where: { id: refi.id }, data: { usesJson: recorded as any } });

  // Statements from those managers dated after closing: recorded again, the new loan's lines find it.
  const statements = profiles.length ? await db.reconciliationStatement.groupBy({
    by: ['profileId'], where: { userId, profileId: { in: profiles.map(p => p.id) }, statementDate: { gte: at(input.date) } }, _count: { _all: true },
  }).catch(() => []) : [];
  return {
    id: refi.id, newLoanId: refi.newLoanId,
    managers: profiles.map(p => ({ id: p.id, name: p.name, statementsSince: (statements as any[]).find(s => s.profileId === p.id)?._count?._all ?? 0 })),
    released: (await db.property.findMany({ where: { userId, id: { in: released } }, select: { address: true, nickname: true } })).map(p => p.nickname || p.address),
  };
}

/** Take a refinance back: what it recorded removed, the old loans and their properties as they were, the new loan removed if it made it and nothing else is on it. */
export async function undoRefinance(userId: string, id: string) {
  const r = await db.loanRefinance.findFirst({ where: { id, userId } });
  if (!r) throw new RefinanceError('Refinance not found.', 404);
  const uses = (r.usesJson as unknown as UseRecord[]) ?? [];
  for (const u of uses) {
    if (!u.ref) continue;
    const [kind, ref] = [u.ref.slice(0, u.ref.indexOf(':')), u.ref.slice(u.ref.indexOf(':') + 1)];
    if (kind === 'taxpay') await undoTaxPayment(userId, ref).catch(() => null);
    else if (kind === 'expense') await db.expense.deleteMany({ where: { id: ref, userId } });
    else if (kind === 'pending') await db.pendingOutflow.deleteMany({ where: { id: ref, userId, cleared: false } });
  }
  const paidOff = (r.paidOffJson as unknown as { loanId: string; before: LoanSnap }[]) ?? [];
  const c = (r.collateralJson as unknown as CollateralJson) ?? { kept: [], released: [], before: [], escrow: { accounts: [], taxes: [] }, profiles: [] };
  let keptNewLoan: string | null = null;
  await db.$transaction(async tx => {
    for (const p of c.profiles ?? []) await tx.reconciliationProfile.updateMany({ where: { id: p.id, userId }, data: { loanIds: p.loanIds } });
    for (const a of c.escrow?.accounts ?? []) await tx.utilityAccount.update({ where: { id: a.id }, data: { escrowLoanId: a.from } }).catch(() => null);
    for (const t of c.escrow?.taxes ?? []) await tx.taxAssessment.update({ where: { id: t.id }, data: { escrowLoanId: t.from } }).catch(() => null);
    for (const o of paidOff) {
      const b = o.before;
      await tx.loan.updateMany({
        where: { id: o.loanId, userId, refinancedById: r.id },
        data: { isActive: b.isActive, currentBalance: b.currentBalance != null ? new Prisma.Decimal(b.currentBalance) : null, paidOffAt: b.paidOffAt ? at(b.paidOffAt) : null, payoffAmount: b.payoffAmount != null ? new Prisma.Decimal(b.payoffAmount) : null, endReason: b.endReason, refinancedById: b.refinancedById },
      });
    }
    for (const b of c.before ?? []) {
      if (!b.existed) { await tx.loanCollateral.deleteMany({ where: { loanId: b.loanId, propertyId: b.propertyId } }); continue; }
      await tx.loanCollateral.updateMany({ where: { loanId: b.loanId, propertyId: b.propertyId }, data: { releasedAt: b.releasedAt ? at(b.releasedAt) : null, releaseNote: b.releaseNote } });
    }
    if (c.newLoanBefore && c.newLoanBefore.propertyId == null) await tx.loan.updateMany({ where: { id: r.newLoanId, userId }, data: { propertyId: null } });
    if (r.newLoanCreated) {
      const used = await tx.loanPayment.count({ where: { loanId: r.newLoanId } }) + await tx.loanRefinance.count({ where: { newLoanId: r.newLoanId, id: { not: r.id } } })
        + await tx.loan.count({ where: { refinancedById: { not: null }, id: r.newLoanId } });
      if (used === 0) await tx.loan.deleteMany({ where: { id: r.newLoanId, userId } });
      else keptNewLoan = r.newLoanId;
    }
    await tx.loanRefinance.delete({ where: { id: r.id } });
  });
  return { ok: true, keptNewLoan };
}

/** The refinances a loan was part of: the one that paid it off and the one that made it, with what each did. */
export async function refinancesOf(userId: string, loanId: string) {
  const loan = await db.loan.findFirst({ where: { id: loanId, userId }, select: { id: true, refinancedById: true } });
  if (!loan) return [];
  const rows = await db.loanRefinance.findMany({ where: { userId, OR: [{ newLoanId: loanId }, ...(loan.refinancedById ? [{ id: loan.refinancedById }] : [])] }, orderBy: { date: 'desc' } });
  const loanIds = [...new Set(rows.flatMap(r => [r.newLoanId, ...((r.paidOffJson as any[]) ?? []).map(p => p.loanId)]))];
  const loans = await db.loan.findMany({ where: { id: { in: loanIds } }, select: { id: true, lender: true } });
  const propIds = [...new Set(rows.flatMap(r => { const c = r.collateralJson as any; return [...(c?.kept ?? []), ...(c?.released ?? [])]; }))];
  const props = await db.property.findMany({ where: { id: { in: propIds } }, select: { id: true, address: true, nickname: true } });
  const pname = (id: string) => { const p = props.find(x => x.id === id); return p ? p.nickname || p.address : 'a property'; };
  return rows.map(r => {
    const c = r.collateralJson as any;
    return {
      id: r.id, date: day(r.date)!, role: r.newLoanId === loanId ? 'made' as const : 'paid-off' as const,
      newLoan: { id: r.newLoanId, lender: loans.find(l => l.id === r.newLoanId)?.lender ?? 'the new loan', amount: Number(r.newAmount), created: r.newLoanCreated },
      paidOff: ((r.paidOffJson as any[]) ?? []).map(p => ({ loanId: p.loanId, lender: p.lender, payoff: p.payoff })),
      uses: ((r.usesJson as any[]) ?? []).map(u => ({ kind: u.kind, label: u.label ?? null, amount: u.amount, property: u.propertyId ? pname(u.propertyId) : null, recorded: !!u.ref })),
      kept: (c?.kept ?? []).map(pname), released: (c?.released ?? []).map(pname),
      notes: r.notes,
    };
  });
}

/** A loan's collateral changed by hand: a property added, released on a day, put back, or taken off. */
export async function setCollateral(userId: string, loanId: string, propertyId: string, action: { add?: boolean; release?: string | null; note?: string | null; remove?: boolean }) {
  const loan = await db.loan.findFirst({ where: { id: loanId, userId }, select: { id: true, propertyId: true } });
  if (!loan) throw new RefinanceError('Loan not found.', 404);
  if (!(await db.property.findFirst({ where: { id: propertyId, userId }, select: { id: true } }))) throw new RefinanceError('Property not found.', 404);
  if (loan.propertyId === propertyId) throw new RefinanceError('That is the loan’s own property.');
  if (action.remove) { await db.loanCollateral.deleteMany({ where: { loanId, propertyId } }); return; }
  if (action.add) { await db.loanCollateral.upsert({ where: { loanId_propertyId: { loanId, propertyId } }, create: { loanId, propertyId }, update: {} }); return; }
  if (action.release !== undefined) {
    if (action.release && !/^\d{4}-\d{2}-\d{2}$/.test(action.release)) throw new RefinanceError('Give the day it was released.');
    await db.loanCollateral.updateMany({ where: { loanId, propertyId }, data: { releasedAt: action.release ? at(action.release) : null, releaseNote: action.release ? action.note?.trim() || null : null } });
  }
}

export { lenderBase, newLoanName, shortStreet };
