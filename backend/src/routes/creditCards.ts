/**
 * Credit cards: each card's terms, statements (read in full, every
 * transaction), payments and transactions, and its live position. Personal
 * finance, kept apart from the rental portfolio — a charge that was for a
 * property can be moved into that property's expenses from here.
 *
 * Card numbers are never stored: last four digits only.
 */
import { Router } from 'express';
import { memberFilter, memberOk } from './household';
import { mergeCards, findCardFor } from '../services/cardIntake';
import { duplicateGroups } from '../lib/cardDuplicates';
import { creditHealth, oneCardHealth } from '../services/cardHealthReport';
import { syncStatementPayments, saveStatementLines, statementPaymentFor, refreshCardCycle, lineKey, ON_STATEMENT, SEEN } from '../services/cardPayments';
import { indexReceipts, compareReceipts, reconcileLines, pairReceipts } from '../lib/cardReconcile';
import { FROM_BANK, syncCardsQuietly, statementBefore, CARD_OFF } from '../services/cardFeed';
import { refreshBankLines } from '../services/bankLines';
import { homeToday } from '../lib/rentDueState';
import { z } from 'zod';
import { db } from '../config/db';
import { attachDbUser } from '../middleware/requireAuth';
import { uploadDocument, getSignedDocumentUrl } from '../services/s3Service';
import { readDocument } from '../services/documentReader';
import { cardPosition, portfolio, withLive } from '../services/creditCards';
import { encrypt, decrypt } from '../crypto/encrypt';
import { asUrl, cardStartUrl } from '../lib/cardIssuerSites';
import { scrapeQueue } from '../workers/queues';
import { submitCardCode } from '../scrapers/portalAgent';

const router = Router();
router.use(attachDbUser);

const day = z.string().nullable().optional().transform(s => (s ? new Date(s) : s === null ? null : undefined));
const money = z.number().nullable().optional();
const File = z.object({ name: z.string(), data: z.string() });
const sanitize = (s: string) => s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);

const CardFields = z.object({
  name: z.string().min(1),
  issuer: z.string().nullable().optional(),
  network: z.string().nullable().optional(),
  last4: z.string().regex(/^\d{4}$/).nullable().optional(),
  cardholderName: z.string().nullable().optional(),
  isBusiness: z.boolean().optional(),
  /// The household member the card belongs to; null is the owner.
  memberId: z.string().nullable().optional(),
  propertyId: z.string().nullable().optional(),
  bankAccountId: z.string().nullable().optional(),
  status: z.enum(['ACTIVE', 'FROZEN', 'CLOSED']).optional(),
  openedDate: day, closedDate: day,
  expiration: z.string().regex(/^\d{2}\/\d{2}$/).nullable().optional(),
  creditLimit: money, cashAdvanceLimit: money, currentBalance: money, balanceAsOf: day,
  statementClosingDay: z.number().int().min(1).max(31).nullable().optional(),
  paymentDueDay: z.number().int().min(1).max(31).nullable().optional(),
  purchaseApr: money, cashAdvanceApr: money, balanceTransferApr: money, penaltyApr: money,
  introApr: money, introAprType: z.enum(['PURCHASE', 'BALANCE_TRANSFER', 'BOTH']).nullable().optional(), introAprEndDate: day,
  annualFee: money, annualFeeMonth: z.number().int().min(1).max(12).nullable().optional(),
  foreignTransactionFee: money, lateFee: money, balanceTransferFee: money, cashAdvanceFee: money,
  rewardsProgram: z.string().nullable().optional(), rewardsType: z.enum(['POINTS', 'MILES', 'CASHBACK']).nullable().optional(),
  rewardsBalance: money, rewardsCentsPerPoint: money, rewardsEarnRates: z.string().nullable().optional(),
  autopay: z.enum(['NONE', 'MINIMUM', 'STATEMENT_BALANCE', 'FULL_BALANCE', 'FIXED']).optional(),
  autopayAmount: money, autopayFromBankAccountId: z.string().nullable().optional(),
  authorizedUsers: z.array(z.object({ name: z.string(), last4: z.string().nullable().optional() })).nullable().optional(),
  loginUrl: z.string().nullable().optional(), phone: z.string().nullable().optional(), notes: z.string().nullable().optional(),
  sortOrder: z.number().int().optional(),
});

const StatementFields = z.object({
  periodStart: day, closingDate: z.string().transform(s => new Date(s)), dueDate: day,
  previousBalance: money, paymentsCredits: money, purchases: money, balanceTransfers: money, cashAdvances: money,
  feesCharged: money, interestCharged: money, newBalance: z.number(), minimumPayment: money, creditLimit: money,
  availableCredit: money, purchaseApr: money, cashAdvanceApr: money, rewardsEarned: money, rewardsBalance: money,
  daysInCycle: z.number().int().nullable().optional(), minPayoffMonths: z.number().int().nullable().optional(), minPayoffTotal: money,
  pastDueAmount: money, feesYtd: money, interestYtd: money,
  promotions: z.array(z.object({ balance: z.number(), payBy: z.string(), description: z.string().nullable().optional() })).max(50).nullable().optional(),
});

const TxnFields = z.object({
  date: z.string(), postDate: z.string().nullable().optional(), description: z.string().min(1), merchant: z.string().nullable().optional(),
  amount: z.number(), kind: z.enum(['PURCHASE', 'PAYMENT', 'CREDIT', 'FEE', 'INTEREST', 'CASH_ADVANCE', 'BALANCE_TRANSFER']).optional(),
  category: z.string().nullable().optional(), cardholder: z.string().nullable().optional(), reference: z.string().max(60).nullable().optional(),
});

async function ownedCard(id: string, userId: string) {
  return db.creditCard.findFirst({ where: { id, userId } });
}
async function checkRefs(userId: string, d: { propertyId?: string | null; bankAccountId?: string | null; autopayFromBankAccountId?: string | null; memberId?: string | null }) {
  if (!(await memberOk(userId, d.memberId))) return 'Person not found';
  if (d.propertyId && !(await db.property.findFirst({ where: { id: d.propertyId, userId }, select: { id: true } }))) return 'Property not found';
  for (const b of [d.bankAccountId, d.autopayFromBankAccountId]) {
    if (b && !(await db.bankAccount.findFirst({ where: { id: b, userId }, select: { id: true } }))) return 'Bank account not found';
  }
  return null;
}
const withPosition = ({ live, ...c }: any) => ({ ...c, position: cardPosition({ ...c, live }) });
const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);
/** "Everyday Checking ••1234", its last four said once when the bank's own name for it ends with them. */
const bankLabel = (b: { name: string; last4: string | null }) => (b.last4 && !b.name.includes(b.last4) ? `${b.name} ••${b.last4}` : b.name);
/** The bank lines a record came from are not made into one again once the owner deletes it. */
const setAside = (ids: (string | null)[]) => {
  const refs = ids.filter((x): x is string => !!x);
  return refs.length ? db.bankLine.updateMany({ where: { plaidTransactionId: { in: refs }, NOT: { notRefs: { has: CARD_OFF } } }, data: { notRefs: { push: CARD_OFF } } }) : Promise.resolve();
};

