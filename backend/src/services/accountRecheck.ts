/**
 * One account checked against its own PDFs, now, with the free readers (no model): the bills
 * those readers take are put right (services/textRecheck.ts), email bills saved as their whole
 * total are split (services/emailTotals.ts), late fees folded into the next bill are worked out
 * again (services/carriedFees.ts), and a loan statement brings the account's loan up to date
 * (services/loanStatements.ts). It says what it did to each bill and what it left — a bill the
 * owner edited by hand is left unless they ask for the PDF's figures — so nothing is a mystery.
 */
import { db } from '../config/db';
import { recheckStoredStatements, type RecheckLine } from './textRecheck';
import { repairEmailTotals } from './emailTotals';
import { settleCarriedFees } from './carriedFees';
import { syncLoanFromStatement } from './loanStatements';
import { reconcileRecent, reconcileStatement } from './billIdentity';
import type { ExtractedBillData } from './pdfImportService';

const r2 = (n: number) => Math.round(n * 100) / 100;

async function carriedTotal(utilityAccountId: string): Promise<number> {
  const a = await db.statement.aggregate({ where: { utilityAccountId }, _sum: { carriedFee: true } });
  return r2(Number(a._sum.carriedFee ?? 0));
}

export interface AccountRecheck {
  lines: RecheckLine[];
  fixed: number;
  ownerEdited: number;
  notRead: number;
  emailSplit: number;
  feesRemoved: number;
  loan: { balance: number | null; rate: number | null; payment: number | null; dueDay: number | null } | { none: string } | null;
}

export async function recheckAccount(userId: string, utilityAccountId: string, opts: { includeOwnerEdited?: boolean; textOf?: (pdfKey: string) => Promise<string>; recentDays?: number } = {}): Promise<AccountRecheck | null> {
  const acct = await db.utilityAccount.findFirst({ where: { id: utilityAccountId, property: { userId } }, select: { id: true } });
  if (!acct) return null;
  const feesBefore = await carriedTotal(utilityAccountId);
  const r = await recheckStoredStatements({ accountIds: [utilityAccountId], includeOwnerEdited: !!opts.includeOwnerEdited, textOf: opts.textOf, recentDays: opts.recentDays });
  // The newest bills' own arithmetic too (#278), before the late-fee check below.
  await reconcileRecent(utilityAccountId).catch(() => null);
  const emailSplit = await repairEmailTotals([utilityAccountId]);
  await settleCarriedFees(utilityAccountId).catch(() => null);
  const feesAfter = await carriedTotal(utilityAccountId);

  // The loan: from the newest statement that read as a loan statement.
  let loan: AccountRecheck['loan'] = null;
  const linked = await db.loan.findUnique({ where: { utilityAccountId }, select: { id: true } });
  const rows = await db.statement.findMany({ where: { utilityAccountId, isDownPayment: false }, orderBy: { statementDate: 'desc' }, select: { statementDate: true, rawDataJson: true }, take: 24 });
  const newest = rows.find(s => (s.rawDataJson as Record<string, unknown> | null)?.loanStatement);
  if (newest) {
    const ex = { loanStatement: (newest.rawDataJson as any).loanStatement, statementDate: newest.statementDate.toISOString().slice(0, 10) } as ExtractedBillData;
    await syncLoanFromStatement(utilityAccountId, ex);
  }
  const after = await db.loan.findUnique({ where: { utilityAccountId }, select: { currentBalance: true, interestRate: true, monthlyPayment: true, dueDay: true } });
  if (after) {
    loan = newest
      ? { balance: after.currentBalance != null ? Number(after.currentBalance) : null, rate: after.interestRate != null ? Number(after.interestRate) : null, payment: after.monthlyPayment != null ? Number(after.monthlyPayment) : null, dueDay: after.dueDay }
      : { none: "None of the statements on file read as a loan statement, so the loan's balance and rate were left as they are." };
  } else if (linked == null && newest) {
    loan = { none: 'No loan could be made from the statements.' };
  }

  return {
    lines: r.lines.sort((a, b) => b.statementDate.localeCompare(a.statementDate)),
    fixed: r.fixed,
    ownerEdited: r.lines.filter(l => l.outcome === 'owner-edited').length,
    notRead: r.lines.filter(l => l.outcome === 'not-read').length,
    emailSplit,
    feesRemoved: r2(feesBefore - feesAfter),
    loan,
  };
}

/**
 * Every night: each active account with a bill in the last 75 days checked the same way, free (the
 * text readers, no model), so a misread is put right without the owner pressing anything. Bills
 * the owner edited are left. Results kept for the audit report (`figure-check:last`).
 */
