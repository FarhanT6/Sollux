/**
 * Statements already on file read again by the free text readers that check their own arithmetic:
 * an HOA manager's running ledger (applyLedgerFromText), a credit union's loan statement
 * (applyLoanStatementFromText), and — from the page-ordered text — a previous-balance summary box
 * (applyPreviousBalanceBoxFromText, City of Imperial), IID's lines (applyIidFromText) and a balance-forward invoice's table
 * (applyBalanceLedgerFromText: a hauler's BALANCE FORWARD / PAYMENT / CURRENT CHARGES). Bills those layouts were read wrong — an HOA bill as its whole
 * balance, a loan bill as its total plus the past due again, or as $0 — kept their figures until
 * the owner re-read each account, and re-reading needed the model. This reads each saved PDF's
 * text layer (no model), and where a reader takes the bill and its figures differ from what is
 * stored, the stored figures follow it: the bill's own charge, what it carried, its printed total,
 * its due date, its ledger payments and loan figures. Fees logged with payments and fees folded
 * into the next bill go back on (restoreLateFees), the late-fee check runs again for the account,
 * and a loan statement brings its loan up to date. Bills the owner edited are left.
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { downloadDocument } from './s3Service';
import { applyLedgerFromText, applyLoanStatementFromText, applyPreviousBalanceBoxFromText, applyIidFromText, applyBalanceLedgerFromText, type ExtractedBillData } from './pdfImportService';
import { layoutText } from './pdfForms';
import { restoreLateFees } from './lateFees';
import { settleCarriedFees } from './carriedFees';
import { syncLoanFromStatement } from './loanStatements';
import pdfParse from '../lib/pdfParse';
const near = (a: unknown, b: unknown) => Math.abs(Number(a ?? 0) - Number(b ?? 0)) < 0.01;

export interface RecheckLine {
  statementId: string; statementDate: string;
  outcome: 'fixed' | 'same' | 'not-read' | 'owner-edited' | 'email';
  before?: { charge: number; carried: number | null }; after?: { charge: number; carried: number | null; total: number };
}

export async function recheckStoredStatements(opts: {
  userId?: string; categories?: string[]; textOf?: (pdfKey: string) => Promise<string>;
  /** Only these accounts (any category). */
  accountIds?: string[];
  /** Only these bills (any category). */
  statementIds?: string[];
  /** Also bills the owner edited by hand: the owner asked for the PDF's figures. */
  includeOwnerEdited?: boolean;
  /** Only bills dated in the last this many days (the nightly check). */
  recentDays?: number;
  /** The page-ordered text (the box and IID readers need labels beside their amounts); else read from the PDF. */
  rowsOf?: (pdfKey: string) => Promise<string>;
} = {}): Promise<{ checked: number; fixed: number; loans: number; lines: RecheckLine[] }> {
  const rows = await db.statement.findMany({
    where: {
      pdfS3Key: { not: null }, isDownPayment: false, isScheduled: false,
      ...(opts.recentDays ? { statementDate: { gte: new Date(Date.now() - opts.recentDays * 86_400_000) } } : {}),
      ...(opts.accountIds ? { utilityAccountId: { in: opts.accountIds } } : {}),
      ...(opts.statementIds ? { id: { in: opts.statementIds } } : {}),
      utilityAccount: {
        ...(opts.accountIds || opts.statementIds ? {} : { category: { in: (opts.categories ?? ['LOAN', 'HOA', 'OTHER']) as never[] } }),
        ...(opts.userId ? { property: { userId: opts.userId } } : {}),
      },
    },
    orderBy: { statementDate: 'asc' },
    select: { id: true, utilityAccountId: true, pdfS3Key: true, statementDate: true, amountDue: true, pastDueCarried: true, carriedFee: true, rawDataJson: true },
  });
  let checked = 0, fixed = 0, loans = 0;
  const lines: RecheckLine[] = [];
  const touched = new Set<string>();
  for (const s of rows) {
    const raw = (s.rawDataJson && typeof s.rawDataJson === 'object' && !Array.isArray(s.rawDataJson) ? s.rawDataJson : {}) as Record<string, unknown>;
    const line: RecheckLine = { statementId: s.id, statementDate: s.statementDate.toISOString().slice(0, 10), outcome: 'not-read' };
    if (raw.emailNotice) { lines.push({ ...line, outcome: 'email' }); continue; }
    if (raw.ownerEditedAt && !opts.includeOwnerEdited) { lines.push({ ...line, outcome: 'owner-edited' }); continue; }
    let text = '';
    let buffer: Buffer | null = null;
    try {
      if (opts.textOf) text = await opts.textOf(s.pdfS3Key!);
      else { buffer = await downloadDocument(s.pdfS3Key!); text = (await pdfParse(buffer)).text ?? ''; }
    } catch { lines.push(line); continue; }
    checked++;
    const ex = {} as ExtractedBillData;
    applyLedgerFromText(text, ex);
    if (ex.amountDue == null) applyLoanStatementFromText(text, ex);
    // A "previous balance / payment received / total current charges" box (City of Imperial) and IID's
    // lines: read from the page-ordered text, each only when its figures add up to a total the bill prints.
    let boxRead = false;
    if (ex.amountDue == null) {
      const pageText = opts.rowsOf ? await opts.rowsOf(s.pdfS3Key!).catch(() => '') : buffer ? await layoutText(buffer).catch(() => '') : text;
      if (pageText) {
        applyPreviousBalanceBoxFromText(pageText, ex);
        if (ex.amountDue == null) applyIidFromText(pageText, ex);
        if (ex.amountDue == null) applyBalanceLedgerFromText(pageText, ex);
        boxRead = ex.amountDue != null;
      }
    }
    if (ex.amountDue == null || ex.statedTotalDue == null) {
      // A loan statement whose figures do not add up still tells its loan the balance and rate.
      if (ex.loanStatement) { ex.statementDate = s.statementDate.toISOString().slice(0, 10); if (await syncLoanFromStatement(s.utilityAccountId, ex).catch(() => null)) loans++; }
      lines.push(line);
      continue;
    }
    const carried = ex.previousBalance != null && Math.abs(ex.previousBalance) > 0.005 ? ex.previousBalance : null;
    const ownCharge = Number(s.amountDue ?? 0) - Number(s.carriedFee ?? 0);
    const same = near(ownCharge, ex.amountDue) && near(s.pastDueCarried, carried) && near(raw.statedTotalDue, ex.statedTotalDue)
      && (!ex.ledgerPayments?.length || Array.isArray(raw.ledgerPayments)) && (!ex.loanStatement || !!raw.loanStatement);
    const beforeFig = { charge: Number(s.amountDue ?? 0), carried: s.pastDueCarried != null ? Number(s.pastDueCarried) : null };
    if (same) lines.push({ ...line, outcome: 'same', before: beforeFig });
    if (!same) {
      await db.statement.update({
        where: { id: s.id },
        data: {
          amountDue: ex.amountDue,
          chargesExcludingFees: ex.currentCharges ?? ex.amountDue,
          pastDueCarried: carried,
          balance: ex.statedTotalDue,
          // A ledger's or loan statement's fees come back below; a summary box says nothing of fees, so they stay.
          ...(boxRead ? {} : { penaltiesFees: null }),
          ...(ex.dueDate ? { dueDate: new Date(`${ex.dueDate}T00:00:00Z`) } : {}),
          rawDataJson: {
            ...raw,
            statedTotalDue: ex.statedTotalDue, totalDue: ex.statedTotalDue, previousBalance: ex.previousBalance ?? null, pastDue: carried ?? undefined,
            currentCharges: ex.currentCharges ?? ex.amountDue, paymentsReceived: ex.paymentsReceived ?? null,
            ...(ex.chargeBreakdown ? { chargeBreakdown: ex.chargeBreakdown } : {}),
            ...(boxRead ? {} : { ledgerPayments: ex.ledgerPayments ?? null, loanStatement: ex.loanStatement ?? null }),
            recheckedFromText: new Date().toISOString().slice(0, 10),
            // The PDF's own figures replace whatever the identity check made of the old ones.
            identityFixed: undefined,
            // The owner asked for the PDF's figures over their own: theirs are no longer kept.
            ...(raw.ownerEditedAt && opts.includeOwnerEdited ? { ownerEditedAt: undefined, ownerFiguresReplacedAt: new Date().toISOString() } : {}),
          } as Prisma.InputJsonValue,
        },
      });
      // Fees logged with payments and fees folded into the next bill are not on the PDF: they go back on.
      await restoreLateFees(s.id, null);
      fixed++;
      touched.add(s.utilityAccountId);
      lines.push({ ...line, outcome: 'fixed', before: beforeFig, after: { charge: ex.amountDue, carried, total: ex.statedTotalDue } });
    }
    if (ex.loanStatement) {
      ex.statementDate = s.statementDate.toISOString().slice(0, 10);
      if (await syncLoanFromStatement(s.utilityAccountId, ex).catch(() => null)) loans++;
    }
  }
  for (const id of touched) await settleCarriedFees(id).catch(() => null);
  return { checked, fixed, loans, lines };
}