// GET / — every card with its position, the totals, and payment-source cards not yet set up here.
router.get('/', async (req, res, next) => {
  try {
    const userId = req.dbUserId!;
    const cards = await db.creditCard.findMany({
      // ?member=: one person's cards ('me' is the owner's own), or everyone's.
      where: { userId, ...memberFilter(req.query.member) },
      include: { statements: { orderBy: { closingDate: 'desc' }, take: 13 }, payments: { orderBy: { date: 'desc' }, take: 20 } },
      orderBy: [{ status: 'asc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const rows = (await withLive(cards)).map(withPosition).map(({ statements, payments, ...c }: any) => ({ ...c, statementCount: statements.length }));
    const linked = new Set(cards.map(c => c.bankAccountId).filter(Boolean));
    const unlinked = await db.bankAccount.findMany({
      where: { userId, accountType: 'CREDIT_CARD', isActive: true },
      select: { id: true, name: true, last4: true, bank: true, cardNetwork: true, cardExpiry: true },
    });
    res.json({ cards: rows, summary: portfolio(rows), paymentSourceCards: unlinked.filter(b => !linked.has(b.id)) });
  } catch (err) { next(err); }
});

router.post('/', async (req, res, next) => {
  try {
    const data = CardFields.parse(req.body);
    const bad = await checkRefs(req.dbUserId!, data);
    if (bad) return res.status(404).json({ error: bad });
    res.status(201).json(await db.creditCard.create({ data: { ...(data as any), userId: req.dbUserId! } }));
  } catch (err) { next(err); }
});

// POST /from-bank-account/:bankAccountId — set up a card from its payment-source entry.
router.post('/from-bank-account/:bankAccountId', async (req, res, next) => {
  try {
    const b = await db.bankAccount.findFirst({ where: { id: req.params.bankAccountId, userId: req.dbUserId! } });
    if (!b) return res.status(404).json({ error: 'Not found' });
    const card = await db.creditCard.create({
      data: {
        userId: req.dbUserId!, name: b.name, issuer: b.bank, network: b.cardNetwork, last4: b.last4 && /^\d{4}$/.test(b.last4) ? b.last4 : null,
        expiration: b.cardExpiry && /^\d{2}\/\d{2}$/.test(b.cardExpiry) ? b.cardExpiry : null, bankAccountId: b.id,
      },
    });
    if (b.plaidAccountId) await bringIn(req.dbUserId!, card.id);
    res.status(201).json(card);
  } catch (err) { next(err); }
});

// POST /read-statement — read a statement's pages; match the card by its last four.
router.post('/read-statement', async (req, res, next) => {
  try {
    const { files, noAi } = z.object({ files: z.array(File).min(1).max(20), noAi: z.boolean().optional() }).parse(req.body);
    const result = await readDocument('card_statement', files, req.dbUserId!, { noAi });
    const f = result.fields;
    const card = await findCardFor(req.dbUserId!, { last4: f.last4 ?? null, cardName: f.cardName ?? null, issuer: f.issuer ?? null });
    res.json({ fields: result.fields, cardId: card?.id ?? null, cardName: card?.name ?? null });
  } catch (err: any) {
    if (err?.message) return res.status(422).json({ error: err.message, needsAi: !!err.needsAi });
    next(err);
  }
});

// GET /duplicates — cards that look like one account filed more than once (lib/cardDuplicates).
router.get('/duplicates', async (req, res, next) => {
  try {
    const cards = await db.creditCard.findMany({
      where: { userId: req.dbUserId! },
      select: { id: true, name: true, last4: true, status: true, memberId: true, createdAt: true, statements: { select: { closingDate: true, newBalance: true, fromEmail: true } } },
    });
    const names = new Map(cards.map(c => [c.id, c.name]));
    res.json(duplicateGroups(cards).map(g => ({ ...g, names: g.cardIds.map(id => names.get(id)) })));
  } catch (err) { next(err); }
});

// POST /merge-group { keepId, cardIds } — fold every card of a duplicate group into the one kept.
router.post('/merge-group', async (req, res, next) => {
  try {
    const { keepId, cardIds } = z.object({ keepId: z.string(), cardIds: z.array(z.string()).min(2).max(20) }).parse(req.body);
    let moved = 0;
    for (const id of cardIds.filter(x => x !== keepId)) { const r = await mergeCards(req.dbUserId!, id, keepId); moved += r.statements; }
    // The kept card's cycle and its statements' payments, from what it has now.
    await refreshCardCycle(keepId);
    for (const s of await db.cardStatement.findMany({ where: { cardId: keepId }, select: { id: true } })) await syncStatementPayments(s.id);
    res.json({ keepId, statementsMoved: moved });
  } catch (err: any) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// GET /health — payment history, what the cards cost, the credit snapshot and insights (?member= for one person's cards).
router.get('/health', async (req, res, next) => {
  try { res.json(await creditHealth(req.dbUserId!, memberFilter(req.query.member))); } catch (err) { next(err); }
});

// A calendar month, independent of the latest cycle and the overview's history caps.
// CardPayment already reconciles logged payments with statement lines.
router.get('/monthly-payments', async (req, res, next) => {
  try {
    const month = z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/).parse(req.query.month);
    const start = new Date(month + '-01T00:00:00Z');
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const range = { gte: start, lt: end };
    const cards = await db.creditCard.findMany({
      where: { userId: req.dbUserId!, ...memberFilter(req.query.member) },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true, name: true, last4: true, memberId: true, status: true,
        openedDate: true, closedDate: true,
        statements: { where: { dueDate: range }, orderBy: { dueDate: 'asc' },
          select: { dueDate: true, minimumPayment: true, closingDate: true, fromEmail: true } },
        payments: { where: { date: range }, orderBy: { date: 'asc' },
          select: { date: true, amount: true, pending: true, paidLineId:true, cardLineId:true, postedStatementId:true, confirmation:true } },
      },
    });
    const key=(id:string)=>'card-notice:'+req.dbUserId!+':'+id+':'+month;
    if (!cards.length) { res.json([]); return; }
    const notices = await db.appSetting.findMany({
      where: { key: { in: cards.map(c => key(c.id)) } }, select: { key: true, value: true },
    });
    const byKey = new Map(notices.map(n => [n.key, n.value] as const));
    const receipts = await db.appSetting.findMany({
      where: { key: { startsWith: 'issuer-receipt:' + req.dbUserId! + ':' + month + ':' } },
      select: { value: true },
    });
    const evidence = indexReceipts(receipts.map(r => JSON.parse(r.value)));
    const reconciled=cards.map(c=>{
      const saved = byKey.get(key(c.id));
      const notice = saved === undefined ? null : JSON.parse(saved);
      return {...c,receipts:compareReceipts(c.payments,evidence(c.id, c.last4)),payments:reconcileLines(c.payments),notice:notice?{amount:notice.amount,date:notice.date,due:notice.due}:null};
    });
    res.json(reconciled.filter(c => c.statements.length || c.payments.length ||
      ((!c.openedDate || c.openedDate < end) && (!c.closedDate || c.closedDate >= start))));
  } catch (err) { next(err); }
});

// Import reviewed issuer evidence only. No screenshots, credentials, or full
// card numbers. Re-read live records inside the transaction before writing.
router.post('/reconcile', async (req,res,next)=>{
  try {
    const userId=req.dbUserId!;
    const iso=z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v));
    const params=z.object({
      kind:z.enum(['statement','receipts','payment','notice']),
      date:iso, bankDate:iso.optional(), due:iso.optional(),
      amount:z.number().nonnegative().max(99999999).refine(v=>Math.abs(Math.round(v*100)-v*100)<0.00001),
      balance:z.number().optional(), bank:z.string().regex(/^\d{4}$/).optional(),
      targets:z.array(z.object({id:z.string().min(1),ref:z.string().trim().min(4).max(100)})).min(1).max(8),
      apply:z.boolean().default(false),
    }).parse(req.body);
    const {targets,kind,amount,apply}=params;
    const date=new Date(params.date);
    const bankDate=new Date(params.bankDate??params.date);
    const ids=targets.map(t=>t.id);
    const result=await db.$transaction(async tx=>{
      const cards=await tx.creditCard.findMany({where:{userId,id:{in:ids}},select:{id:true,memberId:true,name:true,last4:true,issuer:true}});
      if(cards.length!==ids.length || new Set(cards.map(c=>c.memberId)).size!==1) return 'Review account selection and ownership.';
      const cardId=ids[0];
      const ref=targets[0].ref;
      if(kind==='statement'||kind==='notice'){
        if(!params.due || targets.length!==1 || params.date>params.due) return 'Check notice and due dates.';
        const dueDate=new Date(params.due);
        const existing=await tx.cardStatement.findFirst({where:{cardId,OR:[{dueDate},{closingDate:date}]}});
        if(existing) return 'Statement or notice already on file. No change.';
        if(kind==='notice'){
          // A remaining amount is not an original minimum.
          const key='card-notice:'+userId+':'+cardId+':'+params.due.slice(0,7);
          const value=JSON.stringify({date:params.date,due:params.due,amount,ref});
          if(await tx.appSetting.findUnique({where:{key}}))return 'Notice already recorded. No change.';
          if(apply) await tx.appSetting.create({data:{key,value}});
          return 'Save remaining amount separately from original minimum.';
        }
        if(params.balance==null)return 'Statement balance required.';
        // A truncated suffix is not evidence by itself. Only move an exact,
        // unedited email with an independently supplied full-card summary.
        const target=cards[0];
        const suffix=target.last4?.length===4 ? target.last4.slice(1) : null;
        if(suffix){
          const candidates=await tx.creditCard.findMany({
            where:{userId,memberId:target.memberId,last4:{endsWith:suffix}},
            select:{id:true,last4:true,name:true,issuer:true},
          });
          const other=candidates.find(c=>c.last4===suffix);
          if(other){
            const dup=await tx.cardStatement.findFirst({where:{cardId:other.id,dueDate}});
            if(dup){
              const words=(s:string)=>s.toLowerCase().replace(/[^a-z0-9]/g,'');
              const brand=words(other.name.replace(/[•·]+\s*\d+$/,''));
              const valid=candidates.length===2 && brand.length>=6 && words(target.name).includes(brand)
                && dup.fromEmail && !dup.ownerEdited && +dup.closingDate===+date
                && dup.minimumPayment!=null && Number(dup.minimumPayment)===amount && Number(dup.newBalance)===params.balance;
              if(!valid || await tx.cardPayment.count({where:{OR:[{statementId:dup.id},{postedStatementId:dup.id}]}})
                || await tx.cardTransaction.count({where:{statementId:dup.id}})) return 'Check abbreviated card record before proceeding.';
              if(apply){
                await tx.cardStatement.update({where:{id:dup.id},data:{cardId}});
                await tx.appSetting.upsert({where:{key:'card-alias:'+userId+':'+other.id},
                  create:{key:'card-alias:'+userId+':'+other.id,value:cardId},update:{value:cardId}});
                await tx.appSetting.create({data:{key:'card-proof:'+dup.id,value:JSON.stringify({ref,previous:other.id,cardId})}});
              }
              return 'Move matching email from '+other.name+' to '+target.name+'. Keep both accounts and use the verified suffix mapping on later imports.';
            }
          }
        }
        if(apply) await tx.appSetting.create({data:{key:"card-evidence:"+userId+":"+cardId+":"+params.due,value:JSON.stringify({ref,date:params.date,amount,balance:params.balance})}});
        if(apply) await tx.cardStatement.create({data:{cardId,closingDate:date,dueDate,fromEmail:true,
          minimumPayment:amount,newBalance:params.balance}});
        return 'Add issuer summary using the statement notice date. A full statement takes precedence.';
      }
      if(amount<=0 || params.date>homeToday())return 'A completed positive payment is required.';
      const already=await tx.cardPayment.findMany({where:{card:{userId},confirmation:{in:targets.map(t=>t.ref)}}});
      if(already.length)return 'Reference already recorded. No change.';
      const from=new Date(+date-7*86400000), to=new Date(+date+8*86400000);
      const near=await tx.cardPayment.findMany({where:{card:{userId},amount,date:{gte:from,lt:to}},orderBy:{id:'asc'}});
      const statementFor=async(id:string)=>(await tx.cardStatement.findFirst({where:{cardId:id,closingDate:{lt:date}},orderBy:{closingDate:'desc'}}))?.id??null;
      if(kind==='payment'){
        if(targets.length!==1 || near.length)return 'A payment of this amount is already near this date. Review before adding.';
        if(apply)await tx.cardPayment.create({data:{cardId,date,amount,confirmation:ref,statementId:await statementFor(cardId),method:'Issuer receipt'}});
        return 'Add one issuer-confirmed payment.';
      }
      if(!params.bank || +bankDate<+date || +bankDate>+date+6*86400000) return 'Check bank date and checking account.';
      const accounts=await tx.bankAccount.findMany({where:{userId,last4:params.bank,accountType:{in:['CHECKING','SAVINGS']}}});
      if(accounts.length!==1)return 'Bank account must be unique.';
      const matches=near.filter(p=>p.fromBankAccountId===accounts[0].id && +p.date===+bankDate);
      const pairs=pairReceipts(matches,targets.map(t=>({cardId:t.id,ref:t.ref})),FROM_BANK);
      if(!pairs || near.some(p=>ids.includes(p.cardId) && !matches.some(m=>m.id===p.id)))return 'Review required. Bank rows, card entries or references do not match one-to-one.';
      const lines=await tx.bankLine.findMany({where:{userId,bankAccountId:accounts[0].id,date:bankDate,pending:false,amount,
        plaidTransactionId:{in:matches.map(p=>p.paidLineId!)}},select:{name:true}});
      if(lines.length!==matches.length)return 'Missing posted bank evidence. No change.';
      if(apply)for(const {receipt,payment} of pairs){
        await tx.cardPayment.update({where:{id:payment.id},data:{
          cardId:receipt.cardId,confirmation:receipt.ref,date,statementId:await statementFor(receipt.cardId),
          notes:[payment.notes,'Issuer receipt matched to equal bank debits on '+params.bankDate+' (group allocation, individual order unknown). Previously '+cards.find(c=>c.id===payment.cardId)?.name].filter(Boolean).join(' · '),
        }});
      }
      return 'Allocate '+pairs.length+' existing bank payments to the selected cards on the issuer date. Keep each bank link. Bank labels: '+lines.map(l=>l.name).join(' / ');
    },{isolationLevel:'Serializable',timeout:15000});
    res.json({result});
  }catch(err){next(err);}
});

// Planning data stays separate from the historical ledger. Include pre-month
// payments and the next close so a payment can only reduce one cycle.
router.get('/payment-plan-data', async (req, res, next) => {
  try {
    const month = z.string().regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/).parse(req.query.month);
    const start = new Date(month + '-01T00:00:00Z');
    const before = new Date(start);
    before.setUTCMonth(before.getUTCMonth() - 3);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 3);
    const range = { gte: before, lt: end };
    const userId = req.dbUserId!;
    const member = memberFilter(req.query.member);
    const [cards, loans, bills, cash] = await Promise.all([
      db.creditCard.findMany({
        where: { userId, ...member },
        select: {
          id: true, introAprEndDate: true, introApr: true,
          statements: { where: { OR: [{ closingDate: range }, { dueDate: range }] },
            orderBy: { closingDate: 'asc' }, select: {
              id: true, fromEmail: true, closingDate: true, dueDate: true, minimumPayment: true,
              interestCharged: true, purchases: true, promotions: true,
            } },
          payments: { where: { date: range }, select: {
            date: true, amount: true, pending: true, statementId: true, postedStatementId: true,
          } },
        },
      }),
      db.loan.findMany({
        where: { userId, isPersonal: true, isActive: true, ...member },
        select: {
          id: true, lender: true, accountLast4: true, utilityAccountId: true, currentBalance: true,
          dueDay: true, firstPaymentDate: true, originationDate: true, maturityDate: true, monthlyPayment: true,
          loanPayments: { where: { OR: [{ date: range }, { periodDate: range }] },
            select: { date: true, periodDate: true, status: true, amount: true, billAmount: true } },
        },
      }),
      db.utilityAccount.findMany({
        where: { property: { userId, status: { not: 'SOLD' } }, isPersonal: true, isActive: true, ...member },
        select: { id: true, providerName: true, statements: { where: { dueDate: range },
          select: { id: true, dueDate: true, amountDue: true, amountPaid: true, paidOverride: true,
            pastDueCarried: true, trueUpDeferred: true, isScheduled: true, paymentPlanAmount: true } },
          payments: { where: { paymentDate: range, status: { in: ['PAID','PARTIAL'] } },
            select: { paymentDate: true, amount: true, statementId: true } } },
      }),
      db.bankAccount.findMany({
        where: { userId, isActive: true, accountType: { in: ['CHECKING','SAVINGS','CASH_POOL'] } },
        select: { id: true, name: true, last4: true, ownerLabel: true,
          balances: { orderBy: { asOfDate: 'desc' }, take: 1, select: { balance: true, asOfDate: true } } },
      }),
    ]);
    res.json({ cards, loans, bills, cash });
  } catch (err) { next(err); }
});

