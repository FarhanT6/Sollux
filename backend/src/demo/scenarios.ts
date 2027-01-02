/**
 * Every problem Sollux has been built to handle, staged in the demo portfolio (demo/portfolio.ts),
 * so a developer finds each one on the page it belongs to. Each scenario says what it shows and
 * where; the list goes into docs/DEMO.md and the demo panel (Settings → Account → Demo data).
 *
 * Bills that need the app's own follow-ups are filed through services/saveStatement.ts, and the
 * after-filing passes (late fees folded into the next bill, billed loans, bill identity) run as they
 * do on real bills — so what the demo shows is what the app itself makes of these situations.
 * All people, numbers and amounts are invented.
 */
import type { PrismaClient, Prisma } from '@prisma/client';
import { saveStatement, buildRawData } from '../services/saveStatement';
import { applyPolicyDocument, fillPolicyFromFinance, type ExtractedBillData } from '../services/pdfImportService';
import { settleCarriedFees } from '../services/carriedFees';
import { checkBillCredited } from '../services/providerActivity';
import { linkBilledLoans } from '../services/billedLoans';
import { recheckStoredStatements } from '../services/textRecheck';
import { repairNoticesFiledAsBills } from '../services/noticesAsBills';
import { settleAutopay } from '../services/autopay';
import { propertyFacts, cleanResearch, checkValue, checkImproved } from '../services/propertyReport';
import { encrypt } from '../crypto/encrypt';
import { logTaxPayment } from '../services/taxPayments';
import { recordNotice } from '../services/noticeTracker';

const DAY = 86_400_000;
const D = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d, 12));
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);
const addMonths = (d: Date, n: number) => D(d.getUTCFullYear(), d.getUTCMonth() + n, Math.min(d.getUTCDate(), 28));
const firstOf = (d: Date) => D(d.getUTCFullYear(), d.getUTCMonth(), 1);
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const r2 = (n: number) => Math.round(n * 100) / 100;
const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export interface DemoScenario {
  id: string;
  /** The problem, as the owner met it. */
  title: string;
  /** What the demo shows now that it is handled. */
  shows: string;
  /** Where to look in the app. */
  where: string;
}

type Ref = { id: string };
type Prop = { id: string; address: string; city: string; state: string; zip: string; nickname: string | null; apn: string | null };
export interface DemoAccount { id: string; spec: { p: { id: string }; provider: string; category: string; serviceLabel?: string }; statements: { id: string; statementDate: Date; dueDate: Date; amountDue: number; carried: number }[] }
export interface DemoLease { id: string; spec: { p: { id: string }; unit: string; rent: number; status?: string }; tenants: { id: string; fullName: string }[]; payments: { id: string; amount: number; paidDate: Date; method: string; periodDate: Date }[] }
export interface DemoLoan { id: string; spec: { p?: { id: string }; lender: string; type: string }; monthly: number }

export interface DemoContext {
  db: PrismaClient;
  userId: string;
  today: Date;
  props: Record<'seaview' | 'storefront' | 'home' | 'orchard' | 'imperial' | 'elcentro' | 'brawley' | 'palmbay' | 'lot', Prop>;
  banks: Record<'operating' | 'reserve' | 'personal' | 'mom', Ref>;
  people: Record<'mom' | 'brother', Ref>;
  accounts: DemoAccount[];
  leases: DemoLease[];
  loans: DemoLoan[];
  premiumFinanceAccountId: string;
  writePdf: (key: string, title: string, lines: [string, string][], note?: string) => Promise<string | null>;
  bump: (k: string, n?: number) => void;
}