export async function nightlyFigureCheck(): Promise<{ accounts: number; fixed: number; feesRemoved: number; emailSplit: number; loans: number }> {
  const accounts = await db.utilityAccount.findMany({
    where: { isActive: true, statements: { some: { statementDate: { gte: new Date(Date.now() - 75 * 86_400_000) } } } },
    select: { id: true, property: { select: { userId: true } } },
  });
  let fixed = 0, feesRemoved = 0, emailSplit = 0, loans = 0;
  for (const a of accounts) {
    const r = await recheckAccount(a.property.userId, a.id, { recentDays: 75 }).catch(() => null);
    if (!r) continue;
    fixed += r.fixed; feesRemoved = r2(feesRemoved + Math.max(0, r.feesRemoved)); emailSplit += r.emailSplit;
    if (r.loan && !('none' in r.loan)) loans++;
  }
  return { accounts: accounts.length, fixed, feesRemoved, emailSplit, loans };
}

/**
 * Once (`bill-identity:v2`): bills whose carried balance the identity check dropped as "counted
 * twice" because Sollux's own payments said nothing was owed. Some had printed "payment received
 * $0.00" against a previous balance with a penalty in it (City of Imperial), so the past due was
 * real. Each is read again from its PDF with the free readers (the previous-balance box among them),
 * then checked against its own printed breakdown; the account's late fees folded into the next bill
 * are worked out again. A bill neither puts right is left as it is and counted.
 */
export async function repairDoubleCarried(opts: { textOf?: (pdfKey: string) => Promise<string>; rowsOf?: (pdfKey: string) => Promise<string> } = {}): Promise<{ found: number; reread: number; restored: number; left: number }> {
  const rows = await db.statement.findMany({
    where: { rawDataJson: { path: ['identityFixed'], equals: 'double-carried' } },
    select: { id: true, utilityAccountId: true },
  });
  if (!rows.length) return { found: 0, reread: 0, restored: 0, left: 0 };
  const r = await recheckStoredStatements({ statementIds: rows.map(s => s.id), textOf: opts.textOf, rowsOf: opts.rowsOf });
  let restored = 0;
  for (const s of rows) if (await reconcileStatement(s.id).catch(() => 'skipped') === 'printed') restored++;
  for (const id of new Set(rows.map(s => s.utilityAccountId))) await settleCarriedFees(id).catch(() => null);
  const left = await db.statement.count({ where: { id: { in: rows.map(s => s.id) }, rawDataJson: { path: ['identityFixed'], equals: 'double-carried' } } });
  return { found: rows.length, reread: r.fixed, restored, left };
}

/**
 * Once (`balance-ledger:v1`): every bill on file that says it carried a balance in, read again from its PDF
 * with the free readers — the balance-forward invoice's table among them (applyBalanceLedgerFromText). A
 * hauler's invoices went in with the balance forward as carried though a payment printed under it had
 * cleared it ($320.00 carried on a bill that asked $105.25), and one as $210.50 due where it asked $105.25;
 * nothing read those lines, and the nightly check reaches back 75 days only. Each account touched then has
 * its newest bills checked (#278), its email-only bills split again against the corrected bill before them,
 * and its late fees folded into the next bill worked out again.
 */
export async function rereadCarriedBills(opts: { textOf?: (pdfKey: string) => Promise<string>; rowsOf?: (pdfKey: string) => Promise<string> } = {}): Promise<{ checked: number; fixed: number; accounts: number; emailSplit: number }> {
  const rows = await db.statement.findMany({
    where: { pdfS3Key: { not: null }, pastDueCarried: { not: null }, isDownPayment: false, isScheduled: false, utilityAccount: { property: { user: { isDemo: false } } } },
    select: { id: true },
  });
  if (!rows.length) return { checked: 0, fixed: 0, accounts: 0, emailSplit: 0 };
  const r = await recheckStoredStatements({ statementIds: rows.map(s => s.id), textOf: opts.textOf, rowsOf: opts.rowsOf });
  const fixedIds = r.lines.filter(l => l.outcome === 'fixed').map(l => l.statementId);
  const accounts = [...new Set((await db.statement.findMany({ where: { id: { in: fixedIds } }, select: { utilityAccountId: true } })).map(s => s.utilityAccountId))];
  let emailSplit = 0;
  for (const id of accounts) {
    await reconcileRecent(id).catch(() => null);
    emailSplit += await repairEmailTotals([id]).catch(() => 0);
    await settleCarriedFees(id).catch(() => null);
  }
  return { checked: r.checked, fixed: r.fixed, accounts: accounts.length, emailSplit };
}