// GET /:id/health — one card's payment history and costs.
router.get('/:id/health', async (req, res, next) => {
  try {
    const h = await oneCardHealth(req.dbUserId!, req.params.id);
    if (!h) return res.status(404).json({ error: 'Card not found' });
    res.json(h);
  } catch (err) { next(err); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const card = await db.creditCard.findFirst({
      where: { id: req.params.id, userId: req.dbUserId! },
      include: {
        statements: { orderBy: { closingDate: 'desc' }, include: { _count: { select: { transactions: true } } } },
        payments: { orderBy: { date: 'desc' } },
      },
    });
    if (!card) return res.status(404).json({ error: 'Card not found' });
    // What each statement's lines are: "2 payments", not "2 transactions".
    const kinds = await db.cardTransaction.groupBy({ by: ['statementId', 'kind'], where: { cardId: card.id, statementId: { not: null } }, _count: { _all: true } });
    const lineKinds = (sid: string) => Object.fromEntries(kinds.filter(k => k.statementId === sid).map(k => [k.kind, k._count._all]));
    const banks = await db.bankAccount.findMany({ where: { userId: req.dbUserId! }, select: { id: true, name: true, last4: true } });
    const bankName = new Map(banks.map(b => [b.id, bankLabel(b)]));
    // Spending by category over the last 12 months, from the transactions.
    const since = new Date(Date.now() - 365 * 86400000);
    const txns = await db.cardTransaction.findMany({ where: { cardId: card.id, date: { gte: since } }, select: { amount: true, category: true, kind: true, date: true } });
    const byCategory: Record<string, number> = {};
    const byMonth: Record<string, number> = {};
    for (const t of txns) {
      if (!['PURCHASE', 'CASH_ADVANCE'].includes(t.kind)) continue;
      const k = t.category || 'Other';
      byCategory[k] = Number(((byCategory[k] ?? 0) + Number(t.amount)).toFixed(2));
      const m = t.date.toISOString().slice(0, 7);
      byMonth[m] = Number(((byMonth[m] ?? 0) + Number(t.amount)).toFixed(2));
    }
    // Its account in Settings → Banking: connected and when the bank last answered, or the connected cards it could be.
    const connected = await db.bankAccount.findMany({
      where: { userId: req.dbUserId!, accountType: 'CREDIT_CARD', isActive: true, plaidAccountId: { not: null }, plaidItem: { isActive: true } },
      select: { id: true, name: true, last4: true, bank: true, plaidItem: { select: { institutionName: true, lastSyncedAt: true } } },
    });
    const mine = connected.find(b => b.id === card.bankAccountId) ?? null;
    const taken = new Set((await db.creditCard.findMany({ where: { userId: req.dbUserId!, bankAccountId: { not: null }, id: { not: card.id } }, select: { bankAccountId: true } })).map(c => c.bankAccountId));
    res.json({
      ...withPosition((await withLive([card]))[0]),
      connection: {
        bank: mine ? mine.plaidItem?.institutionName ?? mine.bank ?? mine.name : null, lastSyncedAt: mine?.plaidItem?.lastSyncedAt ?? null,
        options: mine ? [] : connected.filter(b => !taken.has(b.id)).map(b => ({ id: b.id, name: bankLabel(b), bank: b.plaidItem?.institutionName ?? b.bank })),
      },
      statements: card.statements.map(s => ({ ...s, transactionCount: s._count.transactions, lineKinds: lineKinds(s.id), hasDocument: Array.isArray(s.documents) && (s.documents as any[]).length > 0, documents: undefined })),
      payments: card.payments.map(p => ({ ...p, fromBankAccountName: p.fromBankAccountId ? bankName.get(p.fromBankAccountId) ?? null : null })),
      autopayFromName: card.autopayFromBankAccountId ? bankName.get(card.autopayFromBankAccountId) ?? null : null,
      spending: { byCategory, byMonth },
    });
  } catch (err) { next(err); }
});