export async function runScenarios(c: DemoContext): Promise<DemoScenario[]> {
  const { db, userId, today: TODAY, props: P, banks: B } = c;
  const y = TODAY.getUTCFullYear();
  const out: DemoScenario[] = [];
  const scn = (id: string, title: string, shows: string, where: string) => out.push({ id, title, shows, where });
  const acct = (p: Prop, provider: string, label?: string) => {
    const a = c.accounts.find(x => x.spec.p.id === p.id && x.spec.provider === provider && (!label || x.spec.serviceLabel === label));
    if (!a) throw new Error(`demo: no ${provider} at ${p.nickname}`);
    return a;
  };
  const leaseAt = (p: Prop, unit: string) => {
    const l = c.leases.find(x => x.spec.p.id === p.id && x.spec.unit === unit && x.spec.status !== 'ENDED');
    if (!l) throw new Error(`demo: no lease ${unit} at ${p.nickname}`);
    return l;
  };
  const loanOf = (lender: string) => { const l = c.loans.find(x => x.spec.lender === lender); if (!l) throw new Error(`demo: no loan ${lender}`); return l; };
  const tryEncrypt = (s: string) => { try { return encrypt(s); } catch { return null; } };
  const pdfKey = (p: Prop, accountId: string, at: Date, name = 'statement.pdf') => `${userId}/${p.id}/${accountId}/${at.toISOString().slice(0, 7)}/${name}`;

  // ── 1. A portal that shows bills as pages (Tyler self service) ─────────────────────────────────
  {
    const ec = acct(P.elcentro, 'City of El Centro');
    const older = ec.statements[ec.statements.length - 2];
    if (older) await db.payment.deleteMany({ where: { statementId: older.id } });
    await db.syncJob.create({ data: { utilityAccountId: ec.id, status: 'SUCCESS', startedAt: addDays(TODAY, -2), completedAt: addDays(TODAY, -2), statementsFound: 1, progress: 'Saved the newest bill’s page (this portal gives no PDFs)', costUsd: 0.06 } });
    scn('tyler-pages', 'A city portal that shows each bill as a page, never a PDF',
      'Each bill is the page Sollux saved (marked "Saved from the provider’s website"), the newest one saved the day it was billed. The bill before it is still unpaid: it stays Overdue — a newer page does not prove it paid — and Owed now counts both.',
      `${P.elcentro.nickname} → City of El Centro (website login: customer ID and account number on a Tyler self-service page)`);
  }

  // ── 2. A late fee folded into the next bill (10% of the previous balance, not listed) ──────────
  {
    const imp = acct(P.imperial, 'City of Imperial');
    const r = await settleCarriedFees(imp.id).catch(() => ({ changed: 0, findings: [] }));
    c.bump('carriedFeesFound', r.changed);
    scn('carried-fee', 'A city adds 10% to an unpaid balance without listing a late fee',
      'Two bills left unpaid; each next bill carried the balance in 10% bigger. Sollux finds the difference and puts it on the bill paid late as a late fee ("Late fee (added to the next bill)"). A shut-off notice is open.',
      `${P.imperial.nickname} → City of Imperial; Bills → Fees; Overview → Needs attention`);
  }

  // ── 2b. A payment logged in Sollux that the city had not received by its next bill ─────────────
  // The next bill printed "Payment received $0.00" and the balance carried in with its 10% added. It was
  // read with the whole total as its own charge; the identity check took the payment Sollux had on file
  // as proof nothing was owed and dropped the past due as "counted twice". Now the bill's own breakdown
  // decides: the past due stays, the free re-read takes the bill's box, and the 10% lands on the bill before.
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.imperial.id, providerName: 'City of Imperial', providerSlug: 'gmail-fallback', category: 'WATER', accountNumber: '123456-654321', billingCadence: 'MONTHLY', serviceLabel: 'Irrigation meter' } });
    c.bump('utilityAccounts');
    const thisAt = firstOf(TODAY), lastAt = addMonths(thisAt, -1), priorAt = addMonths(thisAt, -2);
    const prevBox = r2(64.1 * 1.1), current = 61.35, total = r2(prevBox + current);
    const bill = async (at: Date, ex: Partial<ExtractedBillData>, lines: [string, string][]) => {
      const full = { providerName: 'City of Imperial', accountNumber: '123456-654321', statementDate: ymd(at), dueDate: ymd(addDays(at, 14)), utilityType: 'WATER', ...ex } as ExtractedBillData;
      const key = pdfKey(P.imperial, a.id, at);
      const written = await c.writePdf(key, 'City of Imperial — water statement', [['BILLING DATE', ymd(at)], ...lines, ['DUE BY:', ymd(addDays(at, 14))]]);
      c.bump('statements');
      return saveStatement({ accountId: a.id, ex: full, statementDate: at, existing: null, rawData: { ...buildRawData(full, 'pdf_import', 'ai'), demo: true }, pdfS3Key: written ?? key, pdf: 'replace' });
    };
    const box = (prev: number, paid: number, cur: number): [string, string][] => [['PREVIOUS BALANCE', money(prev)], ['PAYMENT RECEIVED', money(paid)], ['TOTAL CURRENT CHARGES', money(cur)], ['TOTAL AMOUNT DUE', money(r2(prev - paid + cur))]];
    const prior = await bill(priorAt, { amountDue: 58.4, currentCharges: 58.4, previousBalance: null, statedTotalDue: 58.4 }, box(0, 0, 58.4));
    await db.payment.create({ data: { utilityAccountId: a.id, statementId: prior.id, amount: 58.4, paymentDate: addDays(priorAt, 10), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id } });
    const last = await bill(lastAt, { amountDue: 64.1, currentCharges: 64.1, previousBalance: null, paymentsReceived: 58.4, statedTotalDue: 64.1 }, box(58.4, 58.4, 64.1));
    // Paid on the city's website three days before the next bill went out; the city had not posted it.
    await db.payment.create({ data: { utilityAccountId: a.id, statementId: last.id, amount: 64.1, paymentDate: addDays(thisAt, -3), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id, notes: 'Paid online; the next bill printed it as not received' } });
    c.bump('payments', 2);
    // Read the way it was: the whole total as this month's own charge, the past due on top.
    const now = await bill(thisAt, { amountDue: total, currentCharges: total, previousBalance: prevBox, paymentsReceived: 0, statedTotalDue: total }, box(prevBox, 0, current));
    // The nightly free re-read of the bill's own page (services/textRecheck.ts): its box adds up, so it is taken.
    const page = [`BILLING DATE ${ymd(thisAt)}`, `PREVIOUS BALANCE ${money(prevBox)}`, `DUE BY: ${ymd(addDays(thisAt, 14)).slice(5).replace('-', '/')}/${String(thisAt.getUTCFullYear()).slice(2)}`,
      'PAYMENT RECEIVED $0.00', `TOTAL CURRENT CHARGES ${money(current)}`, 'TOTAL AMOUNT DUE', money(total)].join('\n');
    await recheckStoredStatements({ statementIds: [now.id], textOf: async () => page });
    await settleCarriedFees(a.id).catch(() => null);
    scn('logged-not-received', 'A payment logged in Sollux that the city had not received by its next bill',
      `Last month’s bill has a payment logged three days before the new bill went out, but the city’s bill printed "Payment received $0.00" and carried ${money(prevBox)} in (the balance plus 10%). The past due stays on the new bill — it is not dropped as "counted twice" because of the payment on file — its own charge is the ${money(current)} its box prints, and last month’s bill shows the 10% as a late fee. Check with the city whether the payment posted.`,
      `${P.imperial.nickname} → City of Imperial (Irrigation meter)`);
  }

  // ── 2b2. A hauler's balance-forward invoices, read whole and then from their own table ─────────
  // The invoice opens with BALANCE FORWARD and a payment that cleared it, then this period's service
  // and CURRENT CHARGES with the running balance; read whole, the balance forward went in as carried
  // and the email-only bill after it was split against that wrong total. The free reader of the
  // invoice's own lines (applyBalanceLedgerFromText) puts both right.
  {
    const h = await db.utilityAccount.create({ data: { propertyId: P.brawley.id, providerName: 'Coastal Hauling', providerSlug: 'gmail-fallback', category: 'TRASH', billingCadence: 'BIMONTHLY', accountNumber: '12-34 567890' } });
    const m0 = firstOf(TODAY), aAt = addMonths(m0, -6), bAt = addMonths(m0, -4), eAt = addDays(addMonths(m0, -2), -8);
    const rows = (forward: number, paid: number, charge: number): [string, string][] => [['BALANCE FORWARD', forward.toFixed(2)], ...(paid ? [['INTERNET C/C PAYMENT', paid.toFixed(2)] as [string, string]] : []), ['TRASH SERVICE', charge.toFixed(2)], ['CURRENT CHARGES:', `${charge.toFixed(2)}  ${r2(forward - paid + charge).toFixed(2)}`]];
    const save = async (at: Date, ex: Partial<ExtractedBillData>, lines: [string, string][] | null) => {
      const full = { providerName: 'Coastal Hauling', accountNumber: '12-34 567890', statementDate: ymd(at), dueDate: ymd(addDays(at, 49)), utilityType: 'TRASH', ...ex } as ExtractedBillData;
      const key = lines ? pdfKey(P.brawley, h.id, at) : null;
      const written = key && lines ? await c.writePdf(key, 'Coastal Hauling — invoice', lines) : null;
      c.bump('statements');
      return saveStatement({ accountId: h.id, ex: full, statementDate: at, existing: null, rawData: { ...buildRawData(full, lines ? 'pdf_import' : 'email', 'ai'), demo: true, ...(lines ? {} : { emailNotice: true }) }, pdfS3Key: written ?? key, pdf: 'replace' });
    };
    const a1 = await save(aAt, { amountDue: 105.25, currentCharges: 105.25, previousBalance: null, statedTotalDue: 105.25 }, rows(0, 0, 105.25));
    await db.payment.create({ data: { utilityAccountId: h.id, statementId: a1.id, amount: 105.25, paymentDate: addDays(aAt, 30), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id } });
    // Read whole: the balance forward as carried, though the payment printed under it cleared it.
    const b1 = await save(bAt, { amountDue: 105.25, currentCharges: 105.25, previousBalance: 105.25, statedTotalDue: 210.5 }, rows(105.25, 105.25, 105.25));
    // The next invoice known only from its email ($216.50 asked), split against the wrong $210.50: $6.00 charged.
    await save(eAt, { amountDue: 6, currentCharges: 6, previousBalance: 210.5, statedTotalDue: 216.5, fromEmailBody: true }, null);
    await db.statement.updateMany({ where: { utilityAccountId: h.id, statementDate: eAt }, data: { rawDataJson: { source: 'email', emailNotice: true, statedTotalDue: 216.5, previousBalance: 210.5, currentCharges: 6, splitFromEmailTotal: true, demo: true } } });
    c.bump('payments');
    // The free re-read of the invoice's own table, then the email split again against it.
    const table = ['BALANCE FORWARD  105.25', `${String(aAt.getUTCMonth() + 2).padStart(2, '0')} 01  INTERNET C/C PAYMENT  105.25`, 'TRASH   SERVICE  105.25', 'CURRENT CHARGES:  105.25  105.25'].join('\n');
    await recheckStoredStatements({ statementIds: [b1.id], textOf: async () => '', rowsOf: async () => table });
    await (await import('../services/emailTotals')).repairEmailTotals([h.id]);
    scn('balance-forward-invoice', 'A hauler’s invoice read from its own table',
      'Coastal Hauling’s invoice opens with BALANCE FORWARD $105.25 and the payment that cleared it, then this period’s $105.25. Read whole it went in as $105.25 carried and $210.50 due; read from its own lines it asks $105.25 with nothing carried, and the email-only invoice after it is split again: $111.25 charged, $105.25 carried (of $216.50). The statement PDF added later replaces that email bill instead of filing a second one.',
      `${P.brawley.nickname} → Coastal Hauling`);
  }

  // ── 2c. A water district's late notice filed as a bill ───────────────────────────────────────────
  // Vista Irrigation District's late notice demands the last bill's balance plus a $20 late payment
  // penalty by a shut-off date. The penalty was read as new charges, so the notice became a "bill": a
  // fake month due on the shut-off day, its $20 against the last bill ("down 96.6%"), the past due laid
  // back onto bills already paid. Filed the old way here, then put back as a notice the way the one-time
  // pass does it (services/noticesAsBills.ts); new ones are read as notices (applyLateNoticeFromText).
  {
    const vid = acct(P.orchard, 'Vista Irrigation District');
    // The newest bill, overdue: a notice is only the newest bill's checkpoint. On a day when the newest
    // bill is not due yet, it is moved back a few weeks (its period, date and due date together).
    const newest = [...vid.statements].sort((x, y) => x.statementDate.getTime() - y.statementDate.getTime()).at(-1);
    let late = newest ?? null;
    if (late && late.dueDate > addDays(TODAY, -20)) {
      const shift = Math.ceil((late.dueDate.getTime() - addDays(TODAY, -20).getTime()) / DAY);
      const row = await db.statement.findUniqueOrThrow({ where: { id: late.id }, select: { billingPeriodStart: true, billingPeriodEnd: true } });
      const back = (d: Date | null) => (d ? addDays(d, -shift) : null);
      await db.statement.update({ where: { id: late.id }, data: { statementDate: back(late.statementDate)!, dueDate: back(late.dueDate)!, billingPeriodStart: back(row.billingPeriodStart), billingPeriodEnd: back(row.billingPeriodEnd) } });
      late = { ...late, statementDate: back(late.statementDate)!, dueDate: back(late.dueDate)! };
    }
    if (late) {
      await db.payment.deleteMany({ where: { statementId: late.id } });
      // What the bill left unpaid, a $49.00 door-hanger fee charged since (no bill shows it yet), and the notice's $20.00 penalty.
      const owed = r2(late.amountDue + late.carried + 49), total = r2(owed + 20);
      const mailed = addDays(late.dueDate, 12), cutoff = addDays(TODAY, 2);
      const us = (d: Date) => `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
      const key = pdfKey(P.orchard, vid.id, mailed, 'late-notice.pdf');
      const written = await c.writePdf(key, 'Vista Irrigation District — late notice', [['LATE NOTICE', ''], ['Ending balance on last bill', owed.toFixed(2)], ['Late payment penalty', '20.00'], ['Balance due', total.toFixed(2)], ['Date mailed', us(mailed)], ['Service discontinued after 5 PM', us(cutoff)]],
        'Your water service will be discontinued if payment is not received by 5:00 PM on the date above.');
      // As it used to be filed: a "bill" of the penalty, the past due carried in, due on the shut-off day.
      await db.statement.create({ data: { utilityAccountId: vid.id, statementDate: mailed, dueDate: cutoff, amountDue: 20, pastDueCarried: owed, balance: total, pdfS3Key: written ?? key,
        rawDataJson: { source: 'pdf_import', extractedBy: 'ai', statedTotalDue: total, previousBalance: owed, currentCharges: 20, demo: true } } });
      c.bump('statements');
      const page = [`[Record*VI1*1*1234-5678-01*KEY=1234-5678-01*Index]`, `${owed.toFixed(2)} 20.00`, '', total.toFixed(2), '', `${String(mailed.getUTCMonth() + 1).padStart(2, '0')}/${String(mailed.getUTCDate()).padStart(2, '0')}/${mailed.getUTCFullYear()}${total.toFixed(2)}`,
        `<A:CUTOFF_DT>${us(cutoff)}</A:CUTOFF_DT> <A:NO>1234-5678-01</A:NO> <A:TOT_LATE_BAL>${total.toFixed(2)}</A:TOT_LATE_BAL>`, 'ECNALAB NO TSAL LLIB LATE PAYMENT PENALTY',
        'Please be aware that if your payment is not received by 5:00 PM , your water service will be discontinued until payment is received. www.vidwater.org',
        '* * * L A T E N O T I C E * * *', us(cutoff), 'To avoid having your water service discontinued and incurring additional fees, please pay your bill immediately. However, this will result in a $49.00 fee if FedEx delivers OR a $91.00 fee if VID delivers as well as an additional $204.00 if water service is disconnected.'].join('\n');
      const r = await repairNoticesFiledAsBills({ userId, today: TODAY, quiet: true, textOf: async k => (k === (written ?? key) ? page : '') });
      c.bump('noticesFromBills', r.converted);
    }
    scn('late-notice', 'A water district’s late notice was filed as a bill',
      'The late notice (the last bill’s balance plus a $20 late payment penalty, due by a shut-off date) is a notice, not a month of its own: the account shows a shut-off countdown and "Service shut off … unless paid" instead of "Pay by … to avoid a penalty", no fake bill compared with the last one, and the overdue bill it is about. Its balance is the newest bill’s checkpoint: the $49 door-hanger fee and the $20 penalty charged since show on that bill ("+ $69.00 late fee") and in what is owed, as the district’s own balance does.',
      `${P.orchard.nickname} → Vista Irrigation District; Overview → urgent notices`);
  }

  // ── 2d. A utility bill that fell between two tenant invoices ────────────────────────────────────
  // The last invoice was made before one of its bills was in Sollux, and the next one starts after that
  // bill's period ended, so the tenant was never billed for it. A new invoice picks it up, marked "not on
  // the last invoice" (services/reimbursement.ts draftInvoice).
  {
    const seaD = leaseAt(P.seaview, 'D');
    const reimb = await db.utilityReimbursement.findUnique({ where: { leaseId: seaD.id } });
    const last = reimb ? await db.reimbursementInvoice.findFirst({ where: { reimbursementId: reimb.id }, orderBy: { periodStart: 'desc' }, include: { lines: true } }) : null;
    if (last) {
      // A bill whose period ended inside the last invoice's dates, taken off it as if it had come in later.
      const stmts = await db.statement.findMany({ where: { id: { in: last.lines.map(l => l.statementId).filter((x): x is string => !!x) } }, select: { id: true, billingPeriodEnd: true, statementDate: true } });
      const late = stmts.find(st => (st.billingPeriodEnd ?? st.statementDate) >= last.periodStart);
      const line = late ? last.lines.find(l => l.statementId === late.id) : null;
      if (line && Number(last.paidAmount) === 0) {
        const total = r2(Number(last.total) - Number(line.amount));
        await db.reimbursementInvoiceLine.delete({ where: { id: line.id } });
        await db.reimbursementInvoice.update({ where: { id: last.id }, data: { subtotal: total, total } });
      }
    }
    scn('invoice-left-off', 'A utility bill fell between two tenant invoices',
      'The last utility invoice was made before one of its bills was in Sollux, and the next one starts after that bill’s period ended. A new invoice picks it up, marked "not on the last invoice"; struck out, it is offered once more and then left alone.',
      `${P.seaview.nickname} → Tenants → unit D → Utility reimbursement → Preview this month`);
  }

  // ── 2e. A phone bill on autopay that nobody logs ────────────────────────────────────────────────
  // The carrier takes each bill two days before it is due; nothing was logged, so its bills read overdue
  // and Owed now added them up. On autopay, each bill from the one chosen is recorded paid on its day.
  {
    const tm = acct(P.home, 'T-Mobile');
    const taken = tm.statements.filter(st => st.dueDate <= TODAY).slice(-2);
    for (const st of taken) {
      await db.payment.deleteMany({ where: { statementId: st.id } });
      await db.statement.update({ where: { id: st.id }, data: { amountPaid: null } });
    }
    if (taken.length) {
      await db.utilityAccount.update({ where: { id: tm.id }, data: { autopay: true, autopaySince: taken[0].dueDate, autopayDaysBefore: 2, autopayBankAccountId: B.operating.id } });
      c.bump('payments', (await settleAutopay(tm.id, { today: TODAY })).length);
    }
    scn('autopay', 'A phone bill on autopay that nobody logs',
      'The carrier takes each bill two days before it is due. Marked as on autopay (from the operating account), each bill is recorded paid on that day — "Autopay — recorded by Sollux" — so none reads overdue; the next one shows "Autopay takes it …", and the pay planner keeps that money in the operating account. Deleting one of those payments (it did not go through) leaves that bill unpaid for good. Autopay… → Paid by autopay from lists the next two bills too (not in Sollux yet, worked out from the bills\' usual due day), so autopay can start with next month\'s bill.',
      `Personal → T-Mobile (Family plan) → More… → Autopay…; Bills → the Autopay tag; Ask Sollux "plan my payments"`);
  }

  // ── 2f. Autopay turned on after the bills it was meant to pay ───────────────────────────────────
  // The owner turned autopay on from two bills back, but the carrier's newest bill still carries both as past
  // due: autopay did not take them. Sollux leaves them owed and Autopay… says why for each, instead of
  // "Nothing to record now" with no word on the bills it skipped.
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.storefront.id, providerName: 'Coastline Wireless Business (demo)', providerSlug: 'gmail-fallback', category: 'PHONE', accountNumber: '****7310', billingCadence: 'MONTHLY' } });
    const made: { id: string; dueDate: Date | null }[] = [];
    for (const [k, amountDue, carried] of [[-66, 194.4, 0], [-36, 171.4, 194.4], [-6, 171.6, 365.8]] as [number, number, number][]) {
      const issued = addDays(TODAY, k);
      made.push(await db.statement.create({ data: { utilityAccountId: a.id, statementDate: issued, dueDate: addDays(issued, 18), amountDue, pastDueCarried: carried, balance: amountDue + carried, sourceType: 'MANUAL', rawDataJson: { source: 'pdf_import', demo: true } as Prisma.InputJsonValue } }));
      c.bump('statements');
    }
    await db.utilityAccount.update({ where: { id: a.id }, data: { autopay: true, autopaySince: made[0].dueDate, autopayBankAccountId: B.operating.id } });
    await settleAutopay(a.id, { today: TODAY });
    scn('autopay-carried', 'Autopay turned on after the bills it was meant to pay',
      'Coastline Wireless was put on autopay from two bills back, but its newest bill still carries both as $365.80 past due — the carrier did not take them. Sollux leaves them owed, and says why on the account page itself — each bill\'s Autopay tag reads "not recorded" with the reason, and once the newest bill\'s day has passed the balance says it is not recorded and why, instead of "Autopay takes it …" — and Autopay… lists each under "Not recorded" with why (the bill that still carries it); a bill the owner had marked unpaid, whose autopay payment was deleted, or whose record was set aside for a payment that no longer pays it has "Autopay paid it — record it". A payment logged as pending never takes autopay\'s place.',
      `${P.storefront.nickname} → Coastline Wireless Business → More… → Autopay…`);
  }

  // ── 2g. Phones financed on the carrier's bill ───────────────────────────────────────────────────
  // The family plan's bill carries three devices on 24-month installment plans. Financed on this bill lists
  // each — its monthly part of the bill, payments made of 24, what is left and the month it is paid off — and
  // the counts move on by themselves each month. Read from the carrier's Equipment page, or added by hand.
  {
    const tm = acct(P.home, 'T-Mobile');
    const asOf = addDays(TODAY, -6);
    for (const [label, line, monthly, made, total, left, price] of [
      ['Phone (demo)', '0101', 41.67, 14, 24, 416.7, 1000], ['Phone (demo)', '0102', 41.67, 14, 24, 416.7, 1000], ['Tablet (demo)', '0103', 18.75, 5, 24, 356.25, 450],
    ] as [string, string, number, number, number, number, number][]) {
      await db.financedItem.create({ data: { userId, utilityAccountId: tm.id, label, lineLast4: line, monthly, paymentsMade: made, paymentsTotal: total, remaining: left, totalAmount: price, asOf } });
    }
    scn('financed-on-bill', 'Phones financed on the carrier’s bill',
      'The family plan’s bill carries two phones and a tablet on 24-month installment plans. Financed on this bill shows each one’s monthly part of the bill, payments made of 24, what is left and the month it is paid off ($102.09 a month, $1,189.65 left), moving on by itself each month. Read a screenshot of the carrier’s Equipment page to fill it in, or add one by hand; Paid off for one paid off early.',
      'Personal → T-Mobile (Family plan)');
  }

  // ── 2f. A water portal whose statement PDF is behind Pay Bill ──────────────────────────────────
  // WaterSmart's View Bill shows only the amount; the agent saved that page as the statement. Known now to
  // give PDFs behind Pay Bill (lib/portalRoutes.ts), the page is a stand-in the next fetch replaces.
  {
    const w = acct(P.seaview, 'City of Oceanside');
    const newest = w.statements[w.statements.length - 1];
    await db.utilityAccount.update({ where: { id: w.id }, data: { loginUrl: 'https://oceanside.watersmart.com/' } });
    if (newest) {
      const row = await db.statement.findUniqueOrThrow({ where: { id: newest.id }, select: { rawDataJson: true } });
      await db.statement.update({ where: { id: newest.id }, data: { notes: 'Saved from the portal’s View Bill page — the statement PDF (behind Pay Bill) replaces it on the next fetch', rawDataJson: { ...(row.rawDataJson as Record<string, unknown>), pageSaved: true, pdfToCome: true } as Prisma.InputJsonValue } });
    }
    scn('pdf-behind-pay-bill', 'A water portal whose statement PDF is behind Pay Bill',
      'City of Oceanside’s WaterSmart portal shows only the amount on View Bill, so its newest bill was saved as that page. Sollux knows the PDF is behind Pay Bill: the page waits as a stand-in, the next fetch is told the way there, and the PDF replaces it.',
      `${P.seaview.nickname} → City of Oceanside (water)`);
  }

  // ── 2g. Every fetch checks its own result; Sollux learns by portal software ────────────────────
  // Outcomes as the fetch worker records them (services/fetchOutcomes.ts): the water portal's PDF found
  // behind Pay Bill on another utility on the same software (its playbook), a trash portal failing twice,
  // whose bills come by email meanwhile (services/fetchLadder.ts).
  {
    const water = acct(P.seaview, 'City of Oceanside');
    const trash = acct(P.seaview, 'Waste Management');
    const at = (d: number) => addDays(TODAY, -d);
    await db.fetchOutcome.createMany({ data: [
      { userId, utilityAccountId: water.id, at: at(9), code: 'PAGE_ONLY', detail: 'Saved the bill’s page; the portal gives a PDF, which was not found.', host: 'oceanside.watersmart.com', vendor: 'watersmart', via: 'COMPUTER' },
      { userId, utilityAccountId: water.id, at: at(2), code: 'GOT', detail: '1 bill in.', host: 'oceanside.watersmart.com', vendor: 'watersmart', via: 'COMPUTER' },
      { userId, utilityAccountId: trash.id, at: at(8), code: 'NOT_FOUND', detail: 'The agent could not get to the statements. The billing page failed.', host: 'www.wm.com', vendor: 'site:wm.com', via: 'CLOUD' },
      { userId, utilityAccountId: trash.id, at: at(1), code: 'NOT_FOUND', detail: 'The agent could not get to the statements. The billing page failed.', host: 'www.wm.com', vendor: 'site:wm.com', via: 'CLOUD' },
    ] });
    // Playbooks are shared by every owner on the same software, so the demo never writes one.
    scn('fetch-outcomes', 'Every fetch checks its own result, and learns by portal software',
      'Each fetch is labelled from what is on file afterwards — got the bill, only the page, couldn’t find the statements — not from what the agent said. The water portal’s first run saved only the bill’s page; the next run, told to look behind Pay Bill (what runs on the same portal software learned), brought the PDF. The trash portal failed twice: Sollux keeps working on it, and since its bills also come by email, the account reads “Bills via bill email” meanwhile. (An account with no other way in would be listed in Needs you with the one thing that keeps its bills coming: paperless, the inbox or an upload.)',
      `${P.seaview.nickname} → City of Oceanside and Waste Management ("Bills via …" beside the website)`);
  }

  // ── 2h. A website that texts its sign-in code: only the owner can give it ──────────────────────
  // Learned from a run that asked (portalAgent learnCodeFrom): not fetched at night, put to the owner in
  // Needs you when its bill is due (services/fetchScheduler.ts, lib/fetchLadder.ts 'code').
  {
    const texted = c.accounts.find(a => a.spec.provider === 'City of Brawley');
    if (texted) {
      await db.utilityAccount.update({ where: { id: texted.id }, data: { codeFrom: 'OWNER', codeFromSetBy: 'learned' } });
      scn('code-from-owner', 'A website that texts its sign-in code',
        'City of Brawley’s portal texts a code to the owner’s phone at every sign-in, which Sollux cannot read. Learned from the last fetch, the account reads “Code: you type it (learned)”: it is not fetched at night (the run would stop at the code), and when its bill is due it is listed in Needs you under “Bills due that need your code” — Fetch now and type it. The owner can change it from the same menu.',
        'City of Brawley (water) — beside “Bills via …”; Settings → AI usage → Statement fetching');
    }
  }

  // ── 2i. A fetch the saved route finished with no AI steps ─────────────────────────────────────
  // The route runs to the bill and the click that gave its PDF (lib/fetchRoute.ts); it is kept per account
  // (acct:<id>), so the demo writes its own and clear.ts takes it away. Never a site-wide one (host:).
  {
    const gas = c.accounts.find(a => a.spec.provider === 'SoCalGas');
    const newest = gas?.statements[gas.statements.length - 1];
    if (gas && newest) {
      const at = addDays(TODAY, -1);
      await db.portalRecipe.upsert({ where: { key: `acct:${gas.id}` }, update: {}, create: { key: `acct:${gas.id}`, host: 'socalgas.com', successes: 3, steps: [
        { tool: 'fill_login', user: { tag: 'input', label: 'Username', type: 'text' }, pass: { tag: 'input', label: 'Password', type: 'password' } },
        { tool: 'click', target: { tag: 'button', label: 'Sign in' } },
        { tool: 'click', target: { tag: 'a', label: 'Billing & payments', href: '/billing' } },
        { tool: 'download', target: { tag: 'a', label: 'View bill (PDF)' } },
      ] as unknown as Prisma.InputJsonValue } });
      await db.syncJob.create({ data: { utilityAccountId: gas.id, status: 'SUCCESS', startedAt: at, completedAt: addDays(at, 0.001), statementsFound: 1, costUsd: 0,
        progress: `Replayed the saved route and brought in the ${ymd(newest.statementDate)} statement ($${newest.amountDue.toFixed(2)}, new) — the bill that was due, with no AI steps.` } });
      await db.utilityAccount.update({ where: { id: gas.id }, data: { lastAgentRunAt: at, lastSyncedAt: at, lastSyncStatus: 'SUCCESS' } });
      scn('saved-route-no-ai', 'A monthly fetch that costs nothing: the saved route runs to the bill',
        'Once a fetch has found its way to a bill, the way is kept — the sign-in, the clicks after it (without the detours the agent took on the way), and the link that gave the PDF. The next fetch replays all of it in the browser and downloads the bill without asking the AI anything; it finishes there when that is the bill that was due and none is missing before it. A bill PDF that downloads by itself as its page opens is filed and told to the agent, which goes on from there instead of looking for it again. Only a changed site or a missing month brings the AI in.',
        'SoCalGas — Settings → AI usage → Statement fetching ("Recipe saved", the last run’s line and its $0.00)');
    }
  }

  // ── 3. An HOA's running ledger that reprints the months before it ───────────────────────────────
  {
    const hoa = acct(P.palmbay, 'Keystone HOA');
    const sts = hoa.statements;
    if (sts.length >= 3) {
      const a = sts[sts.length - 3]!, b = sts[sts.length - 2]!;
      const aTotal = r2(a.amountDue + a.carried);
      const paidOn = addDays(a.dueDate, 12);
      await db.payment.updateMany({ where: { statementId: a.id }, data: { paymentDate: paidOn, notes: 'Paid 12 days late (eCheck)' } });
      const ledger = [
        { date: ymd(addDays(a.statementDate, -80)), amount: aTotal, description: 'eCheck payment' },
        { date: ymd(paidOn), amount: aTotal, description: 'eCheck payment' },
      ];
      const row = await db.statement.findUniqueOrThrow({ where: { id: b.id } });
      const raw = { ...(row.rawDataJson as Record<string, unknown>), ledgerPayments: ledger, previousBalance: aTotal + 25, paymentsReceived: aTotal,
        transactions: [{ date: ledger[0]!.date, description: 'eCheck payment', amount: -aTotal }, { date: ymd(addDays(a.dueDate, 1)), description: 'Late charge', amount: 25 }, { date: ledger[1]!.date, description: 'eCheck payment', amount: -aTotal }, { date: ymd(b.statementDate), description: 'Quarterly assessment', amount: b.amountDue }] };
      await db.statement.update({ where: { id: b.id }, data: { pastDueCarried: 25, balance: r2(b.amountDue + 25), rawDataJson: raw as Prisma.InputJsonValue } });
      // Its payment covered the late charge too.
      const bPay = await db.payment.findFirst({ where: { statementId: b.id } });
      if (bPay) await db.payment.update({ where: { id: bPay.id }, data: { amount: r2(Number(bPay.amount) + 25) } });
      const r = await settleCarriedFees(hoa.id).catch(() => ({ changed: 0, findings: [] }));
      c.bump('carriedFeesFound', r.changed);
    }
    scn('hoa-ledger', 'An HOA statement is a running ledger that reprints older payments',
      'Only the ledger’s credits dated after the bill before count as payments since; a quarter paid late brought a $25 late charge into the next statement’s balance.',
      `${P.palmbay.nickname} → Keystone HOA`);
  }

  // ── 4. A credit-union loan statement: the loan is updated from it ───────────────────────────────
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.home.id, providerName: 'Coastline Credit Union', providerSlug: 'gmail-fallback', category: 'LOAN', accountNumber: '0000881234', billingCadence: 'MONTHLY', serviceLabel: 'Auto loan — 2021 sample wagon' } });
    c.bump('utilityAccounts');
    let balance = 18_640.22;
    const rate = 5.24, pay = 412.36;
    for (let k = 6; k >= 1; k--) {
      const at = D(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - k + 1, 2);
      if (at > TODAY) continue;
      const interest = r2((balance * rate) / 1200), principal = r2(pay - interest);
      const begin = balance; balance = r2(balance - principal);
      const due = addDays(at, 18);
      const ex = {
        providerName: 'Coastline Credit Union', accountNumber: '0000881234', statementDate: ymd(at), dueDate: ymd(due), amountDue: pay, previousBalance: 0,
        utilityType: 'LOAN', documentKind: 'loan_statement', chargeBreakdown: { 'Regular payment': pay },
        loanStatement: { description: '2021 sample wagon', beginningBalance: begin, endingBalance: balance, regularPayment: pay, pastDue: 0, totalDue: pay, dueDate: ymd(due), apr: rate, ytdInterest: null,
          payments: [{ date: ymd(addDays(at, -14)), amount: pay, principal, interest, fees: null, balance }] },
      } as unknown as ExtractedBillData;
      const key = pdfKey(P.home, a.id, at);
      const written = await c.writePdf(key, 'Coastline Credit Union — loan statement', [['Loan:', '2021 sample wagon'], ['Beginning balance:', money(begin)], ['Ending balance:', money(balance)], ['Payment amount:', money(pay)], ['Past due:', money(0)], ['Total amount due:', money(pay)], ['Payment due date:', ymd(due)], ['APR:', `${rate}%`]]);
      const s = await saveStatement({ accountId: a.id, ex, statementDate: at, existing: null, rawData: { ...buildRawData(ex, 'pdf_import', 'text'), demo: true }, pdfS3Key: written, pdf: 'replace' });
      c.bump('statements');
      if (due < TODAY) { await db.payment.create({ data: { utilityAccountId: a.id, statementId: s.id, amount: pay, paymentDate: addDays(due, -3), paymentMethod: 'AUTOPAY', status: 'PAID', bankAccountId: B.personal.id } }); c.bump('payments'); }
    }
    scn('loan-statement', 'A credit union’s loan statement prints everything on one run-together row',
      'Each statement is read as a loan statement: the bill is the regular payment, and the loan on file takes the ending balance, rate, payment and due day; the loan page lists each payment split into principal and interest.',
      `${P.home.nickname} → Coastline Credit Union (and the loan it made under Money → Loans)`);
  }

  // ── 5. A loan that is an account's bills (premium financing) ────────────────────────────────────
  {
    await db.loan.create({ data: { userId, propertyId: P.seaview.id, loanType: 'INSTALLMENT_PLAN', lender: 'Harbor Premium Finance', utilityAccountId: c.premiumFinanceAccountId, originalAmount: 4_609, monthlyPayment: 512.4, currentBalance: 2_049.6, interestRate: 9.9, dueDay: 1, isActive: true, notes: 'Finances the Seaview policy' } });
    // The same debt typed in by hand before the account existed: set aside by the billed-loan pass.
    await db.loan.create({ data: { userId, propertyId: P.seaview.id, loanType: 'OTHER', lender: 'Harbor Premium Financing', originalAmount: 4_609, monthlyPayment: 512.4, currentBalance: 2_561.99, dueDay: 1, isActive: true, notes: 'Entered by hand' } });
    c.bump('loans', 2);
    await linkBilledLoans(userId).catch(() => []);
    scn('billed-loan', 'Premium financing showed as a loan and as bills — counted twice',
      'The finance company’s loan lives on its account: off the Loans tab and the Bills page’s loan rows, counted once in costs. A copy entered by hand ("Financing" vs "Finance") was set aside with a note.',
      `${P.seaview.nickname} → Harbor Premium Finance; Money → Loans (inactive copy)`);
  }

  // ── 5b. Insurance is insurance: premium financing as how a policy is paid; a policy document read in full ──────
  // Add made a premium finance agreement's account a LOAN account (its bills counted as debt service, no policy),
  // and a broker's signed proposal was filed as one month's bill with nothing saying what the premium was made of.
  {
    await db.loan.updateMany({ where: { utilityAccountId: c.premiumFinanceAccountId }, data: { originationDate: addMonths(TODAY, -3), downPayment: 1_100, notes: 'Premium finance agreement #7654321 — finance charge $212.40 over the term' } });
    // Set up from the finance company's papers: its policy took the agreement's number and no term.
    const placeholder = { carrier: 'Seabright Property & Casualty', policyType: 'PROPERTY' as const, policyNumber: '7654321', premiumAmount: 0, termPremium: null, effectiveDate: null, expirationDate: null, downPayment: null, isActive: true };
    await db.insurancePolicy.upsert({ where: { utilityAccountId: c.premiumFinanceAccountId }, create: { propertyId: P.seaview.id, utilityAccountId: c.premiumFinanceAccountId, ...placeholder }, update: placeholder });
    await fillPolicyFromFinance(c.premiumFinanceAccountId);
    // Last year's term: the broker's proposal with the carrier's quote — premium, taxes and fees, the agency fee, limits.
    // It ended the day this term's installments began.
    const firstDue = (await db.statement.findFirst({ where: { utilityAccountId: c.premiumFinanceAccountId, isDownPayment: true }, select: { dueDate: true } }))?.dueDate;
    const end = firstDue ?? addMonths(TODAY, -3), start = addMonths(end, -12);
    const premium = 3_880, tax = 116.4, stamp = 6.98, fee = 150, agency = 75, company = r2(premium + tax + stamp + fee);
    const docKey = `${userId}/documents/seaview-liability-proposal.pdf`;
    const written = await c.writePdf(docKey, 'Sample Brokerage — proposal and carrier quote', [
      ['Proposal for', 'Driftwood Holdings LLC'], ['Effective date', ymd(start)], ['Company Premium and Fees', money(company)], ['Agency Fee', money(agency)], ['Total Amount', money(r2(company + agency))],
      ['Each Occurrence Limit', '$1,000,000'], ['General Aggregate Limit', '$2,000,000'], ['Deductible', '$1,000'],
      ['Premium', money(premium)], ['Surplus Lines Tax', money(tax)], ['Stamping Fee', money(stamp)], ['Policy Fee', money(fee)], ['Premium including Taxes and Fees', money(company)],
    ]);
    await applyPolicyDocument(c.premiumFinanceAccountId, {
      providerName: 'Sample Brokerage', documentKind: 'policy_document', statementDate: ymd(addDays(start, -24)), accountNumber: null, utilityType: 'other',
      insurance: {
        policyNumber: 'SGL4410998', coverageStart: ymd(start), coverageEnd: ymd(end), termPremium: company, totalCost: r2(company + agency), agencyFee: agency,
        installment: null, serviceCharge: null, installmentsRemaining: null, renewedOn: null, insuranceType: 'LIABILITY', carrier: 'Sample Surplus Insurance Co',
        premiumLines: [{ label: 'Premium', amount: premium }, { label: 'Surplus Lines Tax', amount: tax }, { label: 'Stamping Fee', amount: stamp }, { label: 'Policy Fee', amount: fee }, { label: 'Agency fee', amount: agency }],
        coverageLimits: [{ label: 'Each Occurrence', amount: 1_000_000 }, { label: 'General Aggregate', amount: 2_000_000 }, { label: 'Medical Expense', amount: 5_000, note: 'any one person' }], deductible: 1_000,
      },
    } as unknown as ExtractedBillData, written ?? docKey);
    // A declarations page uploaded on the property's Documents tab, not read yet: Read it puts it on its policy.
    const decKey = `${userId}/documents/seaview-declarations.pdf`;
    const decWritten = await c.writePdf(decKey, 'Seabright Property & Casualty — declarations', [['Policy number', 'SPC4471020'], ['Policy period', `${ymd(addMonths(TODAY, -3))} to ${ymd(addMonths(TODAY, 9))}`], ['Dwelling', '$1,200,000'], ['Premium', '$4,240.00']]);
    await db.document.create({ data: { userId, propertyId: P.seaview.id, category: 'INSURANCE', title: 'Seabright declarations.pdf', s3Key: decWritten ?? decKey, sourceType: 'UPLOAD' } });
    c.bump('documents');
    scn('insurance-not-loan', 'Insurance paid through premium financing, and a policy document read in full',
      'A premium finance agreement’s account is insurance: the policy shows first, and the agreement below it as how the premium is paid (APR, finance charge, payments left) — counted as insurance, never a loan; an account Add made a LOAN account before is put back once. Last year’s broker proposal filled that term’s policy part by part — premium, surplus lines tax, stamping and policy fees, the agency’s fee, a month of it, each limit and the deductible — kept as the account’s history with its document, and its premium, paid for the term at once, on the statement list as a bill a month (Premium, month 1 of 12 …), each with its share of the premium, taxes and fees — so a profit and loss of this year has the months of it that fell in this year. On Add, the account a file goes to is found by typing (property, company, kind or number), the likely ones for the file first. On the property’s Documents tab that proposal is listed once (not again for its bill), and the declarations uploaded there has Read it, which puts an uploaded policy on its account.',
      `${P.seaview.nickname} → Harbor Premium Finance (Policy → Previous; the statements marked Premium, month … of 12); ${P.seaview.nickname} → Documents → Insurance`);
  }

  // ── 6. An insurer's installments read wrong; line them up with the insurer's records ────────────
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.imperial.id, providerName: 'Granite Shield Insurance', providerSlug: 'gmail-fallback', category: 'INSURANCE', accountNumber: 'GSH1234567', billingCadence: 'MONTHLY', notes: 'Pays the policy in installments with the insurer' } });
    c.bump('utilityAccounts');
    const start = addDays(addMonths(firstOf(TODAY), -7), 2);
    const inst = [{ label: 'Downpayment', date: start, amount: 312 }, ...Array.from({ length: 9 }, (_, k) => ({ label: `Installment ${k + 1} of 9`, date: addMonths(start, k + 1), amount: 187.2 }))];
    const fees = [{ label: 'Late Fee', date: addDays(inst[2]!.date, 27), amount: 20 }, { label: 'Reinstatement Fee', date: addDays(inst[2]!.date, 47), amount: 50 }];
    const paid: { date: Date; amount: number }[] = [
      { date: addDays(inst[0]!.date, 14), amount: 312 }, { date: addDays(inst[1]!.date, 15), amount: 187.2 },
      { date: addDays(inst[3]!.date, 18), amount: 444.4 },
      ...inst.slice(4).filter(p => addDays(p.date, 16) <= TODAY).map(p => ({ date: addDays(p.date, 16), amount: 187.2 })),
    ];
    // What was on file before: read one bill at a time, each with its own mistakes.
    const bills: { at: Date; amountDue: number; plan?: number; carried?: number; note?: string }[] = [
      { at: inst[0]!.date, amountDue: 312, note: 'Down payment' }, { at: inst[1]!.date, amountDue: 187.2 },
      { at: inst[2]!.date, amountDue: 187.2 },
      { at: inst[3]!.date, amountDue: 394.4, note: 'Read wrong: the overdue installment and the late fee counted as this bill’s own charge' },
      ...inst.slice(4).filter(p => p.date <= TODAY).map((p, k) => ({ at: p.date, amountDue: k === 0 ? 202.2 : 187.2, plan: k === 0 ? 15 : undefined, note: k === 0 ? 'Read wrong: an installment fee taken for a payment arrangement' : undefined })),
    ];
    let dupe: string | null = null;
    for (const b of bills) {
      const s = await db.statement.create({ data: { utilityAccountId: a.id, statementDate: b.at, dueDate: addDays(b.at, 20), amountDue: b.amountDue, balance: b.amountDue, paymentPlanAmount: b.plan ?? null, isDownPayment: b.note === 'Down payment', sourceType: 'EMAIL', notes: b.note ?? null, rawDataJson: { source: 'email', demo: true, chargeBreakdown: { 'Premium installment': b.amountDue } } as Prisma.InputJsonValue } });
      c.bump('statements');
      if (b.plan && !dupe) dupe = s.id;
    }
    if (dupe) { const d0 = await db.statement.findUniqueOrThrow({ where: { id: dupe } }); await db.statement.create({ data: { utilityAccountId: a.id, statementDate: addDays(d0.statementDate, 9), dueDate: d0.dueDate, amountDue: 187.2, balance: 187.2, sourceType: 'EMAIL', notes: 'A second copy of the same installment (from a reminder email)', rawDataJson: { source: 'email', demo: true } as Prisma.InputJsonValue } }); c.bump('statements'); }
    // Payments as logged: one nine days off, one at the invoice's figure with the fee, one twice.
    const logged = paid.map((p, k) => k === 2 ? { ...p, date: addDays(p.date, 9) } : k === 3 ? { ...p, amount: 202.2 } : p);
    if (logged.length > 4) logged.push({ ...logged[4]!, date: addDays(logged[4]!.date, 1) });
    for (const p of logged) { await db.payment.create({ data: { utilityAccountId: a.id, amount: p.amount, paymentDate: p.date, paymentMethod: 'CARD', status: 'PAID' } }); c.bump('payments'); }
    // The insurer's own pages, to upload in Line up with the insurer's records.
    const docKey1 = `${userId}/documents/granite-shield-policy-installments.pdf`, docKey2 = `${userId}/documents/granite-shield-payments-made.pdf`;
    const k1 = await c.writePdf(docKey1, 'Granite Shield Insurance — Policy Installments', [['Policy GSH1234567', ''], ['', ''], ...inst.map(p => [`${p.label}:`, `${ymd(p.date)}   ${money(p.amount)}`] as [string, string]), ['', ''], ...fees.map(f => [`${f.label}:`, `${ymd(f.date)}   ${money(f.amount)}`] as [string, string])], 'Installment fee: not charged on this policy.');
    const k2 = await c.writePdf(docKey2, 'Granite Shield Insurance — Payments Made', [['Policy GSH1234567', ''], ['', ''], ...paid.map(p => [`${ymd(p.date)}:`, `${money(p.amount)}   ${p.date > addDays(TODAY, -3) ? 'Pending' : 'Completed'}`] as [string, string])]);
    for (const [title, key] of [['Granite Shield — Policy Installments (the insurer’s records)', k1 ?? docKey1], ['Granite Shield — Payments Made (the insurer’s records)', k2 ?? docKey2]] as const) {
      await db.document.create({ data: { userId, propertyId: P.imperial.id, title, category: 'INSURANCE', s3Key: key, pageCount: 1, sourceType: 'UPLOAD', notes: 'Upload in Line up with the insurer’s records' } });
      c.bump('documents');
    }
    await db.insurancePolicy.create({ data: { propertyId: P.imperial.id, utilityAccountId: a.id, carrier: 'Granite Shield Insurance', policyType: 'LIABILITY', premiumAmount: 187.2, premiumFrequency: 'MONTHLY', termPremium: 1_996.8, policyNumber: 'GSH1234567', effectiveDate: start, expirationDate: addMonths(start, 12), isActive: true, notes: 'Landlord liability, paid in installments' } });
    c.bump('insurancePolicies');
    scn('insurer-lineup', 'An insurer’s installment bills read one at a time didn’t add up',
      'Bills on file carry an overdue installment counted as a bill’s own charge, a fee read as a payment arrangement and a second copy of one bill; payments were logged on other dates, once at the invoice’s figure and once twice. More… → Line up with Granite Shield’s records, with the insurer’s two pages (Documents), makes each installment one bill, puts each fee on the bill it was paid with, and corrects the payments (an extra $15 kept as a processing fee).',
      `${P.imperial.nickname} → Granite Shield Insurance → More… → Line up with the insurer’s records`);
  }

  // ── 7. The California FAIR Plan: found by policy number and mailing ZIP ────────────────────────
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.brawley.id, providerName: 'California FAIR Plan', providerSlug: 'gmail-fallback', category: 'INSURANCE', accountNumber: 'CFP 0012345', loginUrl: 'https://action.cfpnet.com/#/make-payment', lookupZip: '92227', billingCadence: 'ANNUAL', notes: 'A vacant house: the standard carrier would not renew' } });
    c.bump('utilityAccounts');
    for (const yr of [y - 1, y]) {
      const at = D(yr, 9, 12), amount = yr === y ? 1_384 : 1_212;
      if (at > TODAY) continue;
      const s = await db.statement.create({ data: { utilityAccountId: a.id, statementDate: at, dueDate: addDays(at, 19), amountDue: amount, balance: amount, sourceType: 'SCRAPER', notes: 'Saved from the make-a-payment page (amount due)', rawDataJson: { source: 'portal', demo: true, pageSaved: true, pdfToCome: false, chargeBreakdown: { 'Annual premium': amount } } as Prisma.InputJsonValue } });
      c.bump('statements');
      if (addDays(at, 19) < TODAY) { await db.payment.create({ data: { utilityAccountId: a.id, statementId: s.id, amount, paymentDate: addDays(at, 15), paymentMethod: 'ACH', status: 'PAID', bankAccountId: B.operating.id } }); c.bump('payments'); }
    }
    await db.insurancePolicy.create({ data: { propertyId: P.brawley.id, utilityAccountId: a.id, carrier: 'California FAIR Plan', policyType: 'PROPERTY', premiumAmount: 1_384, termPremium: 1_384, policyNumber: 'CFP 0012345', dwellingLimit: 210_000, deductible: 1_000, effectiveDate: D(y, 9, 31), expirationDate: D(y + 1, 9, 31), isActive: true, notes: 'Vacant dwelling' } });
    c.bump('insurancePolicies');
    scn('fair-plan', 'An insurer with no statement login — only a make-a-payment page',
      'The account’s website is the FAIR Plan’s make-payment page; Portal login asks for the mailing ZIP, and the policy number is typed with its space ("CFP 0012345"). Sollux saves the amount-due page as the bill and never pays.',
      `${P.brawley.nickname} → California FAIR Plan → Portal login`);
  }

  // ── 8. A policy statement that prints the payment already logged ────────────────────────────────
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.orchard.id, providerName: 'Summit Surplus Lines', providerSlug: 'gmail-fallback', category: 'INSURANCE', accountNumber: 'SSL7781200 001', billingCadence: 'ANNUAL' } });
    c.bump('utilityAccounts');
    const at = D(TODAY.getUTCMonth() >= 7 ? y : y - 1, 6, 1);
    const s = await db.statement.create({ data: { utilityAccountId: a.id, statementDate: at, dueDate: addDays(at, 14), amountDue: 3_980.4, amountPaid: 2_400, balance: 1_580.4, chargesExcludingFees: 3_980.4, sourceType: 'MANUAL', notes: 'Renewal billing statement: premium, payments received, balance', rawDataJson: { source: 'pdf_import', demo: true, chargeBreakdown: { 'Term premium': 3_712.9, 'Surplus lines tax and fees': 267.5 }, paymentsReceived: 2_400, statedTotalDue: 1_580.4 } as Prisma.InputJsonValue } });
    await db.payment.create({ data: { utilityAccountId: a.id, statementId: s.id, amount: 2_400, paymentDate: addDays(at, 76), paymentMethod: 'ACH', status: 'PAID', bankAccountId: B.operating.id, notes: 'Logged toward the renewal' } });
    await db.insurancePolicy.create({ data: { propertyId: P.orchard.id, utilityAccountId: a.id, carrier: 'Summit Surplus Lines', policyType: 'LIABILITY', premiumAmount: 3_980.4, termPremium: 3_980.4, policyNumber: 'SSL7781200 001', effectiveDate: at, expirationDate: addMonths(at, 12), isActive: true } });
    c.bump('statements'); c.bump('payments'); c.bump('insurancePolicies');
    scn('printed-payment', 'A part payment on a new policy read as Paid',
      'The statement printed "payments received $2,400.00" and the same $2,400.00 is logged against it; it is counted once, so the bill reads Overdue with $1,580.40 owed, and Owed now takes the part payment off.',
      `${P.orchard.nickname} → Summit Surplus Lines`);
  }

  // ── 9. A bill known only from its email ─────────────────────────────────────────────────────────
  {
    const w = acct(P.palmbay, 'Brevard County Water');
    const n = w.statements.length;
    if (n >= 2) {
      const prev = w.statements[n - 2]!, last = w.statements[n - 1]!;
      await db.payment.deleteMany({ where: { statementId: prev.id } });
      const prevTotal = r2(prev.amountDue + prev.carried);
      const row = await db.statement.findUniqueOrThrow({ where: { id: last.id } });
      await db.statement.update({ where: { id: last.id }, data: { pastDueCarried: prevTotal, balance: r2(last.amountDue + prevTotal), pdfS3Key: null, sourceType: 'EMAIL', notes: 'From the "your bill is ready" email — the PDF replaces it when it comes',
        rawDataJson: { ...(row.rawDataJson as Record<string, unknown>), source: 'email', emailNotice: true, statedTotalDue: r2(last.amountDue + prevTotal), previousBalance: prevTotal } as Prisma.InputJsonValue } });
    }
    scn('email-total', 'A bill known only from an email that gives one total',
      'The email’s total included last month’s unpaid bill; Sollux carries the bill before’s total and makes only the rest this bill’s charge, so nothing is counted twice.',
      `${P.palmbay.nickname} → Brevard County Water`);
  }

  // ── 10. A bill whose own figures don't add up ───────────────────────────────────────────────────
  {
    const wm = acct(P.storefront, 'Waste Management');
    const last = wm.statements[wm.statements.length - 1];
    if (last) {
      const row = await db.statement.findUniqueOrThrow({ where: { id: last.id } });
      await db.statement.update({ where: { id: last.id }, data: { rawDataJson: { ...(row.rawDataJson as Record<string, unknown>), statedTotalDue: r2(last.amountDue + 48.35) } as Prisma.InputJsonValue } });
    }
    scn('bill-identity', 'A bill whose charge plus carried balance isn’t its printed total',
      'The bill printed a total $48.35 above its charge with no carried balance read; Sollux cannot tell which figure is wrong, so it waits in Needs you → Bills that don’t add up.',
      `Overview → Needs you; ${P.storefront.nickname} → Waste Management`);
  }

  // ── 11. Bills from the latest email run to look at; the owner's figures vs the PDF ─────────────
  {
    const vid = acct(P.home, 'Vista Irrigation District');
    const edited = vid.statements[vid.statements.length - 1]!;
    const row = await db.statement.findUniqueOrThrow({ where: { id: edited.id } });
    await db.statement.update({ where: { id: edited.id }, data: { notes: 'Corrected by hand: the usage charge', rawDataJson: { ...(row.rawDataJson as Record<string, unknown>), ownerEditedAt: addDays(TODAY, -12).toISOString() } as Prisma.InputJsonValue } });
    const batch = `demo-${ymd(TODAY)}`;
    const items: { filename: string; extracted: Record<string, unknown>; match: Record<string, unknown> }[] = [
      { filename: 'Statement_Oct.pdf', extracted: { providerName: 'Rainbow Municipal Water', statementDate: ymd(addDays(TODAY, -6)), dueDate: ymd(addDays(TODAY, 15)), amountDue: 118.42, serviceAddress: '77 Unknown Ridge Rd, Fallbrook, CA', accountNumber: '55-0099-01', documentKind: 'utility_bill', utilityType: 'WATER' }, match: { confidence: 'low', reason: 'No property at this service address' } },
      { filename: 'eBill_notice.pdf', extracted: { providerName: 'SDG&E', statementDate: ymd(addDays(TODAY, -4)), dueDate: ymd(addDays(TODAY, 17)), amountDue: 61.07, accountNumber: '9999 888 777 6', documentKind: 'utility_bill', utilityType: 'ELECTRIC' }, match: { propertyId: P.orchard.id, confidence: 'low', reason: 'Two SDG&E accounts could be this one' } },
      { filename: 'VID_bill.pdf', extracted: { providerName: 'Vista Irrigation District', statementDate: ymd(edited.statementDate), dueDate: ymd(edited.dueDate), amountDue: r2(edited.amountDue + 9), documentKind: 'utility_bill', utilityType: 'WATER' }, match: { utilityAccountId: vid.id, propertyId: P.home.id, confidence: 'high', conflict: { statementId: edited.id, ownerAmount: edited.amountDue, statementAmount: r2(edited.amountDue + 9) } } },
    ];
    const review = [];
    for (const i of items) {
      const key = `pending-review/${userId}/${batch}/${i.filename}`;
      await c.writePdf(key, `${i.extracted.providerName} — statement`, [['Statement date:', String(i.extracted.statementDate)], ['Due date:', String(i.extracted.dueDate)], ['Amount due', money(Number(i.extracted.amountDue))]]);
      review.push({ ...i, s3Key: key });
    }
    await db.driveImportJob.create({ data: { userId, source: 'email', folderName: 'Bills by email', status: 'PARTIAL', totalFiles: 9, processedFiles: 9, autoImported: 6, needsReviewJson: review as unknown as Prisma.InputJsonValue, startedAt: addDays(TODAY, -1), finishedAt: addDays(TODAY, -1) } });
    scn('review', 'Bills an email run couldn’t place, and a bill whose PDF disagrees with figures typed by hand',
      'Two bills wait for an account (one unknown address, one of two SDG&E accounts); the Vista Irrigation bill typed by hand and its PDF disagree by $9.00 — choose which is right.',
      'Overview → Needs you; Add → Bills by email → Review');
  }

  // ── 12. Logins a site rejected, and a site that turns Sollux away ───────────────────────────────
  {
    const pass = tryEncrypt('demo-password'), user = tryEncrypt('owner@example.com');
    const withLogin = c.accounts.filter(a => ['SDG&E', 'SoCalGas', 'IID', 'FPL', 'Waste Management', 'Republic Services', 'City of Oceanside', 'City of Brawley', 'Cox Business'].includes(a.spec.provider));
    if (pass && user) for (const a of withLogin) await db.utilityAccount.update({ where: { id: a.id }, data: { usernameEnc: user, passwordEnc: pass } });
    const sdge = acct(P.seaview, 'SDG&E'), cox = acct(P.storefront, 'Cox Business');
    await db.utilityAccount.update({ where: { id: sdge.id }, data: { lastSyncStatus: 'FAILED', lastSyncError: 'Login failed: the site said the password is incorrect', lastAgentRunAt: addDays(TODAY, -1) } });
    await db.utilityAccount.update({ where: { id: cox.id }, data: { lastSyncStatus: 'FAILED', lastSyncError: 'The site turned the browser away (Access Denied) — open the connector on your computer and try again', lastAgentRunAt: addDays(TODAY, -2) } });
    for (const a of withLogin) {
      for (let k = 1; k <= 4; k++) {
        const at = addDays(TODAY, -k * 7);
        const failed = (a.id === sdge.id || a.id === cox.id) && k === 1;
        await db.syncJob.create({ data: { utilityAccountId: a.id, status: failed ? 'FAILED' : 'SUCCESS', startedAt: at, completedAt: addDays(at, 0.002), error: failed ? (a.id === sdge.id ? 'Login failed: the site said the password is incorrect' : 'Access Denied') : null, statementsFound: !failed && k === 4 ? 1 : 0, progress: failed ? null : k === 4 ? `Filed 1 statement: ${a.spec.provider} — new` : 'Nothing new since the last bill', costUsd: r2(0.03 + k * 0.01) } });
        c.bump('syncJobs');
      }
    }
    // A run the owner cancelled: the account is left as it was (still fetching fine).
    const fpl = acct(P.palmbay, 'FPL');
    await db.syncJob.create({ data: { utilityAccountId: fpl.id, status: 'FAILED', startedAt: addDays(TODAY, -3), completedAt: addDays(TODAY, -3), error: 'Cancelled by you', progress: 'Stopped before signing in', costUsd: 0.01 } });
    scn('logins', 'A website rejected the saved password; another turns automated sign-in away',
      'SDG&E (Seaview) needs its password fixed — listed in Needs you and Settings → Setup; Cox Business is a site that blocks robots, listed but not counted, with the connector as the way round; a run the owner cancelled on FPL left that account as it was. Each account’s fetch history is on its page.',
      `Overview → Needs you; ${P.seaview.nickname} → SDG&E; Settings → Setup`);
  }

  // ── 12c. Price changes: rent, every bill, insurance and tax over time ──────────────────────────
  // Nothing to stage: the portfolio's rent raises, bills that rise a little each year, insurance bills and tax
  // years are what services/priceChanges.ts draws.
  scn('price-changes', 'What everything costs, over time, as charts',
    'Money → Price changes draws one small chart for each unit’s rent (with its raises), every account’s bill (its own charge — late fees and past due left out), and each property’s insurance and property tax by year, each with how much it moved: a bill’s last 12 months against the 12 before, rent now against a year ago, a yearly price against the year before. A cost going up reads as bad, rent going up as good. Pick a property or one kind at the top; Show figures gives every value as a table.',
    'Money → Price changes');

  // ── 12d. A tax year read from the county's site: where it came from, and its breakdown ─────────
  {
    const latest = await db.taxAssessment.findFirst({ where: { propertyId: P.seaview.id }, orderBy: { taxYear: 'desc' } });
    if (latest) {
      await db.taxAssessment.update({ where: { id: latest.id }, data: { lookedUpAt: addDays(TODAY, -3), sourceNote: 'current bill page', sourceUrl: 'https://www.sdttc.com/', billNumber: latest.billNumber ?? 'DEMO-0001' } });
      scn('tax-year-breakdown', 'Where a tax year came from, and its breakdown',
        'Click a tax year: above its fields, where its figures came from — read from the county’s tax site on a date and from which page (current bill page, a prior-years tab, the defaulted bill), with the page and the bill PDF when there is one, or “no bill PDF on file” — and the bill itself: each installment with its due date, when it turns late and when it was paid, penalties and balance owed, the total, the values on the roll and every special assessment.',
        `Money → Taxes → ${P.seaview.nickname} → the latest year`);
    }
  }

  // ── 12e. Property tax paid late, or not at all: each half with its penalty, and the interest since July ──
  {
    const FY = TODAY.getUTCMonth() >= 6 ? TODAY.getUTCFullYear() : TODAY.getUTCFullYear() - 1; // the fiscal year that started last July
    const yearOf = (id: string) => db.taxAssessment.findFirst({ where: { propertyId: id, taxYear: `${FY - 1}-${String(FY).slice(2)}` } });
    const [unpaid, late, asked] = await Promise.all([yearOf(P.brawley.id), yearOf(P.orchard.id), yearOf(P.storefront.id)]);
    if (unpaid) {
      // As the county's delinquent roll shows it: the whole year in the 2nd installment, penalties and interest together.
      const tax = Number(unpaid.annualTaxAmount), half = r2(tax / 2), penalties = r2(Math.floor(half * 10 + 1e-6) / 100 * 2 + 10);
      const months = Math.max(1, (TODAY.getUTCFullYear() - FY) * 12 + TODAY.getUTCMonth() - 5), owed = r2(penalties + tax * 0.015 * months);
      await db.taxAssessment.update({ where: { id: unpaid.id }, data: { installment1Amount: null, installment2Amount: tax, penaltiesOwed: owed, balanceOwed: r2(tax + owed) } });
    }
    const ruled = (v: unknown, cost: number) => r2(Math.floor(Number(v) * 10 + 1e-6) / 100 + cost);
    if (late) await db.taxAssessment.update({ where: { id: late.id }, data: { installment2Paid: D(FY, 4, 2), installment2Delinquent: D(FY, 3, 10), installment2Penalty: ruled(late.installment2Amount, 10) } });
    if (asked) await db.taxAssessment.update({ where: { id: asked.id }, data: { installment1Paid: D(FY - 1, 11, 19), installment1Delinquent: D(FY - 1, 11, 10) } });
    scn('tax-paid-late', 'Property tax paid late or left unpaid, on the P&L',
      'The statement counts each half’s installment and leaves late penalties off, saying what it left. Tick Include property tax late penalties and interest and a year left unpaid counts each half with its own penalty in the months it covers, with the 1.5% a month the county adds from July as “Interest on unpaid property tax”, month by month. An installment paid after its date counts the penalty on file; one with none says so, with the state’s figure to add in one tap on the year.',
      `Finances → P&L → ${P.brawley.nickname} (unpaid) · ${P.orchard.nickname} (paid late) · Money → Taxes → ${P.storefront.nickname} → ${FY - 1}-${FY} (penalty to add)`);
  }

  // ── 12b. A login saved, but fetching left off on an active account ────────────────────────────
  // Older code could leave fetching off after an account was reactivated; it read "No website login".
  {
    const trash = c.accounts.find(a => a.spec.provider === 'Republic Services');
    if (trash) {
      await db.utilityAccount.update({ where: { id: trash.id }, data: { syncEnabled: false, isActive: true } });
      scn('fetching-off', 'A login saved, but fetching turned off',
        'The account has its website login, yet Sollux does not fetch it: fetching is off. The account page says so — “Fetching is off for this account” with Turn on — and its fallback list reads “Its website login is saved, but fetching is turned off”, not “No website login”. It is also in Needs you under the bills Sollux can’t get by itself.',
        'Republic Services — the account page, under its name');
    }
  }

  // ── 13–15. Loan payments: to check, from a servicer's receipt, scheduled, sent by Zelle ────────
  {
    const note = loanOf('Seller note — H. Abernathy'), valley = loanOf('Valley Mortgage Co.'), sunshine = loanOf('Sunshine Coast Mortgage');
    await db.outgoingTransaction.create({ data: { userId, bankAccountId: B.operating.id, plaidTransactionId: `email:demo-${userId}-zelle-1`, amount: r2(note.monthly + 2.08), date: addDays(TODAY, -9), name: 'You sent $' + r2(note.monthly + 2.08).toFixed(2) + ' to H ABERNATHY (Zelle)', matchType: 'LOAN', loanId: note.id, propertyId: P.elcentro.id, status: 'SUGGESTED' } });
    await db.outgoingTransaction.create({ data: { userId, bankAccountId: B.operating.id, plaidTransactionId: `demo-${userId}-out-valley`, amount: 1_478.66, date: addDays(TODAY, -16), name: 'VALLEY MTG PMT WEB', matchType: 'LOAN', loanId: valley.id, propertyId: P.imperial.id, status: 'UNMATCHED' } });
    c.bump('outgoingTransactions', 2);
    const zelle = await db.loanPayment.findMany({ where: { loanId: note.id }, orderBy: { date: 'desc' }, take: 4 });
    for (const p of zelle.slice(1)) await db.loanPayment.update({ where: { id: p.id }, data: { method: 'ZELLE', confirmationNumber: `ZL${p.id.slice(-8).toUpperCase()}`, notes: `Zelle to H. Abernathy — memo "412 Palo Verde ${p.periodDate?.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} payment"` } });
    const last = await db.loanPayment.findFirst({ where: { loanId: sunshine.id }, orderBy: { date: 'desc' } });
    if (last) {
      await db.loanPayment.update({ where: { id: last.id }, data: { method: 'ONLINE', confirmationNumber: 'SCM-88412907', notes: 'From Sunshine Coast Mortgage’s payment confirmation email' } });
      const nextPeriod = D(last.periodDate!.getUTCFullYear(), last.periodDate!.getUTCMonth() + 1, 1);
      if (nextPeriod > TODAY) {
        const sched = await db.loanPayment.create({ data: { loanId: sunshine.id, date: addDays(nextPeriod, -1), amount: last.amount, billAmount: last.billAmount, periodDate: nextPeriod, method: 'ONLINE', confirmationNumber: 'SCM-88419350', notes: 'Scheduled on the servicer’s website ("Your payment is scheduled")', status: 'PAID' } });
        await db.pendingOutflow.create({ data: { userId, bankAccountId: B.operating.id, amount: last.amount, description: 'Sunshine Coast Mortgage — scheduled payment', kind: 'SCHEDULED', direction: 'OUT', sourceRef: `loanpay:${sched.id}`, expectedDate: addDays(nextPeriod, -1), loanId: sunshine.id } });
        c.bump('loanPayments'); c.bump('pendingOutflows');
      }
    }
    // This month's seller-note check, in the mail.
    const thisPeriod = firstOf(TODAY);
    let check = await db.loanPayment.findFirst({ where: { loanId: note.id, periodDate: thisPeriod } });
    if (!check) { check = await db.loanPayment.create({ data: { loanId: note.id, date: addDays(TODAY, -3), amount: note.monthly, billAmount: note.monthly, periodDate: thisPeriod, method: 'CHECK', status: 'PAID' } }); c.bump('loanPayments'); }
    await db.loanPayment.update({ where: { id: check.id }, data: { method: 'CHECK', notes: 'Check #2187 mailed — it hasn’t come out of the account yet' } });
    await db.pendingOutflow.create({ data: { userId, bankAccountId: B.operating.id, amount: check.amount, description: 'Check #2187 to H. Abernathy (seller note)', kind: 'CHECK', direction: 'OUT', sourceRef: `loanpay:${check.id}`, expectedDate: check.date, loanId: note.id } });
    c.bump('pendingOutflows');
    scn('loan-payments', 'Loan payments seen in an email or the bank that Sollux couldn’t be sure of',
      'A Zelle to the seller-note holder for $2.08 more than the payment, and a bank debit to Valley Mortgage a few cents off, wait in Payments to check; earlier seller-note payments were logged from the Zelle emails by their memo; Sunshine Coast’s receipt email logged its payment, and next month’s scheduled payment is pending on the account; this month’s seller-note check is in the mail.',
      'Money → Loans → Payments to check; Settings → Banking (pending); Overview → Needs you');
  }

  // ── 16. Records that start partway: catch up ────────────────────────────────────────────────────
  scn('catch-up', 'Records that start partway make paid months look unpaid',
    'Valley Mortgage has payments logged only for the last seven months and Palo Verde unit 3’s rent only for six (and every lease before the two years of history): Mark mortgages paid to date and Mark rent paid to date fill them in, undone in one stroke. Republic Services’ bills before nine months ago have no payments on file and still read paid, because the bills after them carry nothing in.',
    'Money → Loans → Mark mortgages paid to date; Rent → Mark rent paid to date; Quail Run → Republic Services');

  // ── 17. A bank deposit of several checks ────────────────────────────────────────────────────────
  {
    const impLease = leaseAt(P.imperial, 'House'), ec3 = leaseAt(P.elcentro, 'Unit 3');
    const thisPeriod = firstOf(TODAY);
    for (const l of [impLease, ec3]) await db.rentPayment.deleteMany({ where: { leaseId: l.id, periodDate: thisPeriod } });
    const checks = [{ who: impLease.tenants[0]!.fullName, amount: 1_925, number: 2231, memo: `${thisPeriod.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })} rent + water` }, { who: ec3.tenants[0]!.fullName, amount: 1_195, number: 1187, memo: 'rent' }];
    const key = `${userId}/documents/deposit-details-${ymd(addDays(TODAY, -3))}.pdf`;
    const written = await c.writePdf(key, 'First Harbor Bank — deposit details', [['Deposit to Operating Checking ··4821', ''], ['Posted:', ymd(addDays(TODAY, -3))], ['Total:', money(3_120)], ['', ''], ...checks.map(ch => [`Check #${ch.number} — ${ch.who}:`, `${money(ch.amount)}  memo "${ch.memo}"`] as [string, string])], 'Upload in Read a bank deposit… — the bank feed shows only the total.');
    await db.document.create({ data: { userId, propertyId: P.imperial.id, title: 'Deposit details — 2 checks, $3,120.00', category: 'OTHER', s3Key: written ?? key, pageCount: 1, sourceType: 'UPLOAD' } });
    c.bump('documents');
    // The bank feed's line for it: kept as a check deposit to work out (services/checkDeposits.ts), not dropped.
    await db.incomingTransaction.create({ data: {
      userId, bankAccountId: B.operating.id, plaidTransactionId: `demo-${userId}-deposit-checks`, amount: 3_120, date: addDays(TODAY, -3),
      name: 'DEPOSIT ID NUMBER 100245', source: 'bank', channel: 'DEPOSIT', status: 'DEPOSIT',
    } });
    scn('deposit', 'A bank deposit of several checks matches no one’s rent',
      'The feed shows one $3,120.00 DEPOSIT; this month’s rent from the Sandpiper and Palo Verde unit 3 tenants isn’t logged. Incoming payments → Check deposits keeps it and works out which tenants’ payments add up to it — one set of tenants who pay by check, each paying what they owe and no other set fitting, is logged on its own with Undo; one it is less sure of is offered with Record these — and Read the checks… opens Read a bank deposit for it, where the deposit details (Documents) split it into the two checks, rent first and the rest utilities; a check from someone not in Sollux yet has + New tenant on its row (the name from the check, the property, a space with no tenant or a new one, the rent most there pay).',
      'Money → Income → Incoming payments → Check deposits; Documents');
  }

  // ── 18. Checks and deposits in flight; cleared lately; one kept as still pending ────────────────
  {
    const back = leaseAt(P.orchard, 'Back');
    const thisMonth = await db.rentPayment.findFirst({ where: { leaseId: back.id, periodDate: firstOf(TODAY) } });
    if (thisMonth) {
      await db.rentPayment.update({ where: { id: thisMonth.id }, data: { depositedAt: addDays(TODAY, -2), bankAccountId: B.operating.id } });
      await db.pendingOutflow.create({ data: { userId, bankAccountId: B.operating.id, amount: thisMonth.amount, description: `Deposit: ${back.tenants[0]!.fullName} rent check`, kind: 'CHECK', direction: 'IN', sourceRef: `slip:r:${thisMonth.id}`, expectedDate: addDays(TODAY, -2) } });
    }
    await db.pendingOutflow.create({ data: { userId, bankAccountId: B.operating.id, amount: 420, description: 'Check #2099 to Green Tide Landscaping', kind: 'CHECK', direction: 'OUT', expectedDate: addDays(TODAY, -11), cleared: true, clearedAt: addDays(TODAY, -5), clearedBy: `plaid:demo-${userId}-2099` } });
    await db.pendingOutflow.create({ data: { userId, bankAccountId: B.operating.id, amount: 61.5, description: 'Check #2104 to City of Brawley', kind: 'CHECK', direction: 'OUT', expectedDate: addDays(TODAY, -15), clearedBy: 'kept', notes: 'Put back as still pending — the bank’s $61.50 that day was another payment' } });
    c.bump('pendingOutflows', 3);
    scn('in-flight', 'Money the bank hasn’t moved yet',
      'A rent check deposited two days ago (in, not credited), the seller-note check and the scheduled mortgage payment (out), a check that cleared last week, and one the owner put back as still pending; each account’s balance after they clear.',
      'Settings → Banking; Ask Sollux → pay plan');
  }

  // ── 18b. A rent check that bounced; another the bank says came back, not sure whose ─────────────
  {
    const front = leaseAt(P.orchard, 'Front');
    const thisPeriod = firstOf(TODAY);
    let pay = await db.rentPayment.findFirst({ where: { leaseId: front.id, periodDate: thisPeriod } });
    if (!pay) { pay = await db.rentPayment.create({ data: { leaseId: front.id, periodDate: thisPeriod, amount: front.spec.rent, paidDate: addDays(TODAY, -6), method: 'CHECK', status: 'RECEIVED', bankAccountId: B.operating.id } }); c.bump('rentPayments'); }
    await db.rentPayment.update({ where: { id: pay.id }, data: { method: 'CHECK', bankAccountId: B.operating.id, notes: 'Check #4410' } });
    const ret = await db.returnedDeposit.create({ data: {
      userId, bankAccountId: B.operating.id, amount: pay.amount, returnedOn: addDays(TODAY, -2), checkNumber: '4410', reason: 'NSF', bankFee: 12,
      source: 'EMAIL+BANK', refs: `email:demo-returned-${userId},plaid:demo-${userId}-returned`, detail: 'DEPOSITED ITEM RETURNED CHK 4410',
    } });
    const { markRentBounced } = await import('../services/bouncedRent');
    await markRentBounced(userId, [pay.id], { returnedOn: ymd(addDays(TODAY, -2)), reason: 'NSF', bankFee: 12, tenantFee: 25, source: 'EMAIL+BANK', returnedDepositId: ret.id });
    // The bank's email says a check came back but not into which account: two checks could be it.
    const back = leaseAt(P.orchard, 'Back');
    const backPay = await db.rentPayment.findFirst({ where: { leaseId: back.id, periodDate: thisPeriod } });
    if (backPay) {
      await db.rentPayment.update({ where: { id: backPay.id }, data: { method: 'CHECK' } });
      await db.returnedDeposit.create({ data: {
        userId, bankAccountId: null, amount: backPay.amount, returnedOn: addDays(TODAY, -1), source: 'EMAIL', refs: `email:demo-returned-2-${userId}`,
        detail: 'Returned Deposited Item Notice',
      } });
    }
    c.bump('bouncedRentPayments');
    scn('bounced', 'A tenant’s rent check bounced',
      `Orchard Lane Front’s ${money(Number(pay.amount))} check #4410 came back for not enough money: the bank’s email and its DEPOSITED ITEM RETURNED line were one return, tied to the check by its number and marked bounced on its own — off the rent (owed again), the bank’s $12 fee an expense, a $25 returned-check fee charged to the tenant, shown struck through in the payment history with Undo, as paid then returned on the ledger and as Bounced on the timeline. Another returned check from an email that named no account waits in Bounced checks and Needs you for the owner to say whose. Any payment’s Edit has Bounced… (when it came back, why, the fees; the same check’s other payments go with it).`,
      'Money → Income → Incoming payments → Bounced checks; Rent → Orchard Lane Front’s row → payment history; its Ledger; Overview → Needs you');
  }

  // ── 18c. Bills named by the month billed; two billed in one month ─────────────────────────────
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.storefront.id, providerName: 'Ridgeline Propane (demo)', providerSlug: 'gmail-fallback', category: 'GAS', accountNumber: '55-120934', billingCadence: 'MONTHLY' } });
    c.bump('utilityAccounts');
    const last = firstOf(addMonths(TODAY, -1)), before = firstOf(addMonths(TODAY, -2)), three = firstOf(addMonths(TODAY, -3));
    const bills: [Date, number][] = [[addDays(three, 13), 64.1], [addDays(before, 13), 71.35], [addDays(last, 3), 88.2], [addDays(last, 28), 92.75]];
    for (const [on, amount] of bills) {
      await db.statement.create({ data: { utilityAccountId: a.id, statementDate: on, dueDate: addDays(on, 21), billingPeriodEnd: addDays(on, -5), amountDue: amount } });
      c.bump('statements');
    }
    const name = (d: Date) => d.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
    scn('bill-months', 'Bills named by the month they were billed',
      `Ridgeline Propane's bills are named and placed by the month billed, not the month due (one out the 14th and due early the next month is that month's). ${name(last)} has two — the 4th and the 29th — and ${name(before)} has its own, so the one out the 29th is named and placed as next month's; had ${name(before)} had none, the one out the 4th would have been its. Costs charge each bill in that month too. Two that cannot be told apart (the months on both sides have bills) both stay, the later reads "(2nd)", and Needs you lists the month.`,
      `Bills → ${P.storefront.nickname} → Ridgeline Propane; the account's statements; Money → Costs`);
  }

  // ── 19. Wallets: moves seen in the bank and the app's email are one entry ──────────────────────
  {
    const venmo = await db.wallet.findFirst({ where: { userId, kind: 'VENMO' } });
    const cash = await db.wallet.findFirst({ where: { userId, kind: 'CASH' } });
    const plaidId = `demo-${userId}-venmo-cashout`;
    await db.incomingTransaction.create({ data: { userId, bankAccountId: B.operating.id, plaidTransactionId: plaidId, amount: 1_850, date: addDays(TODAY, -6), name: 'VENMO CASHOUT', status: 'IGNORED', reviewNote: 'A move from Venmo — recorded in Cash, checks & apps, not rent' } });
    if (venmo) await db.walletMovement.create({ data: { walletId: venmo.id, date: addDays(TODAY, -6), amount: -1_850, type: 'TO_BANK', bankAccountId: B.operating.id, description: 'Transfer to Operating Checking', source: 'email+bank', sourceRef: `plaid:${plaidId}`, seenRefs: [`email:demo-venmo-${userId}`, `plaid:${plaidId}`] } });
    const atm = `demo-${userId}-atm`;
    await db.outgoingTransaction.create({ data: { userId, bankAccountId: B.operating.id, plaidTransactionId: atm, amount: 300, date: addDays(TODAY, -8), name: 'ATM WITHDRAWAL 4821', status: 'IGNORED' } });
    if (cash) await db.walletMovement.create({ data: { walletId: cash.id, date: addDays(TODAY, -8), amount: 300, type: 'FROM_BANK', bankAccountId: B.operating.id, description: 'ATM withdrawal', note: 'Cash for the plumber at Unit B', source: 'bank', sourceRef: `plaid:${atm}`, seenRefs: [`plaid:${atm}`] } });
    // A cash balance typed in by hand before the Cash wallet: shown, not counted.
    const pool = await db.bankAccount.create({ data: { userId, name: 'Cash on hand (typed in)', accountType: 'CASH_POOL', sortOrder: 9 } });
    await db.bankBalance.create({ data: { bankAccountId: pool.id, balance: 900, asOfDate: addDays(TODAY, -200), source: 'manual' } });
    c.bump('walletMovements', 2); c.bump('bankAccounts');
    scn('wallets', 'Cash, checks on hand and app balances were invisible',
      'A Venmo cash-out seen in both the bank feed and Venmo’s email is one move (never read as rent); an ATM withdrawal went into Cash, with the owner’s note of what it was for (any entry takes one: + note); cash and check rent shows in the wallets until deposited; an old typed-in cash balance is shown but not counted.',
      'Money → Cash, checks & apps; Settings → Banking; Overview → Cash position');
  }

  // ── 20. Rent with the utilities in one payment; a payment moved to utilities ───────────────────
  {
    const d = leaseAt(P.seaview, 'D');
    const inv = await db.reimbursementPayment.findFirst({ where: { leaseId: d.id }, orderBy: { paidDate: 'desc' } });
    const rent = d.payments.filter(p => p.periodDate < firstOf(TODAY)).sort((a, b) => b.paidDate.getTime() - a.paidDate.getTime())[0];
    if (inv && rent) {
      await db.reimbursementPayment.update({ where: { id: inv.id }, data: { paidDate: rent.paidDate, notes: `Paid with the rent: one Zelle of ${money(rent.amount + Number(inv.amount))}` } });
      await db.rentPayment.update({ where: { id: rent.id }, data: { notes: `Rent ${money(rent.amount)} of one Zelle of ${money(rent.amount + Number(inv.amount))} — the rest went to the water/trash invoice` } });
    }
    await db.reimbursementPayment.create({ data: { leaseId: d.id, amount: 64.12, paidDate: addDays(TODAY, -70), method: 'ZELLE', bankAccountId: B.operating.id, notes: 'Moved from rent (Edit → It was utilities)' } });
    scn('rent-utilities', 'A tenant pays the water and trash back with the rent',
      'One Zelle covers the rent and the utility invoice: the month’s rent first, the rest to the invoice; a payment logged as rent was moved to utilities.',
      `${P.seaview.nickname} → unit D; Rent → Tenants`);
  }

  // ── 21. Rent paid in the tenant portal (Stripe) ─────────────────────────────────────────────────
  {
    const a = leaseAt(P.seaview, 'A');
    const now = await db.rentPayment.findFirst({ where: { leaseId: a.id, periodDate: firstOf(TODAY) } });
    if (now) await db.rentPayment.update({ where: { id: now.id }, data: { method: 'ACH', status: 'PENDING', stripePaymentIntentId: `pi_demo_${userId.slice(-10)}_1`, expectedDate: addDays(TODAY, 3), notes: 'Paid in the tenant portal — the bank debit is clearing' } });
    const before = await db.rentPayment.findFirst({ where: { leaseId: a.id, periodDate: addMonths(firstOf(TODAY), -2) } });
    if (before) await db.rentPayment.update({ where: { id: before.id }, data: { method: 'CARD', stripePaymentIntentId: `pi_demo_${userId.slice(-10)}_2`, tenantFee: r2(Number(before.amount) * 0.029 + 0.3), notes: 'Paid by card in the tenant portal (the card fee is the tenant’s)' } });
    scn('rent-portal', 'Tenants paying in the portal',
      'This month’s rent from Seaview unit A is a bank debit still clearing (pending), an earlier month was by card with the fee on the tenant.',
      `Rent → This month; ${P.seaview.nickname} → unit A`);
  }

  // ── 22. Payments: split across bills, toward an arrangement, failed, scheduled, late fee logged ─
  {
    const sdge = acct(P.seaview, 'SDG&E');
    const two = sdge.statements.slice(-6, -4);
    if (two.length === 2) {
      await db.payment.deleteMany({ where: { statementId: { in: two.map(s => s.id) } } });
      const group = `demo-split-${userId.slice(-8)}`;
      for (const s of two) await db.payment.create({ data: { utilityAccountId: sdge.id, statementId: s.id, amount: r2(s.amountDue + s.carried), paymentDate: addDays(two[1]!.dueDate, -2), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id, splitGroupId: group, notes: 'One payment for two bills' } });
    }
    const gas = acct(P.seaview, 'SoCalGas');
    const planBill = gas.statements[gas.statements.length - 4];
    if (planBill) await db.payment.create({ data: { utilityAccountId: gas.id, amount: 165, paymentDate: addDays(planBill.dueDate, 4), paymentMethod: 'ONLINE', status: 'PAID', towardPlan: true, bankAccountId: B.operating.id, notes: 'An extra installment toward the payment arrangement' } });
    const planStart = gas.statements.find(s => s.statementDate >= addMonths(firstOf(TODAY), -8));
    if (planStart) await db.paymentPlan.create({ data: { utilityAccountId: gas.id, totalAmount: 990, remainingBalance: 330, monthlyAmount: 165, startDate: planStart.statementDate, endDate: addMonths(planStart.statementDate, 6), description: 'Past-due balance in six installments', status: 'ACTIVE' } });
    // An arrangement made before its down payment is paid: the down payment is due in ten days, and it is what the
    // account asks for until it is logged (then the installments, on the bills).
    const suite = acct(P.storefront, 'SDG&E', 'Suite 100');
    await db.paymentPlan.create({ data: { utilityAccountId: suite.id, totalAmount: 612.4, remainingBalance: 612.4, monthlyAmount: 41.12, downPayment: 120, downPaymentDue: addDays(TODAY, 10), startDate: addDays(TODAY, -1), description: 'Need more time to pay: down payment, then 12 installments on the bills', status: 'ACTIVE' } });
    // An arrangement the provider cancelled for missed installments: kept as history, what it still deferred owed again.
    const apts = acct(P.storefront, 'SDG&E', 'Apartments');
    await db.paymentPlan.create({ data: { utilityAccountId: apts.id, totalAmount: 480, remainingBalance: 320, monthlyAmount: 40, startDate: addMonths(TODAY, -5), status: 'CANCELLED', cancelledAt: addDays(TODAY, -12), cancelledBy: 'PROVIDER', cancelReason: 'missed the two installments before', description: 'Arrears in 12 installments' } });
    const cox = acct(P.storefront, 'Cox Business');
    const coxBill = cox.statements[cox.statements.length - 3];
    if (coxBill) {
      const p = await db.payment.findFirst({ where: { statementId: coxBill.id } });
      if (p) { await db.payment.update({ where: { id: p.id }, data: { status: 'FAILED', notes: 'Autopay returned — card expired' } }); await db.payment.create({ data: { utilityAccountId: cox.id, statementId: coxBill.id, amount: p.amount, paymentDate: addDays(p.paymentDate, 3), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id, notes: 'Paid again after the autopay failed' } }); }
    }
    const att = acct(P.home, 'AT&T');
    const attLast = att.statements[att.statements.length - 1];
    if (attLast && attLast.dueDate > TODAY) await db.payment.create({ data: { utilityAccountId: att.id, statementId: attLast.id, amount: attLast.amountDue, paymentDate: addDays(attLast.dueDate, -1), paymentMethod: 'AUTOPAY', status: 'PENDING', bankAccountId: B.personal.id, notes: 'Autopay scheduled' } });
    const bw = acct(P.brawley, 'City of Brawley');
    const lateBill = bw.statements[bw.statements.length - 3];
    if (lateBill) { await db.payment.create({ data: { utilityAccountId: bw.id, statementId: lateBill.id, amount: 6.15, paymentDate: addDays(lateBill.dueDate, 6), paymentMethod: 'CARD', status: 'PAID', lateFeeAdded: 6.15, feesAddedJson: [{ kind: 'late', amount: 6.15 }] as unknown as Prisma.InputJsonValue, feeAmount: 2.95, notes: 'The late fee, paid on its own' } }); }
    c.bump('payments', 5);
    scn('payments', 'Payments that aren’t one payment for one bill',
      'SDG&E at Seaview: one payment split across two bills. SoCalGas: a payment arrangement with an extra installment toward it. SDG&E Suite 100: an arrangement just made whose $120.00 down payment is due in ten days — it asks for the down payment, not an installment, until a payment of it is logged — the card’s Log the down payment opens Log payment filled in with it (deleting that payment makes it due again); the balance line says what to pay and of what (this bill, the past due not on the plan, the down payment), with no installment until the bill after the plan began. SDG&E Apartments: an arrangement SDG&E cancelled for missed installments — kept as history with who ended it and when, the $320.00 it still deferred owed again (Reinstate puts it back); an active plan’s card has Cancelled… for this, and says so when the newest bill stops billing the installment. Cox Business: an autopay that failed and was paid again. AT&T at home: autopay scheduled. City of Brawley: paid by card with a convenience fee each time, and a late fee logged on its own.',
      'The accounts named; Log payment on any of them');
  }

  scn('mistakes-undone', 'A payment put on the wrong tenant, and choosing tenants',
    'Finances → Income → Incoming payments: an applied transfer has Undo — what it logged goes, the tenant owes what they did, the sender’s name learned for them is forgotten, and it waits to be applied to the right tenant. A rent payment’s Edit (payment history) has Move to another tenant…. Log payment’s month list owes no more in the months before this one than the lease’s back rent (the newest of them first), and a typed amount is kept when a month is picked. Every tenant picker (3-day notice, Incoming payments, bank deposits, manager statements, Cash, checks & apps) is the property first, then its tenants. A change made in one tab shows in the others, and in the menu, without a refresh.',
    'Finances → Income → Incoming payments; Tenants & rent → a tenant’s Log payment and payment history; 3-day notices');

  // ── 23. Where you can save ──────────────────────────────────────────────────────────────────────
  scn('savings', 'Money leaking out in small ways',
    'Late fees (SDG&E Suite 100, City of Brawley), card convenience fees (City of Brawley), a bill up a third on last year (SDG&E Suite 100), the home insurance premium up, internet left on at the vacant Mesquite Cottage, two internet accounts at home, and high-rate loans (DSCR, HELOC) — each with a yearly figure and one action; Look into it researches offers.',
    'Insights → Where you can save');

  // ── 24. Personal money and family ───────────────────────────────────────────────────────────────
  {
    const email = `rosa.morgan+${userId.slice(-8)}@example.com`;
    const rosa = await db.user.upsert({ where: { email }, create: { email, fullName: 'Rosa Morgan', ownerUserId: userId }, update: { ownerUserId: userId } });
    await db.householdMember.update({ where: { id: c.people.mom.id }, data: { loginUserId: rosa.id } });
    scn('household', 'A parent’s and a brother’s money tracked alongside the owner’s',
      'Personal shows Everyone, Me, Rosa and Daniel: Rosa’s card, phone bill and expenses (she has her own family login), Daniel’s car loan; the owner’s personal bills sit with the home but stay out of the property’s costs.',
      'Personal; Bills → Personal');
  }

  // ── 25. A property manager's monthly statement ─────────────────────────────────────────────────
  {
    const heron = leaseAt(P.palmbay, 'House');
    const profile = await db.reconciliationProfile.create({ data: { userId, name: 'Sunrise Property Management', propertyId: P.palmbay.id, leaseId: heron.id, loanIds: [] as unknown as Prisma.InputJsonValue, managementFeeCategory: 'PROPERTY_MANAGEMENT', emailFrom: 'statements@sunrise-pm.example.com' } });
    for (const k of [2, 1]) {
      const m = addMonths(firstOf(TODAY), -k);
      const lines = [
        { type: 'RENT', targetId: heron.id, targetLabel: 'Heron Cove — House', description: `Rent ${m.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })}`, amount: 2_190, direction: 'CREDIT', date: ymd(addDays(m, 3)) },
        { type: 'EXPENSE', description: 'Management fee 9%', amount: 197.1, direction: 'DEBIT', date: ymd(addDays(m, 5)), category: 'PROPERTY_MANAGEMENT', propertyId: P.palmbay.id },
        ...(k === 1 ? [{ type: 'EXPENSE', description: 'Dishwasher repair', amount: 145, direction: 'DEBIT', date: ymd(addDays(m, 11)), category: 'REPAIRS_MAINTENANCE', propertyId: P.palmbay.id }] : []),
      ];
      const net = r2(lines.reduce((t, l) => t + (l.direction === 'CREDIT' ? l.amount : -l.amount), 0));
      const key = `${userId}/documents/sunrise-statement-${ym(m)}.pdf`;
      const written = await c.writePdf(key, `Sunrise Property Management — owner statement ${ym(m)}`, lines.map(l => [`${l.description}:`, `${l.direction === 'CREDIT' ? '' : '-'}${money(l.amount)}`] as [string, string]).concat([['', ''], ['Net to owner', money(net)]]));
      await db.reconciliationStatement.create({ data: { userId, profileId: profile.id, statementDate: addDays(addMonths(m, 1), 2), lineItems: lines as unknown as Prisma.InputJsonValue, netAmount: net, status: k === 2 ? 'APPLIED' : 'DRAFT', appliedAt: k === 2 ? addDays(addMonths(m, 1), 5) : null, documentS3Key: written, source: 'upload' } });
    }
    scn('manager-statement', 'A property manager’s statement mixes rent, fees and repairs',
      'Sunrise’s statements for Heron Cove: last month’s applied (its rent already on record is flagged, not doubled), this month’s waiting for review with a repair to record.',
      'Money → Income → Manager statements');
  }

  // ── 26. Cards: a login on the issuer's website, a card entered twice ────────────────────────────
  {
    const cards = await db.creditCard.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    const biz = cards[0];
    const pass = tryEncrypt('demo-password'), user = tryEncrypt('owner@example.com');
    if (biz && pass && user) await db.cardLogin.create({ data: { cardId: biz.id, userId, loginUrl: 'https://secure.chase.com', usernameEnc: user, passwordEnc: pass, status: 'done', lastRunAt: addDays(TODAY, -4), lastFetchedAt: addDays(TODAY, -4) } });
    const store = cards[1];
    if (store) { const s = await db.cardStatement.findFirst({ where: { cardId: store.id }, orderBy: { closingDate: 'desc' } }); if (s) await db.cardStatement.update({ where: { id: s.id }, data: { feesCharged: 40, pastDueAmount: 35 } }); }
    await db.creditCard.create({ data: { userId, name: 'Chase Business Cash', issuer: 'Chase', network: 'VISA', last4: '2210', isBusiness: true, status: 'ACTIVE', notes: 'Added again from a statement — the same card as Business Cash Visa' } });
    c.bump('creditCards');
    scn('cards', 'Card statements, card fees, and a card entered twice',
      'Business Cash Visa’s statements come from the issuer’s website (login saved, fetched after each closing date); the store card paid at the minimum shows interest and a late fee; the same Visa was added twice — Cards offers to merge.',
      'Personal → Credit cards');
  }

  // ── 27. A bill filed twice ──────────────────────────────────────────────────────────────────────
  {
    const wm = acct(P.seaview, 'Waste Management');
    const last = wm.statements[wm.statements.length - 1];
    if (last) { await db.statement.create({ data: { utilityAccountId: wm.id, statementDate: last.statementDate, dueDate: last.dueDate, amountDue: last.amountDue, balance: last.amountDue, sourceType: 'EMAIL', notes: 'The same bill from the email', rawDataJson: { source: 'email', demo: true } as Prisma.InputJsonValue } }); c.bump('statements'); }
    scn('duplicates', 'The same bill on file twice (the portal’s PDF and the email)',
      'Waste Management at Seaview has this month’s bill twice; Bills → Duplicates finds it.',
      `Bills → Duplicates; ${P.seaview.nickname} → Waste Management`);
  }

  // ── 28. Statements by month: a bill expected and not here ───────────────────────────────────────
  scn('fetch-month', 'Did every bill come in this month?',
    'Statements by month lists each account’s bill and how it came (portal, email, upload, saved page); IID at Sandpiper House is expected and not here yet, with when it is due and why; Fetch now / Fetch the missing.',
    'Settings → AI usage → Statements by month');

  // ── 29. The connector, property tax lookups ────────────────────────────────────────────────────
  {
    await db.connectorDevice.create({ data: { userId, name: "Alex's MacBook Air", tokenHash: `demo-${userId}-${Math.random().toString(36).slice(2)}`, lastSeenAt: addDays(TODAY, -2), agent: 'sollux-connector v3' } });
    const stamp = addDays(TODAY, -9).toISOString();
    await db.property.update({ where: { id: P.seaview.id }, data: { taxLookupJson: { status: 'done', at: stamp, years: 3, added: 1, costUsd: 0.38, note: 'Read 3 years from the county site in your Chrome' } as Prisma.InputJsonValue } });
    await db.property.update({ where: { id: P.brawley.id }, data: { taxLookupJson: { status: 'done', at: stamp, years: 3, defaults: 1, added: 0, costUsd: 0.44, note: 'Found the defaulted year and the amount to redeem' } as Prisma.InputJsonValue } });
    await db.property.update({ where: { id: P.palmbay.id }, data: { taxLookupJson: { status: 'failed', at: stamp, note: 'The county site turned Sollux’s browser away — it ran there because the connector was offline. Open the connector and Look up again.' } as Prisma.InputJsonValue } });
    await db.property.update({ where: { id: P.lot.id }, data: { apn: null, taxLookupJson: { status: 'choose', at: stamp, note: 'No parcel number on file: pick the parcel', candidates: [{ apn: '051-330-18-00', situsAddress: '0 OCOTILLO RD SEELEY', owner: 'DRIFTWOOD HOLDINGS LLC', note: 'Situs matches' }, { apn: '051-330-19-00', situsAddress: '0 OCOTILLO RD SEELEY', owner: 'SAMPLE FAMILY TRUST', note: 'Next parcel' }] } as Prisma.InputJsonValue } });
    // The connector was on, but its Chrome never answered: stopped before it began, nothing spent (it used to run in Sollux's browser).
    await db.property.update({ where: { id: P.storefront.id }, data: { taxLookupJson: { status: 'failed', at: stamp, costUsd: 0, note: 'Chrome on your computer did not answer (browserType.connectOverCDP: Timeout 30000ms exceeded.), so the lookup stopped before it began — nothing was spent. Look up again in a minute; if it keeps happening, quit the Sollux connector on your computer and start it again.' } as Prisma.InputJsonValue } });
    scn('tax-lookup', 'County tax sites block automated browsers',
      'The connector (your own Chrome) is offline since two days ago; Seaview’s lookup read three years, Mesquite Cottage’s found a defaulted year with the amount to redeem, Heron Cove’s failed with why, the storefront’s stopped before it began because Chrome on the computer did not answer (nothing spent — it no longer goes on in Sollux’s browser), and the lot has no parcel number — pick from the parcels found. (A lookup whose connection drops partway — a deploy — waits for the computer and carries on where it was; a duplex written "1200-1202 …" is searched at either number, and with no county point at the number the street’s nearest are offered to pick from, at no cost.)',
      'Taxes; Settings → AI usage → Connector');
  }

  // ── 29b. A connector that keeps being cut off ──────────────────────────────────────────────────
  // Each drop is kept with why and how long it lasted (services/connectorLog.ts); six cut after about
  // 40 seconds with no goodbye point to something closing the connection on a timer. Staged as of loading.
  {
    await db.connectorDevice.create({ data: { userId, name: 'Office iMac', tokenHash: `demo-${userId}-imac-${Math.random().toString(36).slice(2)}`, lastSeenAt: null, agent: 'macOS 15.2 · Chrome 131 · connector v4' } });
    const now = Date.now();
    const drops = [44, 37, 31, 22, 15, 6].map((min, i) => ({ at: new Date(now - min * 60_000).toISOString(), device: 'Office iMac', code: 1006, why: 'cut off with no goodbye', upForSec: [41, 39, 44, 40, 38, 42][i] }));
    const value = JSON.stringify(drops);
    await db.appSetting.upsert({ where: { key: `connector-log:${userId}` }, create: { key: `connector-log:${userId}`, value }, update: { value } });
    scn('connector-drops', 'A connector that keeps dropping',
      'The office iMac’s connection was cut six times in the last hour, each after about 40 seconds with no goodbye. Fetch from your computer says so and what it points to (something closing the connection on a timer: a VPN, a firewall, the network), and Why lists each drop. A fetch whose connection drops as it begins waits for the computer to reconnect instead of failing.',
      'Settings → AI usage → Fetch from your computer');
  }

  // ── 29c. To-dos for each property ───────────────────────────────────────────────────────────────
  // From emails (an inspection to schedule, a tenant's leak, an HOA violation to answer — one with no
  // property), one an email says is done that the records cannot confirm (waits for Yes / No), one of the
  // owner's whose check the records already meet (done by Sollux), one past its date that Sollux cannot
  // check (asked). The records' own to-dos (notices, tax installments, renewals, leases ending, repairs,
  // bills past due) are made when the list is opened.
  {
    const water = acct(P.seaview, 'City of Oceanside');
    const mail = (subject: string, from: string, daysAgo: number) => ({ sourceSubject: subject, sourceFrom: from, sourceAt: addDays(TODAY, -daysAgo) });
    await db.propertyTask.createMany({ data: [
      { userId, propertyId: P.seaview.id, source: 'EMAIL', sourceRef: 'email:demo-1:0', title: 'Schedule the backflow device test with the water department', detail: 'The annual backflow test is due; the city asks for the tester’s report by the date given.',
        category: 'PAPERWORK', priority: 'NORMAL', dueDate: addDays(TODAY, 18), utilityAccountId: water.id, ...mail('Annual backflow test required', 'Water Department <water@sampletown.example>', 3) },
      { userId, propertyId: P.storefront.id, source: 'EMAIL', sourceRef: 'email:demo-2:0', title: 'Get a plumber to the café for the leak under the sink', detail: 'The tenant writes that water is pooling under the prep sink and asks for someone this week.',
        category: 'REPAIR', priority: 'HIGH', dueDate: addDays(TODAY, 2), ...mail('Leak under the sink', 'Corner Café <owner@corner-cafe.example>', 1) },
      { userId, propertyId: null, source: 'EMAIL', sourceRef: 'email:demo-3:0', title: 'Send the signed W-9 to the property manager', detail: 'The manager needs a signed W-9 before year-end statements.',
        category: 'PAPERWORK', priority: 'LOW', dueDate: addDays(TODAY, 25), ...mail('W-9 needed for your 1099', 'Harbor Property Management <office@harborpm.example>', 6) },
      // An email says it is done; Sollux cannot see it in its records, so the owner says.
      { userId, propertyId: P.palmbay.id, source: 'EMAIL', sourceRef: 'email:demo-4:0', title: 'Answer the HOA about the trash bins left out', category: 'LEGAL', priority: 'NORMAL', dueDate: addDays(TODAY, 5),
        status: 'REVIEW', reviewReason: 'An email says it is done — is it?', reviewEvidence: 'The HOA writes "Thank you, the violation is closed" (email from Heron Cove HOA)', reviewAt: addDays(TODAY, -1),
        ...mail('Courtesy notice: trash containers', 'Heron Cove HOA <board@heroncove.example>', 9) },
      // The owner's own, past its date, which Sollux cannot check.
      { userId, propertyId: P.brawley.id, source: 'OWNER', title: 'Call the county about the weed abatement notice', category: 'LEGAL', priority: 'NORMAL', dueDate: addDays(TODAY, -4),
        status: 'REVIEW', reviewReason: 'Its date has passed and Sollux has nothing in its records that shows it — is it done?', reviewEvidence: 'due date passed', reviewAt: addDays(TODAY, -1) },
    ] });
    // The owner's own with a check the records already meet: water's last payment closed it.
    await db.propertyTask.create({ data: {
      userId, propertyId: P.seaview.id, source: 'OWNER', title: 'Pay the City of Oceanside water bill', category: 'BILL', priority: 'NORMAL', utilityAccountId: water.id,
      checkJson: { kind: 'account_paid', utilityAccountId: water.id, since: ymd(addDays(TODAY, -120)) }, status: 'DONE', doneBy: 'SOLLUX', doneAt: addDays(TODAY, -2), doneNote: 'A payment was logged',
    } });
    scn('todos', 'A to-do list for each property',
      'Home → To do lists every property’s to-dos; each property’s page has a To do tab and an account’s page its own. Read from emails (a backflow test to schedule, a tenant’s leak, a W-9 with no property), made from Sollux’s records (notices, tax installments, renewals, leases ending, repairs, bills past due), and added by you. Sollux closes the ones its records show done (the water bill) and asks about the ones it cannot confirm: the HOA’s email says the violation is closed, and a call to the county is past its date — Yes, it’s done / No, still to do.',
      'Home → To do; a property → To do; Overview');
    // A payment checks its to-do off as it is logged: it waited for the list's next check, up to ten minutes.
    scn('todo-payment', 'A payment logged checks its to-do off',
      'Coastal Hauling at Mesquite Cottage has $105.25 past due and a to-do to pay it. Log a payment of $105.25 and the to-do leaves the list with what settled it ("Checked off …"). Log part of it and the to-do says what is left; delete the payment and it opens again.',
      'Bills → Coastal Hauling (Mesquite Cottage) → Log payment; To do for this account');
  }

  // ── 29d. Finding the provider as you type ───────────────────────────────────────────────────────
  // The add-account form had a dozen preset tiles and an "Other" box: a company not among them was typed
  // blind, in the wrong category as often as not. Provider suggests as it is typed, like the address field.
  scn('provider-search', 'Finding a provider as you type',
    'Add an account: Provider suggests companies as you type — your own (Coastal Hauling), the companies Sollux knows with this property’s state first ("edis" → Southern California Edison), the county’s tax collector ("tax" → Imperial County Treasurer-Tax Collector) and organizations near the property from the map — and picking one sets its category. A name not listed is kept as typed. The property picker scrolls and searches.',
    'Bills → + Add account → a property → Provider');

  // ── 29e. Lost track of the cash for a while: start fresh ───────────────────────────────────────
  // A wallet's start date used to apply to rent alone: withdrawals, deposits and spending before it
  // still counted, so starting fresh from the 1st kept the muddled weeks in the balance.
  {
    const cash = await db.wallet.findFirst({ where: { userId, kind: 'CASH' } });
    if (cash) {
      await db.wallet.update({ where: { id: cash.id }, data: { startedAt: addMonths(firstOf(TODAY), -1), openingBalance: 420 } });
      scn('wallet-fresh-start', 'Lost track of the cash for a while: start fresh',
        'Cash counts from the first of last month with the $420.00 counted that day; the months before stay listed under it as history, out of the balance. Running, By month and By year show each period begun with what the one before ended on. Start fresh from a date… takes what you had that day, or what you have now and works back from what is recorded since.',
        'Money → Income → Cash, checks & apps → Cash');
    }
  }

  // ── 29f. Several loans paid together ───────────────────────────────────────────────────────────
  scn('loan-selection', 'Paying several loans at once',
    'Tick loans on Payments by month and Review and pay: what they add up to this month, their balance and interest rate weighted by it, this month\'s interest and principal, what is late and the late fees at stake, which mature within a year; where to pay each from by the bank balances — each from one account, cash and checks on hand deposited first where one comes up short, a transfer for the rest, any account picked by hand followed — and Log them as paid together (pending on each account until the bank shows it; one already logged is skipped and named). Copy the list to work through.',
    'Money → Finances → Loans → Payments by month → tick loans → Review and pay…');
  scn('bills-pick', 'Picking bills to pay together',
    'On the Bills sheet, Pick bills to pay… and tap the bills and loan months to pay (All overdue, Everything due by a date, All open on screen): Review and pay shows what they add up to — overdue, due within the week, not due yet, on autopay, by kind and by property — and where to pay each from by the bank balances: each account\'s bills (and each loan\'s months) one payment from one account, autopay kept on its own account, cash and checks deposited first where one comes up short. Log them paid together: one payment an account, split over its bills, pending on the account until the bank shows it; one already logged is skipped and named. Untick Mortgages to leave the mortgages and property loans off the sheet, its totals and the pick.',
    'Bills & accounts → Bills → By month → Pick bills to pay… → Review and pay…');
  // ── 29f-2. A payment the provider put on the wrong charge ─────────────────────────────────────────
  // The owner paid the older bill to the cent; the provider put the money on the newer one, so the older one read as
  // two months unpaid and a fee followed. The new bill's aging table gives it away as it is filed: an alert, a to-do
  // with the words to send, and Check against the account activity… on the account to see it charge by charge.
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.orchard.id, providerName: 'Valley Springs Water', providerSlug: 'gmail-fallback', category: 'WATER', accountNumber: '123456-654321', billingCadence: 'MONTHLY' } });
    c.bump('utilityAccounts');
    const at = (n: number) => addDays(TODAY, -n);
    const bill = async (n: number, amountDue: number, pastDueCarried: number, extra: object = {}) => {
      c.bump('statements');
      return db.statement.create({ data: { utilityAccountId: a.id, statementDate: at(n), dueDate: at(n - 20), amountDue, pastDueCarried, sourceType: 'MANUAL', rawDataJson: { demo: true }, ...extra } });
    };
    const s1 = await bill(92, 210, 0);
    await bill(62, 245.10, 0);
    await bill(32, 300, 245.10);
    await db.payment.create({ data: { utilityAccountId: a.id, statementId: s1.id, amount: 210, paymentDate: at(85), paymentMethod: 'CARD', status: 'PAID', confirmationNumber: '400000000010', bankAccountId: B.operating.id } });
    await db.payment.create({ data: { utilityAccountId: a.id, amount: 245.10, paymentDate: at(16), paymentMethod: 'CARD', status: 'PAID', confirmationNumber: '400000000011', bankAccountId: B.operating.id, notes: 'For the older bill' } });
    c.bump('payments', 2);
    const newest = await bill(2, 325, 300, { penaltiesFees: 25, agingBuckets: { current: 325, days30: 54.90, days60: 245.10, days90plus: 0 } });
    await checkBillCredited(newest.id).catch(() => []);
    scn('payment-wrong-charge', 'A payment the provider put on the wrong charge',
      'The owner paid the older bill to the cent (with its confirmation); the provider put it on the newer bill, so the older one read as two months unpaid and an "Additional Service Charge" followed. Filing the next bill, Sollux saw its aging table still count the paid month as two months old: an alert, and a to-do on the account with the message to send them (the payment, its confirmation, the charge it was for, and the fee to take off). On the account, More… → Check against the provider\'s account activity… reads their Account Activity page (a screenshot, PDF or pasted text) and shows it charge by charge — a payment on the wrong charge, one not credited, payments either side lacks, and what each says is open. A portal fetch that passes an activity page is checked the same way.',
      `${P.orchard.nickname} → Valley Springs Water; Home → To do; Insights`);
  }
  // ── 29f-3. A payment arrangement the provider cancelled without saying so ──────────────────────────
  // The installment on one bill was missed, and a disconnection notice followed: Sollux asks on the account whether
  // the arrangement was cancelled (It was cancelled / It's still on), with an alert and a to-do; marked cancelled,
  // what it deferred is past due again and Owed now asks for all of it.
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.orchard.id, providerName: 'Harbor Light & Power', providerSlug: 'gmail-fallback', category: 'ELECTRIC', accountNumber: '123456-654321', billingCadence: 'MONTHLY' } });
    c.bump('utilityAccounts');
    const at = (n: number) => addDays(TODAY, -n);
    const bill = async (n: number, amountDue: number, pastDueCarried: number, paymentPlanAmount: number | null) => {
      c.bump('statements');
      return db.statement.create({ data: { utilityAccountId: a.id, statementDate: at(n), dueDate: at(n - 19), amountDue, pastDueCarried, paymentPlanAmount, sourceType: 'MANUAL', rawDataJson: { demo: true } } });
    };
    await bill(102, 188.4, 640, null);
    await db.paymentPlan.create({ data: { utilityAccountId: a.id, totalAmount: 600, remainingBalance: 450, monthlyAmount: 150, startDate: at(95), description: 'Past-due balance in four installments on the bills', status: 'ACTIVE' } });
    const b1 = await bill(72, 201.15, 40, 150);
    await bill(42, 176.9, 0, 150);
    await db.payment.create({ data: { utilityAccountId: a.id, statementId: b1.id, amount: 201.15, paymentDate: at(56), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id } });
    c.bump('payments');
    await bill(12, 163.3, 326.9, 150);
    await db.serviceNotice.create({ data: { userId, utilityAccountId: a.id, kind: 'DISCONNECTION', provider: 'Harbor Light & Power', noticeDate: at(8), cutoffDate: addDays(TODAY, 6), amountDemanded: 776.9, summary: 'Past due balance of $776.90 must be paid to avoid disconnection.', status: 'OPEN' } });
    await import('../services/planCheck').then(m => m.settlePlanCheck(a.id)).catch(() => null);
    scn('plan-cancelled-check', 'A payment arrangement the provider may have cancelled',
      'An installment on one bill was missed and a disconnection notice came after it. The account\'s balance asks whether the provider cancelled the arrangement, with what showed it (It was cancelled / It\'s still on), and there is an alert and a to-do. Marked cancelled — or on its own when a notice says so — the balance reads "Payment arrangement cancelled by … — the $450.00 it deferred is past due again", Owed now and the pay planner ask for all of it, the shut-off notice is no longer read as answered by the plan, and Reinstated? puts it back. The SDG&E Apartments account at the storefront shows one already cancelled.',
      `${P.orchard.nickname} → Harbor Light & Power; Home → To do`);
  }
  // A second shut-off letter on one account: it replaces the first, whose date has passed.
  {
    const water = await db.serviceNotice.findFirst({ where: { userId, status: 'OPEN', kind: 'DISCONNECTION', provider: 'City of Imperial', utilityAccountId: { not: null } } });
    if (water) {
      await db.serviceNotice.create({ data: { userId, utilityAccountId: water.utilityAccountId, kind: 'DISCONNECTION', provider: water.provider, accountLast4: water.accountLast4, noticeDate: addDays(water.noticeDate, -16), cutoffDate: addDays(TODAY, -4), amountDemanded: water.amountDemanded, summary: 'First notice: past due, service may be shut off.', status: 'OPEN', source: 'email' } });
      await import('../services/noticeTracker').then(m => m.retireReplaced(userId));
      c.bump('serviceNotices');
      scn('notice-replaced', 'Two shut-off notices for one account',
        'The City of Imperial sent a first notice, whose date passed four days ago, and then a second with a later date. Only the second is listed as urgent: the first closed itself (“Replaced by the newer notice of …”), with its alert and its to-do. A past-due reminder never replaces a shut-off notice, and another account of the same company keeps its own.',
        'Home → Overview, the urgent notices');
    }
  }
  // ── 29f-4. Credits a hauler promised: one on the bill since, one waiting for the next ────────────────
  // The owner called about a contamination charge and an overage charge: both were waived, to show on later bills.
  // The first is on the bill filed since (an "Account adjustment" line); the second is still waiting, so it is left
  // out of Owed now, and the account's to-do follows it until the bill around its day is filed.
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.orchard.id, providerName: 'Ridgeline Disposal', providerSlug: 'gmail-fallback', category: 'TRASH', accountNumber: '765-432-1', billingCadence: 'MONTHLY' } });
    c.bump('utilityAccounts');
    const at = (n: number) => addDays(TODAY, -n);
    const bill = async (n: number, amountDue: number, pastDueCarried: number, chargeBreakdown: Record<string, number>) => {
      c.bump('statements');
      return db.statement.create({ data: { utilityAccountId: a.id, statementDate: at(n), dueDate: at(n - 20), amountDue, pastDueCarried, sourceType: 'MANUAL', rawDataJson: { demo: true, chargeBreakdown } } });
    };
    await bill(64, 196.4, 0, { 'Trash service': 98.5, 'Contamination charge': 60, 'Overage charge': 37.9 });
    await db.payment.create({ data: { utilityAccountId: a.id, amount: 98.5, paymentDate: at(50), paymentMethod: 'CARD', status: 'PAID', bankAccountId: B.operating.id, notes: 'The service only — the extra charges disputed' } });
    c.bump('payments');
    const { addCredit } = await import('../services/promisedCredits');
    await addCredit(userId, a.id, { amount: 60, reason: 'Contamination charge', promisedOn: at(45), expectedBy: at(36), reference: 'Ticket 20260001' });
    await bill(34, 38.5, 97.9, { 'Trash service': 98.5, 'Account adjustment': -60 });
    await import('../services/promisedCredits').then(m => m.checkPromisedCredits(a.id));
    await addCredit(userId, a.id, { amount: 37.9, reason: 'Overage charge', promisedOn: at(10), expectedBy: addDays(TODAY, 20), reference: 'Ticket 20260002' });
    scn('promised-credit', 'Charges a provider agreed to waive, checked on the next bill',
      'The owner called the hauler about a contamination charge and an overage charge; both were waived, to show on later bills. Logged on the account as credits promised (More… → Credit promised…: the amount, what was waived, the day it was agreed, a ticket number, the bill it should be on), each comes off Owed now and what to pay while it waits, and a to-do follows it. When the bill it should be on is filed, Sollux reads it: the contamination credit was on the bill since ("Account adjustment" −$60.00), so it is marked as credited and its to-do closed; had it not been, there would be an alert and a to-do with the words to send them. The overage credit is still waiting for next month\'s bill.',
      `${P.orchard.nickname} → Ridgeline Disposal (Credits promised, under the balance)`);
  }
  scn('back-rent-in-all', 'Back rent from what the tenant owes in all today',
    'Set back rent… takes the figure an owner keeps — what is owed right now, this month included — and counts this month\'s rent still owed on its own, so back rent is the rest and the rent row adds up to that figure. From a notice or an older figure, its date follows the month it covers (a balance kept at the end of June is dated July 1, so the payments since come off); dated months later, the dialog says the payments in between are taken as already in it and offers the right date.',
    'Rent & tenants → a late tenant\'s ▾ → Set back rent…');
  scn('pnl-coverage', 'Property tax and insurance by the months each covers',
    'On the billed basis a calendar year\'s P&L counts half of the tax year that ended in June and half of the one that began in July (July to June in California), and each policy\'s premium by the day of its term — a premium financed through a premium finance agreement from the agreement, its finance charge a kind of charge of its own. Months no tax year or policy on file covers are estimated from the nearest one and named above the statement, with what to do: look the year up or add its bill, add the earlier policy or upload its declarations page, enter a figure, use the estimate, or leave the months out. Records puts the bills back by the month billed.',
    `${P.orchard.nickname} → Money → Finances → P&L → Billed basis, this year (the policies began in June and July: January to June is estimated)`);
  scn('loan-selection-money', 'Every account and the cash, to allocate by',
    'Review and pay lists every checking and savings account (balance, pending out, what it can spend, what these payments take, what is left) and the cash and app balances; Pay from shows each account\'s spendable amount and offers Cash and the apps for a lender paid that way — a payment from Cash comes out of the Cash wallet when logged, and the plan does not also deposit that cash. An account already below zero from pending items, with nothing planned from it, is not told to take a deposit.',
    'Money → Finances → Loans → Payments by month → tick loans → Review and pay… → Your money');
  // ── 29g. A tenant's rent ledger, and what happened, in order ───────────────────────────────────
  // A tenant asking for their history used to get a spreadsheet kept by hand: date, what happened, amount, running
  // total. Unit C (behind, a 3-day notice served) has its ledger built from the records, and the calls, texts and a
  // neighbor's complaint logged on its timeline beside the payments, notices and repairs on record.
  {
    const unitC = leaseAt(P.seaview, 'C');
    const who = unitC.tenants[0]!.fullName.split(' ')[0];
    const at = (days: number, h?: number, m = 0) => {
      const d = addDays(TODAY, days);
      return h == null ? { occurredAt: d, hasTime: false } : { occurredAt: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h + 8, m)), hasTime: true };
    };
    const base = { userId, propertyId: P.seaview.id, leaseId: unitC.id, tenantId: unitC.tenants[0]!.id };
    await db.timelineEntry.createMany({ data: [
      { ...base, ...at(-38, 18, 40), kind: 'CALL', who: 'TENANT', title: `${who} called — hours cut at work, asked for more time`, detail: 'Said they could pay half now and the rest with the next two paychecks. Told them the 3-day notice would go out if nothing came by the 5th.' },
      { ...base, ...at(-33), kind: 'AGREEMENT', who: 'OWNER', title: 'Agreed: $1,350 now, the rest in two payments by the 20th', detail: 'Confirmed by text the same day.' },
      { ...base, ...at(-21, 9, 15), kind: 'TEXT', who: 'TENANT', title: `${who} texted that the second payment will be late`, detail: '“Can’t do the 20th, I’ll send it Friday for sure.”' },
      { ...base, ...at(-12, 22, 5), kind: 'COMPLAINT', who: 'NEIGHBOR', whoName: 'Unit D', title: 'Noise complaint from unit D — music after 10 pm', detail: 'Third time this month. Reminded the tenant of the quiet hours in the lease.' },
      { ...base, ...at(-4), kind: 'PAYMENT', who: 'TENANT', title: 'Said the rest is coming from a rental assistance program', detail: 'Application number to follow. Asked them to forward the approval email.' },
      { userId, propertyId: P.seaview.id, ...at(-9), kind: 'VISIT', who: 'OWNER', title: 'Walked the property — gate latch broken, replaced it', detail: null },
    ] });
    c.bump('timelineEntries', 6);
    scn('rent-ledger', 'A tenant’s rent ledger, to print or send',
      'Each lease has a rent ledger: the balance forward where the records begin, then every month’s rent on its due day, late fees, payments (how, from whom, which month or back rent), credits and fixes by hand, with the balance after each — the same figure as the payment history’s past due after and today’s back rent — and the 3-day notice, pending payments and deposits listed for the record. Pick the dates (since the records begin, this year, the last 12 months, since move-in, or your own), and download it as a PDF (to print or hand to the tenant) or a CSV.',
      'Rent & tenants → unit C’s row → Ledger; a tenant’s page → Rent ledger');
    scn('timeline', 'What happened, in order',
      'Rent & tenants → Timeline (and each property’s Timeline tab): what you logged — unit C’s call asking for more time, the agreement, the text that the payment will be late, unit D’s noise complaint, the walk of the property — beside the payments, late fees, the 3-day notice, repairs and what was written on them, legal steps and the lease on record. Filter by Notes, Payments, Repairs, Notices, Legal or Lease, by words and by dates; + Log what happened (when, the tenant or just the property, the kind, who, what was said, photos or screenshots); print it or download it as a PDF or CSV.',
      'Rent & tenants → Timeline; Seaview → Timeline; unit C’s row → Timeline');
  }

  scn('back-rent-why', 'Paid, but the back rent did not go away',
    'A tenant with back rent: the rent row reads "paid · back rent owed" once the month is paid, and the payment history says which months the back rent is for and why each is short — nothing logged for it, part of it, or its payment put toward back rent instead — with Log it for <month> (paid and not logged) and Set back rent… (not owed). Log payment says the same and where this payment goes.',
    'Rent & tenants → a tenant with back rent → open the row');

  // ── 30. Loans: a variable rate, parts, an extension ─────────────────────────────────────────────
  {
    for (const [at, rate] of [[D(y - 2, 0, 1), 8.5], [D(y - 1, 8, 19), 8.0], [D(y - 1, 10, 8), 7.75], [D(y - 1, 11, 19), 7.5], [D(y, 8, 18), 7.25]] as const) await db.indexRate.create({ data: { userId, indexName: 'PRIME', rate, effectiveDate: at } });
    const comm = loanOf('Pacific Crest Bank');
    await db.loanComponent.createMany({ data: [{ loanId: comm.id, label: 'Term loan', loanKind: 'TERM', originalAmount: 650_000, interestRate: 6.25, sortOrder: 1 }, { loanId: comm.id, label: 'Tenant improvement draw', loanKind: 'LINE', originalAmount: 78_000, interestRate: 7.1, sortOrder: 2 }] });
    const note = loanOf('Seller note — H. Abernathy');
    await db.loanExtension.create({ data: { loanId: note.id, months: 12, newMaturityDate: D(2028, 3, 1), previousMaturityDate: D(2027, 3, 1), notes: 'Balloon pushed back a year in exchange for a $5,000 principal payment' } });
    scn('loans', 'Loans that aren’t one fixed payment',
      'The HELOC floats on prime (rate history kept), the storefront loan has two parts, the seller note’s balloon was extended a year, one Heron Cove payment came back (NSF) and was sent again.',
      'Money → Loans');
  }

  // ── 31. A message ready to send; Check against PDFs findings ───────────────────────────────────
  {
    const cTen = leaseAt(P.seaview, 'C');
    await db.messageDraft.create({ data: { userId, leaseId: cTen.id, kind: 'RENT_REMINDER', toName: cTen.tenants[0]!.fullName, toEmail: `${cTen.tenants[0]!.fullName.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`, subject: 'Rent past due — Seaview unit C', body: 'Hi — rent for this month is past due and the balance from earlier months is still open. Please call me to set a date.', amountDue: 2_700, dedupeKey: `demo:${userId}:rent-reminder` } });
    const oce = acct(P.seaview, 'City of Oceanside');
    const s1 = oce.statements[oce.statements.length - 1]!;
    const finding = (field: string, stored: number | string | null, read: number | string | null, s: { id: string; statementDate: Date }, fixable = true) => ({ accountId: oce.id, propertyId: P.seaview.id, provider: 'City of Oceanside', property: P.seaview.nickname, last4: null, statementId: s.id, statementDate: ymd(s.statementDate), field, stored, read, ownerEdited: false, fixable });
    const run = { startedAt: addDays(TODAY, -3).toISOString(), finishedAt: addDays(TODAY, -3).toISOString(), accounts: 31, total: 93, checked: 93, failed: 1, perAccount: 3, fixed: [] as string[],
      findings: [finding('charge', s1.amountDue, r2(s1.amountDue + 12.4), s1), finding('dueDate', ymd(s1.dueDate), ymd(addDays(s1.dueDate, 2)), s1)] };
    await db.appSetting.upsert({ where: { key: `statement-audit:${userId}` }, create: { key: `statement-audit:${userId}`, value: JSON.stringify(run) }, update: { value: JSON.stringify(run) } });
    scn('audit', 'Stored figures that drifted from what the PDF says',
      'Check against PDFs found the newest City of Oceanside bill’s charge $12.40 short and its due date two days early — Fix re-reads that one bill.',
      'Bills → Check against PDFs…');
  }

  // ── 32. A shut-off notice resolved; the rest already in the portfolio ──────────────────────────
  await db.serviceNotice.create({ data: { userId, utilityAccountId: acct(P.storefront, 'Waste Management').id, kind: 'FINAL_NOTICE', provider: 'Waste Management', noticeDate: addDays(TODAY, -95), amountDemanded: 211.75, summary: 'Final notice before service suspension.', status: 'RESOLVED', resolvedAt: addDays(TODAY, -90), resolvedReason: 'Paid', source: 'email' } });
  scn('rent-due-tiers', 'Not due yet, due, late, back rent',
    'Each tenant’s month reads by the lease’s due day and grace days: not due before the due day (“due Dec 15”), due through the grace days (“due · late after Dec 6”), late after them, and back rent only once the month has ended. Seaview C is behind: open its name for the payment history, where Past due after shows what was owed right after each payment.',
    'Tenants & rent → Rent → Seaview C');
  // ── A transfer logged twice before #400 (the bank's pending and posted copies); a part month the month after move-in ──
  {
    const front = leaseAt(P.orchard, 'Front');
    const oct = front.payments.find(p => ym(p.periodDate) === '2026-10');
    if (oct) {
      const notes = `Matched from ZELLE transaction: "ZELLE FROM ${front.tenants[0]!.fullName.toUpperCase()}"`;
      const createdAt = new Date(oct.paidDate.getTime() + 3_600_000);
      await db.rentPayment.update({ where: { id: oct.id }, data: { method: 'ZELLE', bankAccountId: B.operating.id, notes, createdAt } });
      await db.rentPayment.create({ data: { leaseId: front.id, periodDate: oct.periodDate, amount: oct.amount, paidDate: oct.paidDate, method: 'ZELLE', status: 'RECEIVED', bankAccountId: B.operating.id, notes, createdAt: new Date(createdAt.getTime() + 60_000) } });
      scn('logged-twice', 'One transfer logged twice',
        'Quail Run Duplex + ADU, Front: October’s rent shows twice, the same day, amount and account, both matched from the bank: before Oct 31, 2026 the bank’s pending and posted copies of one transfer were both logged. The second is tagged “logged twice?”; deleting it moves the past due from that payment on (here October stays paid by the first, so nothing is owed). Click a Past due after figure to set it by hand: that payment and the ones after follow it, the ones before stay, and “set by hand · undo” takes it back.',
        'Tenants & rent → Rent → Quail Run Duplex + ADU, Front → its payment history');
    }
    // A new tenant's move-in transfer, short of rent and deposit together: split as the owner says.
    const adu = leaseAt(P.orchard, 'ADU');
    await db.leaseDeposit.deleteMany({ where: { leaseId: adu.id } });
    await db.incomingTransaction.create({ data: {
      userId, bankAccountId: B.operating.id, plaidTransactionId: `demo-${userId}-split-1`, amount: 2_500, date: addDays(TODAY, -1),
      name: `ZELLE FROM ${adu.tenants[0]!.fullName.toUpperCase()}`, memo: 'move in', source: 'email', channel: 'ZELLE', status: 'SUGGESTED', matchedLeaseId: adu.id,
    } });
    // A tenant's transfer $50 over the rent: what the extra is for.
    const seaA = leaseAt(P.seaview, 'A');
    await db.incomingTransaction.create({ data: {
      userId, bankAccountId: B.operating.id, plaidTransactionId: `demo-${userId}-extra-1`, amount: 2_775, date: addDays(TODAY, -1),
      name: `ZELLE FROM ${seaA.tenants[0]!.fullName.toUpperCase()}`, memo: 'rent + pet', source: 'email', channel: 'ZELLE', status: 'SUGGESTED', matchedLeaseId: seaA.id,
    } });
    scn('payment-extra', 'Rent with something extra: what the extra is for',
      'Seaview A sent $50 over the rent (“rent + pet”). On Incoming payments, and on Log payment when the amount is over what the month owes, Sollux asks what the extra is for: next month’s rent, back rent, utilities, the late fee, or something else — a pet fee, parking, damage, cleaning, keys, an application fee, a returned-payment fee, or Other with what it was for. Something else is charged to the month at what was paid and paid, so it is income and back rent stays as it was.',
      'Money → Income → Incoming payments; Log payment');
    scn('payment-split', 'One payment split across rent, deposit, utilities and a late fee',
      'The Quail Run ADU’s new tenant sent $2,500 toward a $1,895 rent and a $1,895 deposit. On Incoming payments it waits as Split, filled in from what is owed — the rent first, the rest on the deposit — and each part can be typed (all of it to the deposit, say); it saves when the parts add up. Log payment has the same Split for rent with utilities or the late fee; a late fee paid where none was charged is charged at what was paid. Undo takes every part back.',
      'Money → Income → Incoming payments; Log payment → Split');
    scn('part-month-next', 'The part month charged the month after move-in',
      'Palo Verde Triplex, Unit 2 moved in May 12 and paid May in full; June was the part month ($860), then the full rent. Part month… on its payment history (or the lease form) says which month was prorated and by how much; a month already in back rent is worked out again.',
      'Tenants & rent → Rent → Palo Verde Triplex, Unit 2 → Part month…');
  }
  scn('rent-by-due-date', 'Rent collected, split by due date',
    'Seaview D and the Palm Bay house pay on the 15th, the rest on the 1st. Early in the month Rent collected reads low against the whole month, so beside it is the share of what is due so far, and the Overview’s rent card lists each due date — what is in of the rent already due, and what was paid early of the rent due later.',
    'Overview → Rent (and the phone’s Rent collected)');
  // Two sets of who signs and who is paid: the owner's, and a manager's for the Imperial house.
  await db.payablePreset.createMany({ data: [
    { userId, label: 'Alex, Harbor View', signer: 'Alex Morgan', name: 'Alex Morgan', phone: '(555) 010-2200', address: '400 Harbor View Dr, Oceanside, CA 92054', email: 'rent@example.com', hours: 'Monday through Friday from 9:00 AM - 5:00 PM', propertyIds: [P.seaview.id] },
    { userId, label: 'Desert office', signer: 'Dana Whitfield', name: 'Morgan Desert Rentals LLC', phone: '(555) 010-4410', address: '75 Palm Plaza, Suite 2, El Centro, CA 92243', email: '', hours: 'Monday through Saturday from 10:00 AM - 4:00 PM', propertyIds: [P.imperial.id] },
  ] });
  scn('notice-presets', 'Presets for who signs a notice and who the rent is paid to',
    'On a new 3-day notice, Alex, Harbor View and Desert office each fill in who signs, who the rent is payable to, the phone, the Zelle email, the address and the hours with one tap. Change a field and it can be saved onto that preset or as a new one; rename or delete the one in use. A property’s next notice starts with the one its last notice used (Seaview: Alex; the Imperial house: the Desert office). Print on a saved notice opens the print window.',
    'Tenants & rent → 3-day notices → + New notice');
  scn('three-day-notice', 'A 3-day notice in the owner’s own form',
    'Seaview C’s notice from last month as the PDF and the Word file in the owner’s form — Times New Roman, the form’s margins, one line per month owed on its due day — and + New notice (or 3-day notice… on a late tenant’s rent row) fills one in from the lease with a live preview of the PDF.',
    'Tenants & rent → 3-day notices');
  scn('eviction', 'An eviction followed step by step',
    'Seaview C did not cure the 3-day notice: the eviction is a case on Legal with each step on its date — the notice served, the unlawful detainer filed (court and case number), the summons served, the answer filed, the trial set 12 days out — with the next step marked, its costs (filing fee, process server, attorney) and papers kept by step. The rent row carries an Eviction badge; Eviction… opens the steps, Done… records one, and saving the lockout marks the tenant evicted and ends the lease (Clear puts it back); Ended another way… for paid and stayed, moved out, settled or dismissed. A case entered on Legal reads into the same steps by its events.',
    'Tenants & rent → Rent → Seaview C → Eviction…; the tenant’s page (Eviction); the property’s Legal tab; Timeline');
  // ── A refinance: a loan on two properties paid off from a new loan under a lender on file ──────
  {
    const ymd = (d: Date) => d.toISOString().slice(0, 10);
    const lastMonth = new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() - 1, 4, 12));
    const old = await db.loan.create({ data: {
      userId, propertyId: P.brawley.id, lender: 'Desert Bridge Lending', loanType: 'HARD_MONEY', originalAmount: 180_000, currentBalance: 180_000,
      interestRate: 11.5, paymentType: 'INTEREST_ONLY', monthlyPayment: 1_725, dueDay: 1, gracePeriodDays: 10, originationDate: D(y - 2, 10, 1),
      maturityDate: D(y + 1, 10, 1), paymentMethods: ['ONLINE'], collateral: { create: [{ propertyId: P.lot.id }] },
    } });
    // Paid every month until the refinance; the payoff settled the month it closed in.
    const payoffMonth = new Date(Date.UTC(lastMonth.getUTCFullYear(), lastMonth.getUTCMonth(), 1));
    for (let m = new Date(Date.UTC(y - 2, 10, 1, 12)); m < payoffMonth; m = new Date(Date.UTC(m.getUTCFullYear(), m.getUTCMonth() + 1, 1, 12))) {
      await db.loanPayment.create({ data: { loanId: old.id, date: m, periodDate: m, amount: 1_725, interest: 1_725, principal: 0, method: 'ONLINE' } });
    }
    const crest = loanOf('Pacific Crest Bank');
    const { createRefinance } = await import('../services/refinance');
    const r = await createRefinance(userId, {
      date: ymd(lastMonth), amount: 200_000,
      payoffs: [{ loanId: old.id, amount: 180_000 }],
      newLoan: { mode: 'create', lenderFrom: crest.id, lender: 'Pacific Crest Bank (88 Mesquite Ln)', loanType: 'HARD_MONEY', interestRate: 9.5, paymentType: 'INTEREST_ONLY', monthlyPayment: 1_583.33, dueDay: 1, gracePeriodDays: 10, maturityDate: ymd(new Date(Date.UTC(lastMonth.getUTCFullYear() + 2, lastMonth.getUTCMonth(), 4))) },
      keep: [P.brawley.id], escrow: 'drop',
      uses: [
        { kind: 'PROPERTY_TAX', amount: 1_480, propertyId: P.brawley.id, label: 'Delinquent installment paid at closing' },
        { kind: 'CLOSING_COSTS', amount: 4_900, label: 'Two points and the lender’s fees' },
        { kind: 'HELD_BY_LENDER', amount: 3_200, label: 'Two months’ interest reserve' },
        { kind: 'CASH_OUT', amount: 10_420, bankAccountId: B.operating.id, inAccount: true },
      ],
      notes: 'Closed through a title company (made-up).',
    });
    // The new loan's first payment, this month.
    await db.loanPayment.create({ data: { loanId: r.newLoanId, date: new Date(Date.UTC(y, TODAY.getUTCMonth(), 1, 12)), periodDate: new Date(Date.UTC(y, TODAY.getUTCMonth(), 1, 12)), amount: 1_583.33, method: 'ONLINE' } });
    c.bump('loans', 2);
    scn('refinance', 'A loan on two properties refinanced',
      'Desert Bridge Lending’s $180,000 loan was secured by Mesquite Cottage and the Ocotillo Lot. A $200,000 loan from Pacific Crest Bank — a lender already on file, so the new loan is paid the way their other loan is — paid it off: $1,480 of property tax at closing, $4,900 of closing costs (an expense), $3,200 held back as an interest reserve, the rest kept as cash. The old loan reads Refinanced (paid off on the closing day, kept as history, Paid off in the tracker that month); the new loan is secured by Mesquite Cottage alone and the lot is released, free and clear. Refinance… on any loan records one; Secured by adds or releases a property; Undo takes a refinance back.',
      'Money → Finances → Loans → Desert Bridge Lending and Pacific Crest Bank (88 Mesquite Ln); Payments by month');
  }

  // ── One charge worded a different way on each bill: a hauler's containers, a city's water and sewer ───────
  {
    const rep = acct(P.orchard, 'Republic Services');
    const WASTE = ['1 Fl Waste Container 3 Yd, 1 Lift Per Week Pickup Service 06/01-06/30', 'Fl Waste Container Pickup Service', 'Waste Container 3 Yd Pickup Service 12/01-12/31', 'Waste Container 3 Cu Yd, 1 Lift Per Week'];
    const RECYCLING = ['Recycling Service', '1 Fl Recycle Container 4 Yd, 1 Lift Per Week Recycling Service 06/01-06/30', 'Recycle Container 4 Yd, 1 Lift Per Week'];
    const ORGANICS = ['Mixed Organics Cart Pickup Service', '1 Mixed Organics Cart 95/96 Gal, 1 Lift Per Week Pickup Service 06/01-06/30'];
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const bills = await db.statement.findMany({ where: { utilityAccountId: rep.id }, orderBy: { statementDate: 'desc' }, take: 14 });
    for (const [i, b] of bills.entries()) {
      const raw = (b.rawDataJson ?? {}) as Record<string, any>;
      const { 'Trash and recycling service': service, ...others } = (raw.chargeBreakdown ?? {}) as Record<string, number>;
      if (!service) continue;
      const recycling = r2(service * 0.2), organics = r2(service * 0.2);
      const lines = { [WASTE[i % 4]]: r2(service - recycling - organics), [RECYCLING[i % 3]]: recycling, [ORGANICS[i % 2]]: organics, ...others };
      await db.statement.update({ where: { id: b.id }, data: { rawDataJson: { ...raw, chargeBreakdown: lines } } });
    }
    const water = await db.utilityAccount.findFirst({ where: { property: { userId, id: P.orchard.id }, category: 'WATER', isPersonal: false } });
    const wb = water ? await db.statement.findMany({ where: { utilityAccountId: water.id }, orderBy: { statementDate: 'desc' }, take: 14 }) : [];
    const WORDS: Record<string, string[]> = { 'Water service charge': ['Water Service Charge', 'WATER SERVICE', 'Wtr Svc Chg'], 'Water usage': ['Water Usage 14 HCF @ $4.10', 'Water Consumption (12 HCF)'], 'Sewer service': ['Sewer Service', 'SEWER', 'Wastewater charge'] };
    for (const [i, b] of wb.entries()) {
      const raw = (b.rawDataJson ?? {}) as Record<string, any>;
      const lines = Object.fromEntries(Object.entries((raw.chargeBreakdown ?? {}) as Record<string, number>).map(([k, v]) => [WORDS[k]?.[i % WORDS[k].length] ?? k, v]));
      await db.statement.update({ where: { id: b.id }, data: { rawDataJson: { ...raw, chargeBreakdown: lines } } });
    }
    scn('charge-wordings', 'One charge, worded a different way on each bill',
      'Republic Services prints the same three containers a new way on most bills — with or without the size, the lifts a week, the dates — and the water bills say Sewer, SEWER SERVICE and Wastewater. Each is one kind of charge: on the P&L, open the account’s kinds of charge, then a kind to see each time it was charged, that day’s amount and how that bill worded it; unticking it leaves out every one. The account page’s charge history reads the same. Two charges printed on one bill are never put together, and different container sizes or usage tiers stay apart.',
      'Money → Finances → P&L → P&L statement (Quail Run Duplex + ADU) → Republic Services → kinds of charge; the account page → Charges');
  }

  // ── A property's P&L with charges left out: a hauler's contamination charge, late fees ───────
  {
    const rep = acct(P.orchard, 'Republic Services');
    // Two of the hauler's bills charged for contamination: part of what they billed, printed on its own line.
    const bills = await db.statement.findMany({ where: { utilityAccountId: rep.id }, orderBy: { statementDate: 'desc' }, take: 6 });
    let marked = 0;
    for (const b of bills.filter((_, i) => i === 1 || i === 4)) {
      const raw = (b.rawDataJson ?? {}) as Record<string, any>;
      const lines = { ...(raw.chargeBreakdown ?? {}) } as Record<string, number>;
      const main = Object.keys(lines).find(k => /waste|trash/i.test(k));
      if (!main || lines[main] < 40) continue;
      lines[main] = Math.round((lines[main] - 38.5) * 100) / 100;
      lines['Contamination charge'] = 38.5;
      await db.statement.update({ where: { id: b.id }, data: { rawDataJson: { ...raw, chargeBreakdown: lines } } });
      marked++;
    }
    // A bill that prints the balance it carried in among its charges ("Past Balance Due"): not a charge of that bill.
    const carrying = (await db.statement.findMany({ where: { pastDueCarried: { gt: 0 }, utilityAccount: { providerName: 'City of Imperial', property: { userId } } }, orderBy: { statementDate: 'desc' }, take: 6 }))
      .find(b => (b.rawDataJson as any)?.chargeBreakdown && Number(b.pastDueCarried) > Number(b.amountDue));
    if (carrying) {
      const raw = carrying.rawDataJson as Record<string, any>;
      await db.statement.update({ where: { id: carrying.id }, data: { rawDataJson: { ...raw, chargeBreakdown: { 'Past Balance Due': Number(carrying.pastDueCarried), ...raw.chargeBreakdown } } } });
    }
    scn('pnl-statement', 'A property’s P&L with charges left out',
      `Quail Run Duplex + ADU’s profit and loss, line by line: rent by unit, the utilities paid back, each bill account. Republic Services’ bills carry a contamination charge (${marked} of them) and the late fees its partly paid bills picked up: open its kinds of charge and untick Contamination charge to leave it out while the rest of the bill stays, or tick Leave out every late fee and penalty to drop every fee on every account at once. A City of Imperial bill at Sandpiper House prints “Past Balance Due” beside its charges: last month’s balance is not listed as a charge of this bill. Self-managed ($0) puts “Property management (self-managed)” on the statement at $0, and vacancy or reserves entered as 0 show at $0 too; mark a utility tenants reimburse (Electricity) and it stays at its full cost with “Less: electricity reimbursed by tenants” under it, out of the profit, all of it or a percent. Untick a whole line, count the utilities tenants pay back as income, take them off the utilities, leave them out, or leave them out with the bills they pay; add debt service or capital only when wanted. Count each part from the records, from one month (Rent and utilities from Dec: the rent roll × 12, a bill billed every two months or once a year as its month’s share) or the average month; set a line’s figure by hand; + Add an expense (Landscaping, $150 a month) or income; put on a lender’s vacancy, management and reserves. Cash or billed basis, this year, last year, the last 12 months (T-12) or months picked; the choices are kept for the property. The PDF and CSV are for a lender or buyer: units, never tenants’ names; Trash, Electricity and Insurance, never the company or an account number; a tax year with the months it counts (Jan – Jun 2026 only); nothing about what was left out — plain, on the Sollux letterhead (the property statement: income and operating expenses in boxed tables, net operating income, the result in a dark band; with Each month, a month-by-month table — a quarterly report, a T-12 like an owner’s own sheet) or the owner summary (net operating income large with each month’s or quarter’s, income, operating expenses and the margin, income and expenses side by side with the share of income); every line or totals by kind; the year with a month of it beside (÷ 12), with each line’s share of income, a column per month, or Both: the year first and a page with every month after it.`,
      'Money → Finances → P&L → P&L statement (or Quail Run Duplex + ADU → Overview → P&L statement)');
  }

  // ── Where it went: a large check, the regular costs it did not need to cover, and the one-time costs ─────────
  {
    const checkDay = addDays(TODAY, -20);
    await db.otherIncome.create({ data: { userId, category: 'OTHER', amount: 60_000, receivedDate: checkDay, description: 'Check from the land sale', method: 'CHECK' } });
    await db.expense.create({ data: { userId, propertyId: P.imperial.id, category: 'CAPITAL_IMPROVEMENT', amount: 4_500, date: addDays(TODAY, -12), vendor: 'Desert Demolition Co', description: 'Demolition of the burned shed and excavation — first half', isCapEx: true } });
    await db.expense.create({ data: { userId, propertyId: P.seaview.id, category: 'SUPPLIES', amount: 386.4, date: addDays(TODAY, -6), vendor: 'Coastal Lumber', description: 'Deck boards and fasteners' } });
    await db.plannedSpend.create({ data: { userId, amount: 4_500, dueDate: addDays(TODAY, 6), description: 'Demolition and excavation — second half', category: 'CAPITAL_IMPROVEMENT', propertyId: P.imperial.id, payee: 'Desert Demolition Co' } });
    const project = await db.developmentProject.findFirst({ where: { userId }, select: { id: true } });
    if (project) await db.projectTransfer.create({ data: { projectId: project.id, date: addDays(TODAY, -9), amountUsd: 8_000, feeUsd: 4.99, method: 'TapTap Send', recipient: 'Site manager', purpose: 'STRUCTURE' } });
    c.bump('expenses', 2);
    scn('where-it-went', 'Where the money went: a large check, the regular costs and the one-time costs',
      'Money → Where it went puts what came in against what went out: rent and regular income against the regular costs (loans, bills, cards), and the one-time costs — a demolition, materials, money sent to the project abroad by TapTap Send, a property tax installment, cash spent on personal things — by kind, with the date, what it was, what it was for and how it was paid. Start from the $60,000 check: what the one-time costs took of it, whether rent covered the regular costs, and what is left of it. The second half of the demolition is Coming up until it is marked paid, when it becomes the property’s expense. + One-time cost and + Money in add them there.',
      'Money → Where it went → Start from money that came in: $60,000 · Check from the land sale');
  }

  // Three bills paid lately whose payments were logged without saying from where; the bank's lines for the first two
  // are added with the cards below, the third is left for the owner to set.
  const noAccount = await (async () => {
    const op = await db.bankAccount.findFirst({ where: { userId, name: 'Operating Checking' }, select: { id: true } });
    const lately = op ? await db.payment.findMany({
      where: { utilityAccount: { property: { userId }, isPersonal: false }, bankAccountId: op.id, splitGroupId: null, status: 'PAID', NOT: { paymentMethod: 'AUTOPAY' }, paymentDate: { gte: addDays(TODAY, -40), lte: addDays(TODAY, -2) } },
      orderBy: { paymentDate: 'desc' }, include: { utilityAccount: { select: { providerName: true } } },
    }) : [];
    const three = lately.filter((p, i) => lately.findIndex(x => x.utilityAccount.providerName === p.utilityAccount.providerName) === i).slice(0, 3);
    await db.payment.updateMany({ where: { id: { in: three.map(p => p.id) } }, data: { bankAccountId: null } });
    return three;
  })();

  // ── The bank check: every line of the operating account, squared against its balance, and what left with no record ──
  // Lines built from the demo's own records (rent into the account, bills and loans paid from it, the land-sale check,
  // the demolition, the TapTap transfer), plus what Sollux has no record of: card payments, Zelle to someone, a check,
  // cash taken out, shopping, a tax payment, a wire the owner said was for the project, a transfer to savings.
  {
    const operating = await db.bankAccount.findFirst({ where: { userId, name: 'Operating Checking' } });
    const reserve = await db.bankAccount.findFirst({ where: { userId, name: 'Reserve Savings' } });
    if (operating && reserve) {
      const since = addDays(TODAY, -75);
      let k = 0;
      const made: { bankAccountId: string; amount: number }[] = [];
      const line = async (acct: { id: string }, date: Date, amount: number, name: string, extra: Record<string, unknown> = {}) => {
        if (date > TODAY) return;
        await db.bankLine.create({ data: { userId, bankAccountId: acct.id, plaidTransactionId: `demo-${userId}-bl-${++k}`, date: new Date(`${ymd(date)}T00:00:00.000Z`), amount, name, ...extra } });
        if (!extra.pending) made.push({ bankAccountId: acct.id, amount });
      };
      const rent = await db.rentPayment.findMany({ where: { bankAccountId: operating.id, status: 'RECEIVED', OR: [{ paidDate: { gte: since } }, { depositedAt: { gte: since } }] }, select: { amount: true, paidDate: true, depositedAt: true, method: true } });
      for (const r of rent) await line(operating, r.depositedAt ?? r.paidDate, -Number(r.amount), r.method === 'ZELLE' ? 'ZELLE FROM A TENANT (demo)' : r.depositedAt ? 'MOBILE DEPOSIT' : 'ACH CREDIT RENT (demo)');
      const bills = await db.payment.findMany({ where: { bankAccountId: operating.id, status: 'PAID', splitGroupId: null, paymentDate: { gte: since, lte: TODAY } }, select: { amount: true, feeAmount: true, paymentDate: true, utilityAccount: { select: { providerName: true } } } });
      for (const b of bills) await line(operating, b.paymentDate, r2(Number(b.amount) + Number(b.feeAmount ?? 0)), `${b.utilityAccount.providerName.toUpperCase()} BILL PAY`);
      const loanPays = await db.loanPayment.findMany({ where: { date: { gte: since, lte: TODAY }, loan: { userId, utilityAccountId: null, payFromBankAccountId: operating.id } }, orderBy: { date: 'asc' }, select: { id: true, amount: true, date: true, method: true, loan: { select: { lender: true } } } });
      const mailed = new Set((await db.pendingOutflow.findMany({ where: { userId, cleared: false, kind: 'CHECK', direction: 'OUT' }, select: { amount: true } })).map(p => Number(p.amount)));
      let byCheck = false;
      for (const l of loanPays) {
        // A check still in the mail is not at the bank yet.
        if (l.method === 'CHECK' && mailed.has(Number(l.amount))) continue;
        // One month paid by a check: cashed nine days later, and the bank names no one on it.
        if (!byCheck && l.date >= addDays(TODAY, -60) && l.loan.lender.startsWith('Valley Mortgage')) {
          byCheck = true;
          await db.loanPayment.update({ where: { id: l.id }, data: { method: 'CHECK', confirmationNumber: '2208' } });
          await line(operating, addDays(l.date, 9), Number(l.amount), 'CHECK 2208', { checkNumber: '2208' });
        } else await line(operating, l.date, Number(l.amount), `${l.loan.lender.replace(/\(.*\)/, '').trim().toUpperCase()} ONLINE PMT`);
      }
      await line(operating, addDays(TODAY, -19), -60_000, 'MOBILE DEPOSIT');
      await line(operating, addDays(TODAY, -11), 4_500, 'DESERT DEMOLITION CO');
      await line(operating, addDays(TODAY, -9), 8_004.99, 'TAPTAP SEND*TRANSFER');
      // Not in Sollux.
      await line(operating, addDays(TODAY, -15), 2_412.55, 'CHASE CREDIT CRD AUTOPAY', { category: 'LOAN_PAYMENTS', detailedCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
      await line(operating, addDays(TODAY, -45), 1_986.1, 'CHASE CREDIT CRD AUTOPAY', { category: 'LOAN_PAYMENTS', detailedCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
      await line(operating, addDays(TODAY, -18), 1_500, 'Zelle payment to Sam R (demo) 9QF1ZZ', { category: 'TRANSFER_OUT' });
      // The owner said November's Zelle to Sam R was for the project; December's to him is counted the same.
      await line(operating, addDays(TODAY, -48), 1_500, 'Zelle payment to Sam R (demo) 8KX2AB', { category: 'TRANSFER_OUT', ownerKind: 'Projects', ownerNote: 'Sam R — for the casita build' });
      // Shops in the cities the properties are in, and a payment to the county: never the City of Oceanside's or Imperial's water bill.
      const bought = (shop: string, city = 'OCEANSIDE') => `PURCHASE AUTHORIZED ON ${ymd(addDays(TODAY, -9)).slice(5).replace('-', '/')} ${shop} ${city} CA S586350012345678 CARD 4821`;
      // Bought with the debit card: what the shop is, never a credit card payment.
      await line(operating, addDays(TODAY, -21), 12, bought('PATREON* MEMBERSHIP'), { merchantName: 'Patreon' });
      await line(operating, addDays(TODAY, -6), 7.85, bought('CORNER COFFEE'), { merchantName: 'Corner Coffee' });
      await line(operating, addDays(TODAY, -17), 9.4, bought('CORNER COFFEE'), { merchantName: 'Corner Coffee' });
      await line(operating, addDays(TODAY, -14), 86.31, bought('WAL-MART #2094'), { merchantName: 'Walmart' });
      await line(operating, addDays(TODAY, -14), 64.95, bought('MARSHALLS #0222'), { merchantName: 'Marshalls' });
      await line(operating, addDays(TODAY, -20), 18, bought('ACE PARKING 3411'), { merchantName: 'Ace Parking' });
      // Amazon is bought for the house and for a rental: what is said of one line is that line's only.
      await line(operating, addDays(TODAY, -23), 143.2, bought('AMAZON MKTPL*2K4', 'SEATTLE'), { merchantName: 'Amazon', ownerKind: 'Materials & supplies', ownerNote: 'Smoke detectors for Seaview', ownerAll: false });
      await line(operating, addDays(TODAY, -4), 38.77, bought('AMAZON MKTPL*9Q1', 'SEATTLE'), { merchantName: 'Amazon' });
      await line(operating, addDays(TODAY, -27), 1_200, 'TAPTAP SEND*TRANSFER', { merchantName: 'TapTap Send', ownerKind: 'Family abroad', ownerNote: 'For Mom', ownerAll: false });
      await line(operating, addDays(TODAY, -33), 850, 'TAPTAP SEND*TRANSFER', { merchantName: 'TapTap Send', ownerKind: 'Weddings & helping others', ownerNote: 'A cousin’s wedding', ownerAll: false });
      // A check of exactly a loan's monthly payment with no payment logged for that month.
      await line(operating, addDays(TODAY, -52), 1_583.33, 'CHECK 2209', { checkNumber: '2209' });
      // The manager's payout is its statement, not new money.
      const payout = await db.reconciliationStatement.findFirst({ where: { userId, status: 'APPLIED', netAmount: { gt: 0 } }, orderBy: { statementDate: 'desc' }, select: { statementDate: true, netAmount: true } });
      if (payout) await line(operating, addDays(payout.statementDate, 2), -Number(payout.netAmount), 'SUNRISE PROP MGMT PPD ID: 1234567890');
      // A purchase of exactly a loan's payment, which Sollux logged as that payment before it read the bank's words.
      const note = await db.loan.findFirst({ where: { userId, loanType: 'SELLER_FINANCING', payFromBankAccountId: operating.id }, select: { id: true, monthlyPayment: true } });
      if (note) {
        const on = addDays(TODAY, -22), amount = Number(note.monthlyPayment);
        await line(operating, on, amount, bought('LOWES #1650'), { merchantName: "Lowe's" });
        const p = await db.loanPayment.create({ data: { loanId: note.id, date: new Date(`${ymd(on)}T00:00:00.000Z`), amount, status: 'PAID', method: 'ONLINE', notes: 'From the bank: "Lowe\'s"' } });
        await db.outgoingTransaction.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-bl-${k}`, amount, date: on, name: "Lowe's", matchType: 'LOAN', loanId: note.id, status: 'APPLIED', appliedType: 'LOAN_PAYMENT', appliedId: p.id } });
      }
      await line(operating, addDays(TODAY, -8), 48.6, 'TST*HARBOR GRILL Oceanside CA 12/18', { merchantName: 'Harbor Grill', category: 'FOOD_AND_DRINK' });
      await line(operating, addDays(TODAY, -8), 61.25, 'EXPRESS FUEL OCEANSIDE CA 239442 12/18', { merchantName: 'Express Fuel' });
      await line(operating, addDays(TODAY, -12), 1_240.18, 'IMPERIAL COUNTY Imperial C 121126 Alex Morgan', { merchantName: 'Imperial County' });
      await line(operating, addDays(TODAY, -25), 3_200, 'CHECK 2207', { checkNumber: '2207' });
      await line(operating, addDays(TODAY, -10), 600, 'ATM WITHDRAWAL 1200 ELM GROVE LN', { category: 'TRANSFER_OUT', detailedCategory: 'TRANSFER_OUT_WITHDRAWAL' });
      await line(operating, addDays(TODAY, -7), 412.18, 'COSTCO WHSE #0482', { merchantName: 'Costco', category: 'GENERAL_MERCHANDISE' });
      await line(operating, addDays(TODAY, -13), 154.22, 'TRADER JOES #188', { merchantName: "Trader Joe's", category: 'FOOD_AND_DRINK' });
      await line(operating, addDays(TODAY, -5), 68.4, 'SHELL OIL 5744', { merchantName: 'Shell', category: 'TRANSPORTATION' });
      await line(operating, addDays(TODAY, -30), 4_000, 'IRS USATAXPYMT', { category: 'GOVERNMENT_AND_NON_PROFIT', detailedCategory: 'GOVERNMENT_AND_NON_PROFIT_TAX_PAYMENT' });
      await line(operating, addDays(TODAY, -35), 3_000, 'WIRE TYPE:INTL OUT (demo)', { ownerKind: 'Projects', ownerNote: 'Through the site manager — first floor columns' });
      await line(operating, addDays(TODAY, -2), 15, 'MONTHLY SERVICE FEE', { category: 'BANK_FEES' });
      await line(operating, addDays(TODAY, -16), 5_000, 'ONLINE TRANSFER TO SAV ...9150', { category: 'TRANSFER_OUT' });
      await line(reserve, addDays(TODAY, -16), -5_000, 'ONLINE TRANSFER FROM CHK ...4821', { category: 'TRANSFER_IN' });
      await line(reserve, addDays(TODAY, -1), -3.12, 'INTEREST PAYMENT', { category: 'INCOME', detailedCategory: 'INCOME_INTEREST_EARNED' });
      await line(operating, TODAY, 120, 'VERIZON WIRELESS', { pending: true });
      // Balances that square with the lines: the operating account started the window with $24,000, savings with $56,000.
      const net = (id: string) => r2(made.filter(m => m.bankAccountId === id).reduce((t, m) => t - m.amount, 0));
      for (const [acct, startWith] of [[operating, 24_000], [reserve, 56_000]] as const) {
        const latest = await db.bankBalance.findFirst({ where: { bankAccountId: acct.id }, orderBy: { asOfDate: 'desc' } });
        if (latest) await db.bankBalance.update({ where: { id: latest.id }, data: { balance: r2(startWith + net(acct.id)) } });
      }
      scn('bank-check', 'Where the money went, by the bank’s own lines',
        'Money → Where it went → Bank check reads every line of the connected accounts: Operating Checking’s balance at the start of the period and now, and what went out in one list of main categories — loans, bills, insurance, taxes, property work, projects and money abroad, card payments, living costs — each opening to its subcategories and their lines, with its total, its share, who most of it went to and how much of it Sollux has no record of (●; All / Not in Sollux / In Sollux). Debit card purchases are what the shop is — coffee, groceries, a Patreon membership, parking — never a card payment; a grill in Oceanside is not the City of Oceanside’s water bill, and Imperial County is property tax. Check #2208 is Valley Mortgage’s payment, cashed nine days after it was logged, and check #2187 to the seller note is listed as not cashed yet; check #2209 is exactly Pacific Crest Bank’s monthly payment with none logged, and says so; the manager’s payout is its statement. A Lowe’s purchase Sollux had logged as the seller note’s payment is pointed out, with Take that payment off. TapTap Send is sorted by what each was for — the project, family, a wedding — and Amazon line by line, while every Zelle to Sam R follows what the owner said once (Projects). Tick several lines to say what they were together; Checks you wrote lists each check and what it paid; By account leaves an account out. The transfer to Reserve Savings is money moved between the owner’s accounts and is left out. Month by month has the same categories by month, the bank-only lines included (marked *).',
        'Money → Where it went → Bank check (This month or Last 3 months); Month by month');
    }
  }

  // ── Cards between statements: one connected to its bank, one kept by hand, one with its balance set from the app ──
  {
    const cards = await db.creditCard.findMany({ where: { userId, statements: { some: {} } }, orderBy: { createdAt: 'asc' }, include: { statements: { orderBy: { closingDate: 'desc' }, take: 1 } } });
    const [visa, store, rosa] = cards;
    const operating = await db.bankAccount.findFirst({ where: { userId, name: 'Operating Checking' } });
    const after = (card: (typeof cards)[number], n: number) => addDays(card.statements[0].closingDate, n);
    if (visa && store && operating) {
      const token = tryEncrypt('demo-token');
      if (token) {
        const item = await db.plaidItem.create({ data: { userId, plaidItemId: `demo-${userId}-item`, accessTokenEnc: token, institutionId: 'demo', institutionName: 'Chase', lastSyncedAt: new Date() } });
        const acct = await db.bankAccount.create({ data: { userId, plaidItemId: item.id, plaidAccountId: `demo-${userId}-visa`, name: 'Business Cash Visa', bank: 'Chase', last4: visa.last4, accountType: 'CREDIT_CARD' } });
        let posted = 0, k = 0;
        for (const [n, amount, name, category, detailedCategory] of [
          [1, 64.18, 'HOME DEPOT #612', 'HOME_IMPROVEMENT', 'HOME_IMPROVEMENT_HARDWARE'], [2, 48.02, 'SHELL OIL 5744', 'TRANSPORTATION', 'TRANSPORTATION_GAS'], [3, 212.4, 'APPLIANCE OUTLET', 'GENERAL_MERCHANDISE', 'GENERAL_MERCHANDISE_ELECTRONICS'],
          [4, -64.18, 'HOME DEPOT #612', 'HOME_IMPROVEMENT', 'HOME_IMPROVEMENT_HARDWARE'], [6, 39, 'RENTAL LISTING SITE', 'GENERAL_SERVICES', 'GENERAL_SERVICES_ADVERTISING'], [12, 118.75, "LOWE'S #1190", 'HOME_IMPROVEMENT', 'HOME_IMPROVEMENT_HARDWARE'],
        ] as const) {
          const date = after(visa, n);
          if (date >= TODAY) continue;
          await db.bankLine.create({ data: { userId, bankAccountId: acct.id, plaidTransactionId: `demo-${userId}-cl-${++k}`, date, amount, name, category, detailedCategory } });
          posted = r2(posted + amount);
        }
        // A utility bill paid with this card, logged without its account: found here.
        const byCard = noAccount[0];
        if (byCard) {
          const amount = r2(Number(byCard.amount) + Number(byCard.feeAmount ?? 0));
          await db.bankLine.create({ data: { userId, bankAccountId: acct.id, plaidTransactionId: `demo-${userId}-cl-${++k}`, date: byCard.paymentDate, amount, name: `${byCard.utilityAccount.providerName.toUpperCase()} BILL PAY`, category: 'RENT_AND_UTILITIES' } });
          if (byCard.paymentDate > visa.statements[0].closingDate) posted = r2(posted + amount);
        }
        await db.bankLine.create({ data: { userId, bankAccountId: acct.id, plaidTransactionId: `demo-${userId}-cl-${++k}`, date: TODAY, amount: 27.6, name: 'SOFTWARE SUBSCRIPTION', category: 'GENERAL_SERVICES', pending: true } });
        const owed = r2(Number(visa.statements[0].newBalance) + posted), limit = Number(visa.creditLimit);
        await db.bankBalance.create({ data: { bankAccountId: acct.id, asOfDate: TODAY, balance: owed, available: r2(limit - owed - 27.6), creditLimit: limit, source: 'plaid', syncedAt: new Date() } });
        await db.creditCard.update({ where: { id: visa.id }, data: { bankAccountId: acct.id } });
      }
      // The store card: what the owner typed in, and a payment Sollux saw leave the checking account.
      for (const [n, amount, description, kind] of [[2, 89.95, 'Paint and rollers', 'PURCHASE'], [5, -24.5, 'Returned a roller set', 'CREDIT']] as const)
        if (after(store, n) <= TODAY) await db.cardTransaction.create({ data: { cardId: store.id, date: after(store, n), description, amount, kind, category: 'Home improvement', isBusiness: true } });
      if (after(store, 8) <= TODAY) await db.bankLine.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-cpay`, date: after(store, 8), amount: 60, name: 'CITI CARD ONLINE PAYMENT 5531 ALEX MORGAN', category: 'LOAN_PAYMENTS', detailedCategory: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' } });
      // Rosa's card: its balance as the app showed it four days after the statement, and a purchase since.
      if (rosa && after(rosa, 4) < TODAY) {
        await db.creditCard.update({ where: { id: rosa.id }, data: { currentBalance: r2(Number(rosa.statements[0].newBalance) + 71.3), balanceAsOf: after(rosa, 4), balanceSetAt: after(rosa, 5) } });
        await db.cardTransaction.create({ data: { cardId: rosa.id, date: TODAY, description: 'Pharmacy', amount: 18.4, kind: 'PURCHASE', category: 'Medical' } });
      }
      const byChecking = noAccount[1];
      if (byChecking) await db.bankLine.create({ data: { userId, bankAccountId: operating.id, plaidTransactionId: `demo-${userId}-pfrom`, date: addDays(byChecking.paymentDate, 1), amount: r2(Number(byChecking.amount) + Number(byChecking.feeAmount ?? 0)), name: `${byChecking.utilityAccount.providerName.toUpperCase()} WEB PMT PPD ID: 9000000001`, category: 'RENT_AND_UTILITIES' } });
      const { syncCards } = await import('../services/cardFeed');
      await syncCards(userId);
      scn('paid-from', 'Which account or card paid each bill',
        `Bills → Payments lists each bank account and card a bill was paid from, the last used first with its latest payment; choose one to see what it paid lately, in a week, a month, a year or between two dates, by company. Three payments were logged without an account: ${noAccount.map(p => p.utilityAccount.providerName).join(', ')}. The first was found on Business Cash Visa’s own transactions and the second on Operating Checking’s (“found at the bank”); the last is under No account set, with the account that bill is usually paid from one tap away, or set several at once.`,
        'Bills → Payments');
      scn('card-now', 'A credit card between statements',
        'A card’s balance follows its use after the statement closes: Since the statement on each card adds what was charged, credited and paid, and the next statement takes those lines over. Business Cash Visa is connected to its bank: its own balance, its purchases and a refund, one still pending. The Home Improvement Card is kept by hand: a purchase and a refund typed in, and a $60.00 payment Sollux saw leave Operating Checking. Rosa’s Rewards Mastercard has its balance set from the app, with a purchase since on top. Every payment, transaction and statement figure has Edit.',
        'Personal → Credit cards → open a card');
    }
  }

  // One tax year written two ways: a county lookup's "2026-27" and a bill's "2026-2027" are one column on Taxes.
  {
    const t = await db.taxAssessment.findFirst({ where: { property: { userId, nickname: 'Sandpiper House' } }, orderBy: { taxYear: 'desc' } });
    const two = t?.taxYear.match(/^(\d{4})-(\d{2})$/);
    if (t && two) await db.taxAssessment.update({ where: { id: t.id }, data: { taxYear: `${two[1]}-${two[1].slice(0, 2)}${two[2]}` } });
    // The lot's parcel is still to be picked, so its newest bill is not here yet.
    const lotYear = await db.taxAssessment.findFirst({ where: { propertyId: P.lot.id }, orderBy: { taxYear: 'desc' } });
    if (lotYear) await db.taxAssessment.delete({ where: { id: lotYear.id } });
    scn('tax-list', 'Property tax for every property, opened in place',
      'Money → Taxes has one row a property — the newest tax year, the one before, and what there is to pay — with what is past due first; Sandpiper House’s bill says “2026-2027” and the others “2026-27”, one column. A property opens right under its row: its parcel and county lookup, this year’s installments, the years left unpaid, every year on file (each opens and is edited where it is tapped) and its payments. The four figures filter the list, By due date lists what to pay day by day, and properties with no bill of the newest year (Ocotillo Lot) sit together at the end — not a sold one.',
      'Money → Taxes');
  }

  // ── A month's rent money, told apart: the month's rent, past due paid with it, a tenant who left still paying ──
  {
    const { recordRentPayment } = await import('../services/rentPaymentService');
    const paidOn = addDays(TODAY, -Math.min(2, TODAY.getUTCDate() - 1));
    const here = leaseAt(P.elcentro, 'Unit 3');
    await db.lease.update({ where: { id: here.id }, data: { arrearsBalance: { increment: 640 } } });
    await recordRentPayment({ leaseId: here.id, periodDate: firstOf(TODAY), amount: 240, paidDate: paidOn, method: 'CHECK', applyTo: 'ARREARS', notes: 'Toward what was owed from the fall' });
    const gone = c.leases.find(x => x.spec.p.id === P.brawley.id && x.spec.status === 'ENDED');
    if (gone) {
      await db.lease.update({ where: { id: gone.id }, data: { arrearsBalance: { increment: 575 } } });
      await recordRentPayment({ leaseId: gone.id, periodDate: addMonths(firstOf(TODAY), -3), amount: 175, paidDate: paidOn, method: 'ZELLE', applyTo: 'ARREARS', notes: 'Paying off the last month after moving out' });
    }
    c.bump('rentPayments', 2);
    scn('rent-breakdown', 'Rent paid for the month, and what was paid toward past due',
      'Tenants & rent shows the month’s rent paid, what was paid toward past due from earlier months, and the two together; then what is still owed for the month, the arrears and both. El Centro’s Unit 3 paid $240 toward what they owed from before: it is not in the month’s rent, and what is still owed for the month does not go down by it. The tenant who left the Brawley house is still paying off the last month: listed at the end of the table as moved out. Pending money and rent paid ahead are named, not counted. Paid past due filters to who paid it.',
      'Rent & tenants → Tenants & rent → This month');
  }

  scn('everyday', 'Everyday situations across the portfolio',
    'Net-metering true-up (home SDG&E), escrowed home insurance and Seaview property tax, a premium-financed policy, a payment arrangement, a tenant falling behind with a 3-day notice and an eviction case, Section 8, a commercial NNN tenant, a pending lease, a vacant house in turnover, a property-tax default, insurance claims, code citations, repairs with messages, a project abroad, tax forms.',
    'Throughout');

  // ── 33. The property looked at as a whole: what would make it earn more ─────────────────────────
  // A staged report (the demo is never researched on the web): the exact half from the demo's own records,
  // the researched half invented for the demo, with example sources.
  {
    // A change the owner made that the county's record does not show: valued both ways.
    await db.improvement.create({ data: { propertyId: P.storefront.id, description: 'Enclosed the rear patio as a bedroom for Apt 2', category: 'ADDITION', cost: 18_500, completionDate: addDays(TODAY, -400), notOnRecord: true, permitted: false, addedSqft: 240, addedBedrooms: 1 } });
    const facts = await propertyFacts(userId, P.storefront.id);
    const ex = (path: string) => `https://example.com/${path}`;
    const research = cleanResearch({
      summary: 'A two-storey mixed-use building: a ground-floor shop and two flats above, on a 5,200 sq ft lot in a commercial zone that allows housing above shops. It earns a modest return on today’s value because the shop rents below the street and the rear of the lot is parking used by no one. The moves worth most: lease the shop at market on a triple-net lease when the current term ends (about $9,000–$14,000 a year), add a rear two-bedroom unit where the zone and the state’s ADU rules allow (about $26,000–$32,000 a year, $180,000–$230,000 to build), and refinance the bank loan once the new rents show in a full year of income. Selling now would reset the property tax from about $11,000 to about $14,500 a year for a buyer, which a buyer prices in.',
      subject: { beds: 4, baths: 3, buildingSqft: 3200, lotSqft: 5200, yearBuilt: 1962, units: 3, lastSale: { date: '2023-03-02', price: 1040000 }, sources: [ex('assessor/parcel')] },
      comps: {
        sales: [
          { address: '1114 Calle Sample (demo)', soldOn: ymd(addDays(TODAY, -60)), price: 1310000, sqft: 3450, units: 3, beds: 4, baths: 3, yearBuilt: 1958, distanceMiles: 0.4, similarity: 'Shop with two flats above, same zone; slightly bigger', source: ex('sale/1114') },
          { address: '2260 Sample Ave (demo)', soldOn: ymd(addDays(TODAY, -140)), price: 1150000, sqft: 2900, units: 3, beds: 3, baths: 3, yearBuilt: 1971, distanceMiles: 0.7, similarity: 'Mixed use, smaller lot, newer', source: ex('sale/2260') },
          { address: '418 Sample Way (demo)', soldOn: ymd(addDays(TODAY, -210)), price: 1240000, sqft: 3300, units: 2, beds: 4, baths: 2, yearBuilt: 1949, distanceMiles: 0.9, similarity: 'Two storefronts and one flat; older', source: ex('sale/418') },
          { address: '77 Sample Blvd (demo)', soldOn: ymd(addDays(TODAY, -300)), price: 1385000, sqft: 3600, units: 4, beds: 5, baths: 4, yearBuilt: 1966, distanceMiles: 1.3, similarity: 'Corner lot with parking; over a mile away', source: ex('sale/77') },
        ],
        rentals: [
          { unitType: 'Ground-floor retail', address: 'Calle Sample (demo)', rent: 3500, sqft: 1100, listedOn: ymd(addDays(TODAY, -20)), source: ex('rent/retail') },
          { unitType: '2 bed flat', address: 'Sample Ave (demo)', rent: 2550, beds: 2, sqft: 900, listedOn: ymd(addDays(TODAY, -12)), source: ex('rent/2bed') },
        ],
      },
      valuation: { bySales: { low: 1180000, high: 1300000 }, bySalesMethod: 'Price per square foot of four nearby mixed-use sales in the last ten months, adjusted for size and age.', byIncome: { low: 1120000, high: 1260000 }, marketCapRatePct: { low: 5.25, high: 5.75 }, marketRentRoll: 8600, conclusion: { low: 1180000, high: 1280000 }, reasoning: 'Sales of similar shop-and-flat buildings nearby put it at about $370–$400 a square foot; its income at market rents and local cap rates for mixed use lands in the same range. The value on file is within it.' },
      subjectAsImproved: { beds: 5, baths: 3, buildingSqft: 3440, units: 3 },
      valuationImproved: { bySales: { low: 1240000, high: 1350000 }, bySalesMethod: 'The same four sales at the building’s size with the enclosed patio (3,440 sq ft), adjusted for the added bedroom.', byIncome: { low: 1150000, high: 1290000 }, marketCapRatePct: { low: 5.25, high: 5.75 }, marketRentRoll: 8850, conclusion: { low: 1210000, high: 1310000 }, reasoning: 'With the enclosed patio Apt 2 is a three-bedroom and the building 3,440 sq ft, worth about $30,000 more on price per square foot and the higher rent. It was done without a permit: an appraiser for a lender usually gives unpermitted space little or no value, an insurer may not cover it, and a buyer will discount it. Legalizing it with an as-built permit (plans, inspection, any upgrades the inspector asks for) costs about $6,000–$12,000 and makes the added value count.' },
      site: { zoning: 'C-2 (demo)', zoningMeans: 'Neighbourhood commercial: shops and offices on the ground floor, housing above or behind; 35 ft height, no front setback, one parking space per unit, waived within half a mile of frequent transit.', landUse: 'Mixed use — retail with residential', buildingSqft: 3200, yearBuilt: 1962, notes: 'Rear 2,000 sq ft is asphalt parking with alley access.', sources: [ex('zoning/c-2'), ex('assessor/parcel')] },
      market: { rents: [{ unit: 'Shop (ground floor)', current: 2600, market: { low: 3300, high: 3800 }, source: ex('retail-comps') }, { unit: 'Unit A (2 bed)', current: 2350, market: { low: 2450, high: 2650 }, source: ex('rent-comps') }], value: { low: 1180000, high: 1290000 }, valueSource: ex('sales-comps'), notes: 'Ground-floor retail on this block has leased in 60–90 days in the last year.' },
      opportunities: [
        { title: 'Add a rear two-bedroom unit on the parking', category: 'units', annualGain: { low: 26000, high: 32000 }, valueGain: { low: 300000, high: 380000 }, cost: { low: 180000, high: 230000 }, timeline: '12–18 months (plans, permit, build)', confidence: 'medium', why: 'The zone allows housing behind commercial space and the parking requirement is waived near transit, so the unused rear lot can hold a new unit renting at about $2,400 a month.', steps: ['Ask the city for a pre-application meeting', 'Get a site plan and cost estimate from an ADU builder', 'Price a construction loan or a cash-out refinance'], risks: 'Construction costs and permit time; the alley access needs a fire-lane check.', sources: [ex('zoning/c-2'), ex('adu-rules')] },
        { title: 'Lease the shop at market, triple net, when its term ends', category: 'rent', annualGain: { low: 9000, high: 14000 }, valueGain: { low: 120000, high: 190000 }, cost: { low: 3000, high: 8000 }, timeline: 'At the lease end', confidence: 'high', why: 'The shop pays $2,600 gross; comparable shops on the street lease for $3,300–$3,800 with the tenant paying taxes, insurance and common costs.', steps: ['Send the renewal terms 90 days before the term ends', 'List with a retail broker if the tenant declines'], risks: 'A month or two of vacancy.', sources: [ex('retail-comps')] },
        { title: 'Refinance once a full year shows the new rents', category: 'financing', annualGain: { low: 2000, high: 6000 }, valueGain: null, cost: { low: 4000, high: 7000 }, timeline: '12 months', confidence: 'low', why: 'Higher income supports a larger, cheaper loan and frees cash for the rear unit.', steps: ['Track a full year of the new rents', 'Get quotes from two lenders'], risks: 'Rates may not fall.', sources: [] },
      ],
      risks: [{ title: 'Insurance premiums rising', detail: 'The property’s premium has risen each year; carriers are leaving the state’s market.', costIfIgnored: 2500, sources: [ex('insurance-market')] }],
      taxes: { reading: 'The tax grows 2% a year under Prop 13 from the purchase value; a new rear unit is assessed only for what is built.', actions: ['Keep the purchase-year assessment: avoid transfers that count as a change in ownership.'] },
      insurance: { reading: 'Cover matches the building; the premium trend is the risk.', actions: ['Shop the renewal 60 days ahead with two brokers.'] },
      dataGaps: ['The shop lease’s end date and terms', 'The building’s square footage by space'],
    })!;
    await db.propertyReport.create({ data: { propertyId: P.storefront.id, userId, status: 'DONE', model: 'demo', costUsd: 0, startedAt: addDays(TODAY, -2), finishedAt: addDays(TODAY, -2), reportJson: { facts, research, check: checkValue(facts, research, TODAY), checkImproved: checkImproved(facts, research, TODAY) } as unknown as Prisma.InputJsonValue } });
    scn('property-report', 'What would make a property earn more',
      'A report on the mixed-use storefront: what it is worth from four comparable sales and its income (with Sollux’s own math from those sales, and Save as the value) — by the county’s record and, since the owner enclosed a patio as a bedroom without a permit (Changes not on the county’s record), with that change too, its numbers, its taxes and insurance over time with what comes next, and researched moves — a rear unit on the unused parking, the shop leased at market, a refinance — each with what it adds a year and to the value, its cost and sources. (Staged: the demo is never researched on the web.)',
      `${P.storefront.nickname} → Strategy`);
  }

  // ── 34. Every file for a property in one place ──────────────────────────────────────────────────
  // The county lookup kept each tax year's bill (read from the bill PDF), and a repair's invoice is on file: the
  // property's Documents tab lists them with its bills' PDFs and uploads, and its Tax tab shows each year as the
  // Taxes page does — the tab used to read "No documents yet" and show five fields a year.
  {
    const years = await db.taxAssessment.findMany({ where: { propertyId: P.brawley.id }, orderBy: { taxYear: 'asc' } });
    const specials = [{ name: 'Hospital district bonds (demo)', amount: 48.12 }, { name: 'Union high school bond (demo)', amount: 21.4 }, { name: 'Mosquito abatement fee (demo)', amount: 12.75 }];
    for (const t of years) {
      const key = `${userId}/taxes/${P.brawley.id}/${t.taxYear}-bill.pdf`;
      const annual = Number(t.annualTaxAmount);
      // Headed with its own year, as the county mailed it: a year's Bill is that year's statement, never this year's reprint.
      const fy = Number(t.taxYear.slice(0, 4));
      const written = await c.writePdf(key, `Imperial County — ${fy} - ${fy + 1} PROPERTY TAX BILL (demo)`, [
        ['Parcel:', P.brawley.apn ?? ''], ['Situs:', `${P.brawley.address}, ${P.brawley.city}`], ['Land:', money(Number(t.assessedValue ?? 0) * 0.36)],
        ['Improvements:', money(Number(t.assessedValue ?? 0) * 0.64)], ...specials.map(s => [`${s.name}:`, money(s.amount)] as [string, string]),
        ['1st installment:', `${money(Number(t.installment1Amount ?? annual / 2))} due ${ymd(t.installment1Due!)}`], ['2nd installment:', `${money(Number(t.installment2Amount ?? annual / 2))} due ${ymd(t.installment2Due!)}`],
        ['Total tax:', money(annual)],
      ]);
      await db.taxAssessment.update({ where: { id: t.id }, data: {
        documentS3Key: written ?? key, sourceNote: "the county's tax bill PDF", sourceUrl: 'https://example.com/county-tax/parcel',
        landValue: r2(Number(t.assessedValue ?? 0) * 0.36), improvementValue: r2(Number(t.assessedValue ?? 0) * 0.64), specialAssessmentsJson: specials as unknown as Prisma.InputJsonValue,
      } });
    }
    const receiptKey = `${userId}/expenses/${ymd(addDays(TODAY, -40))}_rekey-invoice.pdf`;
    const receipt = await c.writePdf(receiptKey, 'Desert Lock & Key — invoice (demo)', [['For:', 'Rekey all exterior doors after move-out'], ['Address:', `${P.brawley.address}, ${P.brawley.city}`], ['Total:', money(185)]]);
    await db.expense.create({ data: { userId, propertyId: P.brawley.id, category: 'REPAIRS_MAINTENANCE', amount: 185, date: addDays(TODAY, -40), vendor: 'Desert Lock & Key', description: 'Rekey after move-out', documentUrl: receipt ?? receiptKey } });
    scn('property-files', 'Every file for a property in one place',
      'Mesquite Cottage’s Documents tab lists every file Sollux holds for it, grouped and filterable with counts — the tax bill PDFs the county lookup kept, its bills’ PDFs by account, the rekey invoice behind an expense, the FAIR Plan policy — each opened through a signed link and naming the tab its record is on; its Tax tab is the Taxes page’s view of the parcel: the defaulted year, every year on file with its breakdown, special assessments, where it was read and its bill — each year’s Bill the statement mailed for that year, headed with its year (a lookup once put the county’s 2026 - 2027 reprint of each unpaid year on every earlier one).',
      `${P.brawley.nickname} → Documents, Tax`);
  }

  // ── 35. The past due paid the day before the bill printed ───────────────────────────────────────
  // A water account nothing was paid on for three months: the newest bill carries all three. The owner paid that
  // past due, split across the three bills, the day before the newest bill's date — so the bill could not show
  // it. Owed now is the newest bill alone and the three are paid; it used to stay at the whole total.
  {
    const a = await db.utilityAccount.create({ data: { propertyId: P.orchard.id, providerName: 'Quail Run Water District (demo)', providerSlug: 'gmail-fallback', category: 'WATER', accountNumber: '0000-4412', billingCadence: 'MONTHLY', serviceLabel: 'ADU meter' } });
    const bills: [number, number, number, number][] = [[-93, 300, 0, 280], [-63, 320, 300, 0], [-33, 340, 620, 0], [-2, 310, 960, 0]];
    const made: { id: string }[] = [];
    for (const [d, amountDue, pastDueCarried, amountPaid] of bills) {
      made.push(await db.statement.create({ data: { utilityAccountId: a.id, statementDate: addDays(TODAY, d), dueDate: addDays(TODAY, d + 21), amountDue, pastDueCarried, amountPaid, balance: amountDue + pastDueCarried, chargesExcludingFees: amountDue, sourceType: 'MANUAL', rawDataJson: { source: 'pdf_import', demo: true, paymentsReceived: amountPaid } as Prisma.InputJsonValue } }));
      c.bump('statements');
    }
    for (const [k, amount] of [[2, 340], [1, 320], [0, 300]] as [number, number][]) {
      await db.payment.create({ data: { utilityAccountId: a.id, statementId: made[k].id, amount, paymentDate: addDays(TODAY, -3), paymentMethod: 'ONLINE', status: 'PAID', bankAccountId: B.operating.id, notes: 'The past due, paid the day before the newest bill printed' } });
      c.bump('payments');
    }
    scn('paid-before-bill', 'The past due paid the day before the bill printed',
      'The newest Quail Run Water bill carries $960.00 past due that the owner paid, split across the three bills in it, the day before the bill’s date. The bill printed no payment received and carried it all, so it did not count that money: Owed now is the bill’s own $310.00, the three bills read Paid, and what to pay this month is $310.00.',
      `${P.orchard.nickname} → Bills → Quail Run Water District`);
  }

  // ── 36. One county checkout over two parcels ────────────────────────────────────────────────────
  // The owner paid this year's 1st installment on two Imperial County parcels in one e-check on the county's site.
  // Log a tax payment logs it on each parcel: both installments read paid with what was paid and the confirmation,
  // the payment shows under each parcel's Payments with Undo, and Costs counts it in the month paid. Before, Paid
  // kept only a date — no amount, account or confirmation — and a checkout over several parcels had nowhere to go.
  {
    const fy = TODAY.getUTCMonth() >= 6 ? y : y - 1;
    const label = `${fy}-${String(fy + 1).slice(2)}`;
    const years = await db.taxAssessment.findMany({ where: { propertyId: { in: [P.imperial.id, P.elcentro.id] }, taxYear: label } });
    for (const t of years) await db.taxAssessment.update({ where: { id: t.id }, data: { installment1Paid: null, status: t.installment2Paid ? 'PARTIALLY_PAID' : 'UNPAID' } });
    if (years.length === 2) {
      await logTaxPayment(userId, {
        date: ymd(addDays(TODAY, -2)), method: 'ECHECK', confirmation: 'DEMO-TX-1001', bankAccountId: B.operating.id,
        parts: years.map(t => ({ propertyId: t.propertyId, kind: 'INSTALLMENT' as const, taxYear: t.taxYear, taxAssessmentId: t.id, installment: 1 as const, amount: Number(t.installment1Amount) })),
      });
      const total = r2(years.reduce((sum, t) => sum + Number(t.installment1Amount), 0));
      scn('tax-payment-two-parcels', 'One tax payment over two parcels',
        `The owner paid this year’s 1st installment on two Imperial County parcels in one ${money(total)} e-check on the county’s site. Log a tax payment put each part on its parcel: both installments read paid with the amount and confirmation, each parcel lists it under Payments to the county (Undo takes the whole payment back), and Costs counts it in the month paid. The dialog lists every installment and unpaid year still owed, by parcel, and can read the county’s receipt to tick them by parcel number.`,
        `Money → Taxes → Log a tax payment; ${P.imperial.nickname} → Tax`);
    }
  }

  // ── 37. Notices said the way their debt works, and one whose sender is the owner ───────────────────
  // A mortgage servicer's past-due notice read "Past due · no cut-off date stated", as if it were a water bill;
  // and a notice whose sender was read as the owner's own company (the addressee) opened the Add page with
  // nothing about it. Now the first is a missed mortgage payment with how late it is and what comes next, and
  // the second opens to what it says, its PDF, and Put it on an account.
  {
    const m = await db.utilityAccount.create({ data: { propertyId: P.elcentro.id, providerName: 'Harborline Mortgage Servicing (demo)', providerSlug: 'gmail-fallback', category: 'LOAN', accountNumber: '****6620', billingCadence: 'MONTHLY', serviceLabel: 'Mortgage' } });
    for (const [k, carried] of [[-75, 0], [-45, 0], [-15, 1424]] as [number, number][]) {
      const issued = addDays(TODAY, k);
      await db.statement.create({ data: { utilityAccountId: m.id, statementDate: issued, dueDate: addDays(issued, 16), amountDue: 712, pastDueCarried: carried, balance: 712 + carried, sourceType: 'MANUAL', rawDataJson: { source: 'pdf_import', demo: true } as Prisma.InputJsonValue } });
      c.bump('statements');
    }
    const blank = { accountNumber: null, dueDate: null, amountDue: null } as const;
    await recordNotice(userId, m.id, { ...blank, providerName: m.providerName, statementDate: ymd(addDays(TODAY, -6)), previousBalance: 1424, alerts: ['Your mortgage account is past due. Please pay $1,424.00 to bring it current.'] } as any, { source: 'email', quiet: true });
    // The owner's own company read as the sender of a power company's notice addressed to it.
    const key = `${userId}/notices/demo-disconnection-notice.pdf`;
    const pdf = await c.writePdf(key, 'Final notice before disconnection (demo)', [['To:', `${P.storefront.address} LLC`], ['Service address:', `${P.storefront.address}, ${P.storefront.city}`], ['Amount past due:', money(412.5)], ['Disconnect on or after:', ymd(addDays(TODAY, 2))]], 'Sent by the power company to the account holder, a company named for the building.');
    await recordNotice(userId, null, { ...blank, providerName: `${P.storefront.address} LLC`, statementDate: ymd(addDays(TODAY, -3)), penaltyDate: ymd(addDays(TODAY, 2)), previousBalance: 412.5, alerts: ['Final notice: electric service will be disconnected unless the past-due balance is paid'] } as any, { source: 'upload', pdfS3Key: pdf ?? key });
    scn('notices-by-kind', 'Notices said the way their debt works',
      `Harborline Mortgage Servicing's notice reads "Missed mortgage payment · N days late · foreclosure can't start until it is over 120 days late" — not "Past due · no cut-off date stated". A notice whose sender was read as "${P.storefront.address} LLC" (the building's own company, the addressee) says so, opens to what it says and the notice itself, and Put it on an account files it on the right one; nothing was alerted in the owner's name.`,
      'Overview → Needs attention (tap a notice)');
  }

  // ── 38. Rent at what the tenants are likely to pay, not the rent roll ─────────────────────────────
  // The projection counted every tenant paying in full, which is not what comes in: one tenant has an eviction
  // filed and pays nothing, others have not paid this month. Now each is counted at what they are likely to pay,
  // from their last six months, and the owner's own figure for one of them stands over what the record says.
  {
    const l = c.leases.find(x => x.spec.p.id === P.imperial.id && (x.spec.status ?? 'ACTIVE') === 'ACTIVE');
    if (l) {
      const next = new Date(Date.UTC(TODAY.getUTCFullYear(), TODAY.getUTCMonth() + 1, 1));
      const figure = Math.round(l.spec.rent / 2);
      await db.rentExpectation.create({ data: { leaseId: l.id, periodDate: next, amount: figure, note: 'Hours cut at work: half now, the rest when the overtime starts' } });
      c.bump('rentExpectations');
      scn('rent-likely', 'Rent at what the tenants are likely to pay, not the rent roll',
        `Next month's rent reads as likely, under the rent roll: the tenant with an eviction filed counts as nothing, tenants who missed this month at what their record says, and ${l.tenants[0]?.fullName ?? 'one tenant'} at the owner's own ${money(figure)} for the month, with its note. Each says why; clicking a cost shows each bill's expected figure and how it was worked out; Month by month shows how far off the same forecast was over the last six months beside the rent roll.`,
        'Money → Finances → P&L → What to expect; Rent & tenants → Tenants & rent → Forecast');
    }
  }

  return out;
}

const ym = (d: Date) => d.toISOString().slice(0, 7);