router.patch('/:id', async (req, res, next) => {
  try {
    const was = await ownedCard(req.params.id, req.dbUserId!);
    if (!was) return res.status(404).json({ error: 'Card not found' });
    const data: any = CardFields.partial().parse(req.body);
    const bad = await checkRefs(req.dbUserId!, data);
    if (bad) return res.status(404).json({ error: bad });
    // A balance typed in is today's unless a day was given; what is logged after it counts on top (lib/cardBalance.ts).
    if (data.currentBalance !== undefined) {
      const today = homeToday();
      if (data.balanceAsOf && iso(data.balanceAsOf) > today) return res.status(400).json({ error: 'That day has not come yet.' });
      data.balanceAsOf = data.currentBalance == null ? null : new Date(`${data.balanceAsOf ? iso(data.balanceAsOf) : today}T00:00:00Z`);
      data.balanceSetAt = data.currentBalance == null ? null : new Date();
    }
    const saved = await db.creditCard.update({ where: { id: req.params.id }, data });
    // Tied to a connected account: its lines since the last statement come in now.
    if (data.bankAccountId && data.bankAccountId !== was.bankAccountId) await bringIn(req.dbUserId!, saved.id);
    res.json(saved);
  } catch (err) { next(err); }
});

/** The card's lines from the bank since its last statement, then every card brought up to them. */
async function bringIn(userId: string, cardId: string) {
  const st = await db.cardStatement.findFirst({ where: { cardId, fromEmail: false }, orderBy: { closingDate: 'desc' }, select: { closingDate: true } });
  const from = new Date(Math.max(st ? st.closingDate.getTime() - 7 * DAY : 0, Date.now() - 90 * DAY));
  const notes = await refreshBankLines(userId, iso(from)).catch(() => []);
  await syncCardsQuietly(userId);
  return notes;
}

// POST /:id/refresh — a connected card's balance and purchases asked of the bank now (at most every two minutes).
const refreshed = new Map<string, number>();
router.post('/:id/refresh', async (req, res, next) => {
  try {
    const card = await ownedCard(req.params.id, req.dbUserId!);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const account = card.bankAccountId ? await db.bankAccount.findFirst({ where: { id: card.bankAccountId, plaidItem: { isActive: true, userId: req.dbUserId! } }, select: { plaidItem: { select: { id: true, institutionName: true, accessTokenEnc: true, user: { select: { isDemo: true } } } } } }) : null;
    const item = account?.plaidItem;
    if (!item) return res.status(409).json({ error: 'This card is not connected to its bank.' });
    if (item.user.isDemo || Date.now() - (refreshed.get(item.id) ?? 0) < 120_000) { await syncCardsQuietly(req.dbUserId!); return res.json({ ok: true, message: null }); }
    refreshed.set(item.id, Date.now());
    const { syncBalancesForItem } = await import('./plaid');
    const { syncTransactionsForItem } = await import('../services/transactionMatchService');
    try {
      await syncBalancesForItem(item.id, decrypt(item.accessTokenEnc));
      await syncTransactionsForItem(item.id);
    } catch (err: any) {
      const plaid = err?.response?.data;
      return res.json({ ok: false, message: plaid?.error_code === 'ITEM_LOGIN_REQUIRED' ? `${item.institutionName} wants you to sign in again: Settings → Banking.` : plaid?.display_message || `${item.institutionName} did not answer. Try again shortly.` });
    }
    const note = (await bringIn(req.dbUserId!, card.id)).find(n => !n.ok && n.bank === item.institutionName);
    res.json({ ok: !note, message: note?.message ?? null });
  } catch (err) { next(err); }
});

// ── Fetching statements from the card's website (scrapers/portalAgent.ts runCardAgent) ──
// The login is kept encrypted on card_logins; the encrypted fields are never returned.
const LoginFields = z.object({
  username: z.string().trim().min(1).max(200).optional(),
  password: z.string().min(1).max(200).optional(),
  loginUrl: z.string().trim().max(500).nullable().optional(),
  autoFetch: z.boolean().optional(),
});

async function loginState(cardId: string) {
  const [card, l] = await Promise.all([
    db.creditCard.findUnique({ where: { id: cardId }, select: { name: true, issuer: true, loginUrl: true } }),
    db.cardLogin.findUnique({ where: { cardId }, select: { usernameEnc: true, loginUrl: true, autoFetch: true, status: true, progress: true, error: true, startedAt: true, lastRunAt: true, lastFetchedAt: true, mfaPrompt: true, mfaRequestedAt: true } }),
  ]);
  let username: string | null = null;
  try { username = l ? decrypt(l.usernameEnc) : null; } catch { /* unreadable: the owner enters it again */ }
  return {
    hasLogin: !!l, username, loginUrl: l?.loginUrl ?? null, autoFetch: l?.autoFetch ?? true,
    // Where the agent starts: the saved page, else the one the statement prints, else the issuer's site.
    startUrl: card ? cardStartUrl(card, l?.loginUrl) : null,
    fetch: l ? { status: l.status, progress: l.progress, error: l.error, startedAt: l.startedAt, lastRunAt: l.lastRunAt, lastFetchedAt: l.lastFetchedAt, mfaPrompt: l.mfaPrompt, mfaRequestedAt: l.mfaRequestedAt } : null,
  };
}

router.get('/:id/login', async (req, res, next) => {
  try {
    if (!(await ownedCard(req.params.id, req.dbUserId!))) return res.status(404).json({ error: 'Card not found' });
    res.json(await loginState(req.params.id));
  } catch (err) { next(err); }
});

// PUT /:id/login — save the website login (a blank password keeps the saved one).
router.put('/:id/login', async (req, res, next) => {
  try {
    const card = await ownedCard(req.params.id, req.dbUserId!);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const d = LoginFields.parse(req.body);
    const loginUrl = d.loginUrl === undefined ? undefined : d.loginUrl ? asUrl(d.loginUrl) : null;
    if (d.loginUrl && !loginUrl) return res.status(400).json({ error: 'That website address does not look right.' });
    const had = await db.cardLogin.findUnique({ where: { cardId: card.id }, select: { cardId: true } });
    if (!had && (!d.username || !d.password)) return res.status(400).json({ error: 'Enter the username and password for the card\'s website.' });
    const data = {
      ...(d.username ? { usernameEnc: encrypt(d.username) } : {}),
      ...(d.password ? { passwordEnc: encrypt(d.password) } : {}),
      ...(loginUrl !== undefined ? { loginUrl } : {}),
      ...(d.autoFetch !== undefined ? { autoFetch: d.autoFetch } : {}),
      // A new login is tried afresh: no back-off carried over from the old one.
      ...(d.username || d.password ? { misses: 0, error: null } : {}),
    };
    if (had) await db.cardLogin.update({ where: { cardId: card.id }, data });
    else await db.cardLogin.create({ data: { cardId: card.id, userId: req.dbUserId!, usernameEnc: encrypt(d.username!), passwordEnc: encrypt(d.password!), loginUrl: loginUrl ?? null, autoFetch: d.autoFetch ?? true } });
    res.json(await loginState(card.id));
  } catch (err) {
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Check the username, password and website.' });
    next(err);
  }
});

router.delete('/:id/login', async (req, res, next) => {
  try {
    if (!(await ownedCard(req.params.id, req.dbUserId!))) return res.status(404).json({ error: 'Card not found' });
    await db.cardLogin.deleteMany({ where: { cardId: req.params.id } });
    await db.portalSession.deleteMany({ where: { utilityAccountId: `card:${req.params.id}` } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /:id/fetch — fetch the new statements now (the owner is watching: a code can be typed here).
router.post('/:id/fetch', async (req, res, next) => {
  try {
    if (!(await ownedCard(req.params.id, req.dbUserId!))) return res.status(404).json({ error: 'Card not found' });
    const l = await db.cardLogin.findUnique({ where: { cardId: req.params.id }, select: { status: true, startedAt: true } });
    if (!l) return res.status(400).json({ error: 'Add the card website\'s login first.' });
    if (l.status === 'PENDING' && l.startedAt && Date.now() - l.startedAt.getTime() < 30 * 60_000) return res.status(409).json({ error: 'A fetch is already running for this card.' });
    await db.cardLogin.update({ where: { cardId: req.params.id }, data: { status: 'PENDING', progress: 'Waiting for the browser', error: null, startedAt: new Date(), mfaPrompt: null, mfaRequestedAt: null, mfaCodeEnc: null } });
    await scrapeQueue.add('scrape', { utilityAccountId: '', cardId: req.params.id, manual: true }, { jobId: `card-manual-${req.params.id}-${Date.now()}`, attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } });
    res.status(202).json(await loginState(req.params.id));
  } catch (err) { next(err); }
});

// POST /:id/fetch/code { code } — the code the website sent (or "done" after a step the owner did in their Chrome).
router.post('/:id/fetch/code', async (req, res, next) => {
  try {
    const code = String(req.body?.code ?? '').trim();
    if (!/^[A-Za-z0-9-]{3,12}$/.test(code)) return res.status(400).json({ error: 'Enter the code the card\'s website sent.' });
    if (!(await ownedCard(req.params.id, req.dbUserId!))) return res.status(404).json({ error: 'Card not found' });
    const l = await db.cardLogin.findUnique({ where: { cardId: req.params.id }, select: { mfaPrompt: true } });
    if (!l?.mfaPrompt) return res.status(409).json({ error: 'Nothing is waiting for a code on this card.' });
    await submitCardCode(req.params.id, code);
    res.status(204).send();
  } catch (err) { next(err); }
});

router.post('/:id/fetch/cancel', async (req, res, next) => {
  try {
    if (!(await ownedCard(req.params.id, req.dbUserId!))) return res.status(404).json({ error: 'Card not found' });
    await db.cardLogin.updateMany({ where: { cardId: req.params.id, status: 'PENDING' }, data: { status: 'CANCELLED', progress: null, error: 'Cancelled by you.', mfaPrompt: null, mfaRequestedAt: null, mfaCodeEnc: null } });
    res.json(await loginState(req.params.id));
  } catch (err) { next(err); }
});

// POST /:id/merge { intoId } — this card is the same account as another (a
// statement with no last four filed as a new card): everything moves there
// and this one goes (services/cardIntake.ts mergeCards).
router.post('/:id/merge', async (req, res, next) => {
  try {
    const { intoId } = z.object({ intoId: z.string() }).parse(req.body);
    res.json(await mergeCards(req.dbUserId!, req.params.id, intoId));
  } catch (err: any) {
    if (err?.status === 404) return res.status(404).json({ error: err.message });
    if (err instanceof z.ZodError) return res.status(400).json({ error: 'Choose the card to merge into.' });
    next(err);
  }
});

router.delete('/:id', async (req, res, next) => {
  try {
    if (!(await ownedCard(req.params.id, req.dbUserId!))) return res.status(404).json({ error: 'Card not found' });
    await db.creditCard.delete({ where: { id: req.params.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// A line backfill reconciles its own payments before responding. Coalesce the
// best-effort bank sweep per owner so concurrent statement imports do not
// repeatedly scan years of bank activity. Always include the earliest date.
const backfills = new Map<string, { from: number; timer?: NodeJS.Timeout; running: boolean }>();
function queueBankSweep(user: string, from: number) {
  const work = backfills.get(user) ?? { from, running: false, timer: undefined };
  backfills.set(user, work);
  work.from = Math.min(work.from, from);
  if (work.running || work.timer) return;
  work.timer = setTimeout(async () => {
    work.running = true;
    work.timer = undefined;
    const since = new Date(work.from);
    work.from = Infinity;
    try {
      await syncCardsQuietly(user, { from: since });
    } finally {
      work.running = false;
      if (Number.isFinite(work.from)) queueBankSweep(user, work.from);
      else backfills.delete(user);
    }
  }, 15000);
}

// POST /:id/statements — save a statement (and its transactions), newest one updates the card's terms.
router.post('/:id/statements', async (req, res, next) => {
  try {
    const card = await ownedCard(req.params.id, req.dbUserId!);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const body = z.object({
      statement: StatementFields,
      transactions: z.array(TxnFields).max(2000).optional(),
      terms: z.record(z.any()).optional(),
      files: z.array(File).max(20).optional(),
    }).parse(req.body);
    const s = body.statement;
    const documents: { key: string; name: string }[] = [];
    for (const f of body.files ?? []) {
      const key = `${req.dbUserId}/credit-cards/${card.id}/${s.closingDate.toISOString().slice(0, 10)}_${sanitize(f.name)}`;
      await uploadDocument(key, Buffer.from(f.data, 'base64'));
      documents.push({ key, name: f.name });
    }
    const statement = await db.cardStatement.upsert({
      where: { cardId_closingDate: { cardId: card.id, closingDate: s.closingDate } },
      create: { ...(s as any), cardId: card.id, documents: documents.length ? documents : undefined },
      update: { ...(s as any), ownerEdited: false, ...(documents.length ? { documents } : {}) },
    });

    // Transactions: a line already there stays with what the owner said of it, and one they typed in is the statement's.
    const added = body.transactions?.length
      ? await saveStatementLines(statement.id, body.transactions.map(t => ({ ...t, kind: t.kind ?? (t.amount < 0 ? 'CREDIT' : 'PURCHASE') })))
      : 0;

    // The newest statement sets the card's terms; an older one only fills blanks.
    const newest = await db.cardStatement.findFirst({ where: { cardId: card.id }, orderBy: { closingDate: 'desc' }, select: { id: true } });
    const isNewest = newest?.id === statement.id;
    const t = body.terms ?? {};
    const pick = (k: string, v: unknown) => (v == null ? {} : isNewest || (card as any)[k] == null ? { [k]: v } : {});
    const update: Record<string, unknown> = {
      ...pick('creditLimit', s.creditLimit), ...pick('purchaseApr', s.purchaseApr), ...pick('cashAdvanceApr', s.cashAdvanceApr),
      ...pick('rewardsBalance', s.rewardsBalance), ...pick('cashAdvanceLimit', t.cashAdvanceLimit), ...pick('balanceTransferApr', t.balanceTransferApr),
      ...pick('penaltyApr', t.penaltyApr), ...pick('introApr', t.introApr), ...pick('introAprType', t.introAprType),
      ...pick('introAprEndDate', t.introAprEndDate ? new Date(t.introAprEndDate) : null), ...pick('rewardsProgram', t.rewardsProgram), ...pick('rewardsType', t.rewardsType),
      ...pick('issuer', t.issuer), ...pick('network', t.network), ...pick('cardholderName', t.cardholderName),
      ...pick('lateFee', t.lateFee), ...pick('annualFee', t.annualFee), ...pick('foreignTransactionFee', t.foreignTransactionFee),
      ...pick('balanceTransferFee', t.balanceTransferFee), ...pick('cashAdvanceFee', t.cashAdvanceFee), ...pick('phone', t.phone), ...pick('loginUrl', t.loginUrl),
      ...(card.last4 == null && t.last4 ? { last4: t.last4 } : {}),
      ...(Array.isArray(t.authorizedUsers) && t.authorizedUsers.length && !card.authorizedUsers ? { authorizedUsers: t.authorizedUsers } : {}),
    };
    // A statement newer than the balance typed in supersedes it.
    if (isNewest && card.balanceAsOf && card.balanceAsOf < s.closingDate) { update.currentBalance = null; update.balanceAsOf = null; update.balanceSetAt = null; }
    if (Object.keys(update).length) await db.creditCard.update({ where: { id: card.id }, data: update as any });
    await refreshCardCycle(card.id);
    // Its payment lines and the payments logged: one payment each, not two.
    const paid = await syncStatementPayments(statement.id);
    // And the accounts those payments came from, by the bank's lines around them.
    const since = s.closingDate.getTime() - 45 * DAY;
    const linesOnly = body.transactions?.length && !body.files?.length && !body.terms &&
      Object.keys(s).every(k => k === 'closingDate' || k === 'newBalance');
    if (linesOnly) queueBankSweep(req.dbUserId!, since);
    else await syncCardsQuietly(req.dbUserId!, { from: new Date(since) });

    res.status(201).json({ statement, transactionsAdded: added, paymentsLinked: paid.linked, paymentsAdded: paid.created });
  } catch (err) { next(err); }
});

// PATCH /statements/:sid — a figure or a date the statement was read wrong for, put right; reading it again leaves it.
router.patch('/statements/:sid', async (req, res, next) => {
  try {
    const st = await db.cardStatement.findFirst({ where: { id: req.params.sid, card: { userId: req.dbUserId! } } });
    if (!st) return res.status(404).json({ error: 'Not found' });
    const data: any = StatementFields.partial().parse(req.body);
    if (data.closingDate && data.closingDate.getTime() !== st.closingDate.getTime()
      && await db.cardStatement.findFirst({ where: { cardId: st.cardId, closingDate: data.closingDate, NOT: { id: st.id } }, select: { id: true } })) return res.status(409).json({ error: 'Another statement on this card closed that day.' });
    const saved = await db.cardStatement.update({ where: { id: st.id }, data: { ...data, ownerEdited: true } });
    await refreshCardCycle(st.cardId);
    res.json({ ...saved, documents: undefined });
  } catch (err) { next(err); }
});

router.delete('/statements/:sid', async (req, res, next) => {
  try {
    const s = await db.cardStatement.findFirst({ where: { id: req.params.sid, card: { userId: req.dbUserId! } } });
    if (!s) return res.status(404).json({ error: 'Not found' });
    // Lines read from it go; ones the owner typed or changed, and the card's own account shows, stay on the card.
    await db.cardTransaction.deleteMany({ where: { statementId: s.id, expenseId: null, ownerEdited: false, printedKey: null, cardLineId: null } });
    // Payments read from it go with it; ones the owner logged stay, unlinked.
    await db.cardPayment.deleteMany({ where: { postedStatementId: s.id, method: ON_STATEMENT } });
    await db.cardPayment.updateMany({ where: { postedStatementId: s.id }, data: { postedStatementId: null } });
    await db.cardStatement.delete({ where: { id: s.id } });
    await refreshCardCycle(s.cardId);
    await syncCardsQuietly(req.dbUserId!, { from: new Date(s.closingDate.getTime() - 45 * DAY) });
    res.status(204).send();
  } catch (err) { next(err); }
});

router.get('/statements/:sid/document/:n', async (req, res, next) => {
  try {
    const s = await db.cardStatement.findFirst({ where: { id: req.params.sid, card: { userId: req.dbUserId! } } });
    const doc = ((s?.documents as any[]) ?? [])[Number(req.params.n)];
    if (!s || !doc) return res.status(404).json({ error: 'Not found' });
    res.json({ url: await getSignedDocumentUrl(doc.key), name: doc.name });
  } catch (err) { next(err); }
});

// ── Transactions ────────────────────────────────────────────────────────────
router.get('/:id/transactions', async (req, res, next) => {
  try {
    const card = await ownedCard(req.params.id, req.dbUserId!);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const { from, to, q, category, statementId, kind } = req.query as Record<string, string | undefined>;
    const rows = await db.cardTransaction.findMany({
      where: {
        cardId: card.id,
        // 'none': since the last statement, or never listed by one.
        ...(statementId ? { statementId: statementId === 'none' ? null : statementId } : {}),
        ...(category ? { category } : {}),
        ...(kind ? { kind } : {}),
        ...(from || to ? { date: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lte: new Date(to) } : {}) } } : {}),
        ...(q ? { OR: [{ description: { contains: q, mode: 'insensitive' } }, { merchant: { contains: q, mode: 'insensitive' } }] } : {}),
      },
      orderBy: { date: 'desc' },
      take: 1000,
    });
    res.json(rows);
  } catch (err) { next(err); }
});

router.post('/:id/transactions', async (req, res, next) => {
  try {
    const card = await ownedCard(req.params.id, req.dbUserId!);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const t = TxnFields.parse(req.body);
    res.status(201).json(await db.cardTransaction.create({
      data: { cardId: card.id, date: new Date(t.date), postDate: t.postDate ? new Date(t.postDate) : null, description: t.description, merchant: t.merchant ?? null,
        amount: t.amount, kind: t.kind ?? (t.amount < 0 ? 'CREDIT' : 'PURCHASE'), category: t.category ?? null, cardholder: t.cardholder ?? null, isBusiness: card.isBusiness },
    }));
  } catch (err) { next(err); }
});

router.patch('/transactions/:tid', async (req, res, next) => {
  try {
    const t = await db.cardTransaction.findFirst({ where: { id: req.params.tid, card: { userId: req.dbUserId! } } });
    if (!t) return res.status(404).json({ error: 'Not found' });
    const body = TxnFields.partial().extend({ isBusiness: z.boolean().optional(), propertyId: z.string().nullable().optional(), notes: z.string().nullable().optional() }).parse(req.body);
    const { date, postDate, ...rest } = body;
    const data: any = { ...rest, ...(date ? { date: new Date(date) } : {}), ...(postDate !== undefined ? { postDate: postDate ? new Date(postDate) : null } : {}) };
    // What the line said itself changed: kept through a re-read of its statement and the bank's next word on it.
    const same = (k: 'amount' | 'description' | 'kind') => data[k] === undefined || (k === 'amount' ? Number(t.amount) === data.amount : t[k] === data[k]);
    if (!same('amount') || !same('description') || !same('kind') || (data.date && data.date.getTime() !== t.date.getTime())) {
      data.ownerEdited = true;
      if (t.statementId && !t.printedKey) data.printedKey = lineKey(t);
    }
    if (data.propertyId && !(await db.property.findFirst({ where: { id: data.propertyId, userId: req.dbUserId! }, select: { id: true } }))) return res.status(404).json({ error: 'Property not found' });
    res.json(await db.cardTransaction.update({ where: { id: t.id }, data }));
  } catch (err) { next(err); }
});

router.delete('/transactions/:tid', async (req, res, next) => {
  try {
    const t = await db.cardTransaction.findFirst({ where: { id: req.params.tid, card: { userId: req.dbUserId! } } });
    if (!t) return res.status(404).json({ error: 'Not found' });
    await setAside([t.cardLineId]);
    await db.cardTransaction.delete({ where: { id: t.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

// POST /transactions/:tid/expense — a charge that was for a property becomes that property's expense.
router.post('/transactions/:tid/expense', async (req, res, next) => {
  try {
    const t = await db.cardTransaction.findFirst({ where: { id: req.params.tid, card: { userId: req.dbUserId! } }, include: { card: { select: { name: true, last4: true } } } });
    if (!t) return res.status(404).json({ error: 'Not found' });
    if (t.expenseId) return res.status(409).json({ error: 'Already recorded as an expense' });
    const body = z.object({ propertyId: z.string(), category: z.string() }).parse(req.body);
    if (!(await db.property.findFirst({ where: { id: body.propertyId, userId: req.dbUserId! }, select: { id: true } }))) return res.status(404).json({ error: 'Property not found' });
    const expense = await db.expense.create({
      data: {
        userId: req.dbUserId!, propertyId: body.propertyId, category: body.category as any, amount: Math.abs(Number(t.amount)), date: t.date,
        vendor: t.merchant ?? t.description.slice(0, 80),
        description: `${t.description} — paid with ${t.card.name}${t.card.last4 ? ` ••${t.card.last4}` : ''}`,
      },
    });
    await db.cardTransaction.update({ where: { id: t.id }, data: { expenseId: expense.id, propertyId: body.propertyId, isBusiness: true } });
    res.status(201).json(expense);
  } catch (err) { next(err); }
});

// ── Payments ────────────────────────────────────────────────────────────────
router.post('/:id/payments', async (req, res, next) => {
  try {
    const card = await ownedCard(req.params.id, req.dbUserId!);
    if (!card) return res.status(404).json({ error: 'Card not found' });
    const p = z.object({ date: z.string(), amount: z.number().positive(), fromBankAccountId: z.string().nullable().optional(), confirmation: z.string().nullable().optional(), method: z.string().nullable().optional(), notes: z.string().nullable().optional() }).parse(req.body);
    const bad = await checkRefs(req.dbUserId!, { bankAccountId: p.fromBankAccountId });
    if (bad) return res.status(404).json({ error: bad });
    const date = new Date(p.date);
    // A payment pays the newest statement that closed before it.
    const statement = await db.cardStatement.findFirst({ where: { cardId: card.id, closingDate: { lt: date } }, orderBy: { closingDate: 'desc' }, select: { id: true } });
    // Already on a statement (read from it before it was logged): fill that one in rather than log it twice.
    const listed = await statementPaymentFor(card.id, date, p.amount, p.confirmation);
    if (listed) {
      const merged = await db.cardPayment.update({
        where: { id: listed.id },
        data: { fromBankAccountId: p.fromBankAccountId ?? listed.fromBankAccountId, confirmation: p.confirmation ?? listed.confirmation, method: p.method ?? null, notes: p.notes ?? listed.notes },
      });
      return res.status(200).json({ ...merged, alreadyOnStatement: true });
    }
    res.status(201).json(await db.cardPayment.create({ data: { ...p, date, cardId: card.id, statementId: statement?.id ?? null } }));
  } catch (err) { next(err); }
});

// PATCH /payments/:pid — any of a payment's details. One read from a statement or seen at a bank becomes the owner's, and
// keeps what the statement prints for it, so reading the statement again finds it instead of adding it back.
router.patch('/payments/:pid', async (req, res, next) => {
  try {
    const p = await db.cardPayment.findFirst({ where: { id: req.params.pid, card: { userId: req.dbUserId! } } });
    if (!p) return res.status(404).json({ error: 'Not found' });
    const b = z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}/).optional(), amount: z.number().refine(n => n !== 0, 'An amount is needed').optional(), fromBankAccountId: z.string().nullable().optional(),
      confirmation: z.string().max(120).nullable().optional(), method: z.string().max(40).nullable().optional(), notes: z.string().max(1000).nullable().optional(),
    }).parse(req.body);
    const bad = await checkRefs(req.dbUserId!, { bankAccountId: b.fromBankAccountId });
    if (bad) return res.status(404).json({ error: bad });
    const date = b.date ? new Date(b.date.slice(0, 10)) : p.date, amount = b.amount ?? Number(p.amount);
    const moved = date.getTime() !== p.date.getTime() || amount !== Number(p.amount);
    const saved = await db.cardPayment.update({
      where: { id: p.id },
      data: {
        ...b, date, amount,
        ...(b.method === undefined && p.method && SEEN.includes(p.method) ? { method: null } : {}),
        ...(moved && p.postedStatementId && p.printedAmount == null ? { printedDate: p.date, printedAmount: p.amount } : {}),
        ...(date.getTime() !== p.date.getTime() ? { statementId: await statementBefore(p.cardId, date) } : {}),
      },
    });
    res.json(saved);
  } catch (err) { next(err); }
});

router.delete('/payments/:pid', async (req, res, next) => {
  try {
    const p = await db.cardPayment.findFirst({ where: { id: req.params.pid, card: { userId: req.dbUserId! } } });
    if (!p) return res.status(404).json({ error: 'Not found' });
    await setAside([p.cardLineId, p.paidLineId]);
    await db.cardPayment.delete({ where: { id: p.id } });
    res.status(204).send();
  } catch (err) { next(err); }
});

export default router;
