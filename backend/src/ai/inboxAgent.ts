import { readReceipt } from '../lib/cardReconcile';
/**
 * The inbox agent. Every night (and on "Sync now") it reads each Gmail
 * mailbox the owner connected — bills go to more than one address — and
 * files what it finds the same way a Drive import does:
 *
 *  - a PDF attached to an email is read by Claude, matched to its utility
 *    account by account number and address, and filed when the match is
 *    confident, or staged for review in Import Bills when it is not;
 *  - an e-bill with no attachment ("Your bill is ready — $142.18 due Oct 5")
 *    is printed to a PDF from the email itself and goes through the same path;
 *  - anything else is noted and left alone.
 *
 * A property manager's statement (Finances → Income → Manager statements) is
 * read as one, not as a bill, and saved as a draft for the owner to review.
 *
 * Each message is handled once (InboxMessage), so re-running never double
 * files or double bills. Payment confirmations are recorded, not filed.
 */
import { checkBudget, withAiContext } from './meter';
import { providerForEmail, findProvider } from '../lib/providerDirectory';
import { scrapeQueue } from '../workers/queues';
import { cardStartUrl } from '../lib/cardIssuerSites';
import { google, gmail_v1 } from 'googleapis';
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { intakeBill, type ReviewItem } from '../services/documentIntake';
import { parseP2PEmail, recordP2PEmail } from '../services/p2pPaymentEmails';
import { parseOutgoingP2P, recordOutgoingP2P } from '../services/outgoingP2PEmails';
import { parseLenderPaymentEmail, recordLenderPayment } from '../services/lenderPaymentEmails';
import { parseReturnedDepositEmail } from '../lib/returnedItem';
import { recordReturnedEmail } from '../services/bouncedRent';
import { parseWithdrawalEmail, recordWithdrawal, parseTopUpEmail, recordTopUp } from '../services/walletEmails';
import { intakeManagerStatement, isManagerStatementPdf, managerForSender } from '../services/managerStatementEmail';

import pdfParse from '../lib/pdfParse';

// How far back a newly connected mailbox is read, and how many documents
// Claude reads per run. Kept small: every document is a paid read, and a
// 60-day first read of two inboxes ran through a lot of credits. The rest of
// a backlog is read on later runs. Both can be raised with env vars.
const FIRST_RUN_DAYS = Number(process.env.INBOX_FIRST_RUN_DAYS) || 3;
// Listing is free (no Claude reads); large enough that a month's backfill
// reaches its oldest mail.
const MAX_MESSAGES_PER_MAILBOX = 1000;
const MAX_DOCUMENTS_PER_RUN = Number(process.env.INBOX_MAX_DOCUMENTS_PER_RUN) || 25;

const BILL_SUBJECT = /\b(bill|statement|invoice|payment (is )?due|amount due|balance due|past due|premium|renewal|notice|e-?bill|autopay|tax|cancell?ation|disconnect)/i;
// A servicer's payment confirmation (lenderPaymentEmails.ts), as Gmail searches for it.
/** A bank's email that a check the owner deposited came back (services/bouncedRent.ts). */
const RETURNED_SUBJECTS = '"deposited item" OR "returned item" OR "returned deposit" OR "deposit returned" OR "returned check" OR "check returned" OR "item returned" OR "deposited check"';
const RETURNED_SUBJECT = /deposited (?:item|check)|returned (?:deposited )?(?:item|deposit|check)|deposit(?:ed)? (?:item )?returned|check returned|item returned/i;
const LENDER_PAID_SUBJECTS = '"payment confirmation" OR "payment received" OR "thank you for your payment" OR "payment scheduled" OR "payment processed" OR "payment successful" OR "received your payment" OR "payment submitted" OR "payment posted"';
const PAYMENT_CONFIRMATION = /thank you for (your )?payment|payment (received|confirmation|processed|successful)|we received your payment|receipt for your payment|your receipt from|^receipt\b/i;
// "Your bill is ready / available / posted", "New bill notification": the bill
// is on the provider's site and the email carries no amount. Nothing to read,
// but worth showing, since that bill is not in Sollux until it is fetched.
const BILL_POSTED = /\bnew (bill|statement|invoice)|\b(bill|e-?statement|statement|invoice)s?\b[^.!?\n]{0,40}?\b(ready|available|posted|here)\b|(view|pay) your bill online/i;
// "Balance $394.40", "account# XXXXX8765" (T-Mobile) and "AutoPay is scheduled"
// are bill wording too; without them T-Mobile's bill email was skipped.
const BILL_WORDS = /amount due|total due|balance due|new balance|\bbalance\b|statement date|billing period|service period|billing cycle|due date|invoice|premium|past due|minimum payment|autopay is scheduled|account\s*(number|no|#)/i;
const MONEY = /\$\s?\d[\d,]*\.\d{2}/;
// A shut-off, interruption, suspension or past-due notice. Often a short email
// whose amount is in a picture ("Attention required. Service interruption
// notice." from WM), so it is read even with no amount in its text.
const SERVICE_NOTICE = /service (interruption|suspension|disconnection|termination)|interrupt(ion)? (of )?service|disconnect|shut[\s-]?off|suspen(d|sion)|past[\s-]?due|delinquen|final notice|termination notice|collection(s)? (activity|notice)|cancell?ation notice|notice of (cancell?ation|non-?renewal)/i;
const SERVICE_NOTICE_BODY = /service (interruption|suspension|disconnection|termination)|(will be|has been|may have already been) (interrupted|disconnected|shut off|suspended)|shut[\s-]?off notice|disconnection notice|final notice/i;
// Money received through Zelle, Venmo, Cash App, PayPal or Apple Cash: rent, read without Claude.
const P2P_HINT = /zelle|venmo|cash ?app|paypal|apple cash|sent you|paid you|received money|got money|been paid|you sent|you paid/i;
const P2P_SENDER = /@(\w+\.)*(venmo\.com|cash\.app|square\.com|squareup\.com)\b/i;
// Money leaving a payment app for a bank: recorded as a transfer out of that wallet (services/walletEmails).
const WITHDRAW_HINT = /transfer|withdr[ae]w|cash(ed)? out|deposit(ed)? to your bank|\badded\b|add (cash|money|funds)|top ?up/i;
const WALLET_SENDER = /@(\w+\.)*(venmo\.com|cash\.app|square\.com|squareup\.com|paypal\.com|apple\.com)\b/i;

export interface InboxRunSummary {
  mailboxes: number; read: number; filed: number; review: number; applied: number; skipped: number; errors: string[]; jobId: string | null;
}

export function oauthFor(token: { id: string; accessToken: string; refreshToken: string; expiresAt: Date }) {
  const client = new google.auth.OAuth2(process.env.GMAIL_CLIENT_ID, process.env.GMAIL_CLIENT_SECRET, process.env.GMAIL_REDIRECT_URI);
  client.setCredentials({ access_token: token.accessToken, refresh_token: token.refreshToken, expiry_date: token.expiresAt.getTime() });
  // Keep the refreshed token so the next run does not start from an expired one.
  client.on('tokens', t => {
    db.gmailToken.update({
      where: { id: token.id },
      data: { ...(t.access_token ? { accessToken: t.access_token } : {}), ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}), ...(t.expiry_date ? { expiresAt: new Date(t.expiry_date) } : {}) },
    }).catch(() => {});
  });
  return client;
}

type Part = gmail_v1.Schema$MessagePart;
export function walk(part: Part | undefined, out: Part[] = []): Part[] {
  if (!part) return out;
  out.push(part);
  for (const p of part.parts ?? []) walk(p, out);
  return out;
}
export const header = (m: gmail_v1.Schema$Message, name: string) => m.payload?.headers?.find(h => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
export const decode = (data?: string | null) => (data ? Buffer.from(data, 'base64url') : Buffer.alloc(0));

export function htmlToText(html: string): string {
  return html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#36;|&dollar;/g, '$').replace(/[ \t]+/g, ' ').trim();
}

/** Whether an email with no attachment is itself a bill worth reading. */
export function isBillEmail(subject: string, body: string): boolean {
  if (PAYMENT_CONFIRMATION.test(subject)) return false;
  if (isServiceNoticeEmail(subject, body)) return true;
  return BILL_SUBJECT.test(subject) && MONEY.test(body) && BILL_WORDS.test(body);
}
/** A shut-off / interruption / past-due notice, with or without an amount in its text. */
export function isServiceNoticeEmail(subject: string, body: string): boolean {
  // In the body only the strong words count: nearly every bill prints "past due".
  return SERVICE_NOTICE.test(subject) || (BILL_SUBJECT.test(subject) && SERVICE_NOTICE_BODY.test(body.slice(0, 4000)));
}
/** Whether an attached PDF is a bill, judged from its text before paying for a read. */
export function looksLikeBill(text: string): boolean {
  return BILL_WORDS.test(text) && MONEY.test(text);
}

// One browser for the whole run, opened only if an e-bill needs printing.
let browserP: Promise<import('playwright').Browser> | null = null;
async function printToPdf(html: string): Promise<Buffer> {
  if (!browserP) browserP = import('playwright').then(pw => pw.chromium.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] }));
  const browser = await browserP;
  const page = await browser.newPage();
  try {
    // Nothing leaves the machine: tracking pixels and remote images are blocked.
    await page.route('**/*', r => (r.request().url().startsWith('data:') ? r.continue() : r.abort()));
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });
    return Buffer.from(await page.pdf({ format: 'Letter', printBackground: true, margin: { top: '0.4in', bottom: '0.4in', left: '0.4in', right: '0.4in' } }));
  } finally { await page.close().catch(() => {}); }
}
/**
 * The same e-bill as a plain PDF, made without a browser. Used when
 * Chromium cannot start (it was missing on Render, and every email without
 * an attachment failed). The layout is lost but the words and figures that
 * bill readers need are all there.
 */
export async function textToPdf(text: string): Promise<Buffer> {
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const doc = await PDFDocument.create();
  // Marks it as a printout of an email, not a statement (emailPrintouts.ts).
  doc.setSubject('Sollux email printout');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const size = 10, lineH = 13, margin = 40, width = 612 - margin * 2;
  // The standard font covers Latin-1 only; anything else becomes a space.
  const clean = text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/[^\x09\x0A\x20-\x7E\xA0-\xFF]/g, ' ');
  const lines: string[] = [];
  for (const raw of clean.split('\n')) {
    let line = '';
    for (const word of raw.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) > width && line) { lines.push(line); line = word; } else line = next;
    }
    lines.push(line);
  }
  let page = doc.addPage([612, 792]);
  let y = 792 - margin;
  for (const line of lines) {
    if (y < margin) { page = doc.addPage([612, 792]); y = 792 - margin; }
    if (line) page.drawText(line, { x: margin, y, size, font });
    y -= lineH;
  }
  return Buffer.from(await doc.save());
}

async function closeBrowser() {
  if (!browserP) return;
  const b = browserP; browserP = null;
  await (await b).close().catch(() => {});
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Read the rest of a mailbox's backlog in a few minutes: one more round for
 * this mailbox, unless one is already waiting or the month's AI budget is
 * used up (then it carries on with the nightly run).
 */
async function continueLater(userId: string, tokenId: string): Promise<void> {
  try {
    if (!(await checkBudget('inbox backlog').then(() => true, () => false))) return;
    const { gmailQueue } = await import('../workers/queues');
    const waiting = await gmailQueue.getDelayed();
    if (waiting.some(j => j.data?.tokenId === tokenId)) return;
    await gmailQueue.add('parse', { userId, tokenId }, { delay: 3 * 60_000, attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 20 } });
  } catch (err) {
    console.warn('[InboxAgent] could not queue the rest of the backlog:', err instanceof Error ? err.message : err);
  }
}

// Payment emails are read without Claude, so they can go back further than
// bills: on its first run after this was added, each mailbox is searched for
// Zelle / Venmo / Cash App payments over this many days. A mailbox read
// only from the day it was connected missed the rent paid before then.
const PAYMENT_HISTORY_DAYS = 30;
const paymentHistoryKey = (tokenId: string) => `p2p-history:${tokenId}`;

/** Reads a mailbox's payment emails back PAYMENT_HISTORY_DAYS, once. */
async function readPaymentHistory(userId: string, token: { id: string }, gmail: gmail_v1.Gmail, sum: InboxRunSummary) {
  if (await db.appSetting.findUnique({ where: { key: paymentHistoryKey(token.id) } })) return;
  const since = Math.floor((Date.now() - PAYMENT_HISTORY_DAYS * 86400000) / 1000);
  const q = `after:${since} -category:promotions -category:social (subject:(zelle OR venmo OR "cash app" OR "apple cash" OR "sent you" OR "paid you" OR "received money" OR "got money" OR "been paid" OR "you sent" OR "you paid") OR from:(venmo.com OR cash.app OR square.com))`;
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken });
    for (const m of list.data.messages ?? []) if (m.id) ids.push(m.id);
    pageToken = list.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < 600);
  const done = new Set((await db.inboxMessage.findMany({
    where: { gmailTokenId: token.id, messageId: { in: ids }, outcome: 'payment' }, select: { messageId: true },
  })).map(m => m.messageId));
  for (const messageId of ids.filter(id => !done.has(id)).reverse()) {
    try {
      const msg = (await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' })).data;
      const subject = header(msg, 'Subject'), from = header(msg, 'From');
      if (!P2P_HINT.test(subject) && !P2P_SENDER.test(from)) continue;
      const rfcMessageId = header(msg, 'Message-ID').slice(0, 300) || null;
      const receivedAt = msg.internalDate ? new Date(Number(msg.internalDate)) : null;
      const parts = walk(msg.payload);
      const textOf = async (mime: string) => {
        const out: string[] = [];
        for (const part of parts.filter(x => x.mimeType === mime)) {
          if (part.body?.data) out.push(decode(part.body.data).toString('utf8'));
          else if (part.body?.attachmentId) {
            const att = await gmail.users.messages.attachments.get({ userId: 'me', messageId, id: part.body.attachmentId });
            out.push(decode(att.data.data).toString('utf8'));
          }
        }
        return out.join('\n');
      };
      const html = await textOf('text/html');
      const bodyText = html ? htmlToText(html) : await textOf('text/plain');
      const p2p = parseP2PEmail(from, subject, bodyText, receivedAt);
      // Money the owner sent (a private lender paid by Zelle): a loan payment when it surely is one.
      const sent = p2p ? null : parseOutgoingP2P(from, subject, bodyText, receivedAt);
      if (!p2p && !sent) continue;
      const r = p2p ? await recordP2PEmail(userId, p2p, rfcMessageId ?? messageId) : await recordOutgoingP2P(userId, sent!, rfcMessageId ?? messageId);
      sum.applied++;
      await db.inboxMessage.upsert({
        where: { gmailTokenId_messageId: { gmailTokenId: token.id, messageId } },
        create: { userId, gmailTokenId: token.id, messageId, rfcMessageId, fromAddress: from.slice(0, 300), subject: subject.slice(0, 300), receivedAt, outcome: r.outcome === 'loan' ? 'applied' : r.outcome, detail: r.detail.slice(0, 500) },
        update: { outcome: r.outcome === 'loan' ? 'applied' : r.outcome, rfcMessageId, detail: r.detail.slice(0, 500), createdAt: new Date() },
      }).catch(() => {});
    } catch (err) {
      sum.errors.push(`payment email ${messageId}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
    }
  }
  const value = new Date().toISOString();
  await db.appSetting.upsert({ where: { key: paymentHistoryKey(token.id) }, create: { key: paymentHistoryKey(token.id), value }, update: { value } });
}

export async function runInboxAgent(userId: string, opts: { tokenId?: string } = {}): Promise<InboxRunSummary> {
  const tokens = await db.gmailToken.findMany({ where: { userId, ...(opts.tokenId ? { id: opts.tokenId } : {}) }, orderBy: { createdAt: 'asc' } });
  const sum: InboxRunSummary = { mailboxes: tokens.length, read: 0, filed: 0, review: 0, applied: 0, skipped: 0, errors: [], jobId: null };
  if (!tokens.length) return sum;

  const batchId = `inbox-${Date.now()}`;
  const review: ReviewItem[] = [];
  let documents = 0;

  try {
    // Each mailbox gets its own share of the run's document allowance. A
    // shared one let the first mailbox's backlog use all of it, and the
    // second was never read ("not read yet" for second@).
    const perMailbox = Math.max(5, Math.floor(MAX_DOCUMENTS_PER_RUN / tokens.length));
    for (const token of tokens) {
      const startedAt = new Date();
      const budgetEnd = documents + perMailbox;
      try {
        const gmail = google.gmail({ version: 'v1', auth: oauthFor(token) });
        // A failed history read never stops the bill read; it is tried again next run.
        await readPaymentHistory(userId, token, gmail, sum).catch(err => sum.errors.push(`${token.email}: payment history: ${err instanceof Error ? err.message : String(err)}`));
        const since = token.backfillFrom
          ?? (token.lastScanAt ? new Date(token.lastScanAt.getTime() - 24 * 3600 * 1000) : new Date(Date.now() - FIRST_RUN_DAYS * 24 * 3600 * 1000));
        const q = `after:${Math.floor(since.getTime() / 1000)} -category:promotions -category:social (has:attachment OR (subject:payment from:(notify.wellsfargo.com OR servicing.synchrony.com OR notification.capitalone.com)) OR subject:(bill OR statement OR invoice OR due OR notice OR premium OR renewal OR tax OR cancellation OR disconnection) OR subject:(zelle OR venmo OR "cash app" OR "apple cash" OR "sent you" OR "paid you" OR "received money" OR "got money" OR "been paid" OR "you sent" OR "you paid") OR from:(venmo.com OR cash.app OR square.com) OR (from:(paypal.com OR apple.com) subject:(transfer OR withdraw OR withdrawn OR "cash out" OR "apple cash" OR added OR "add money" OR "add cash")) OR subject:(${LENDER_PAID_SUBJECTS}))`;

        const ids: string[] = [];
        let pageToken: string | undefined;
        do {
          const list = await gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken });
          for (const m of list.data.messages ?? []) if (m.id) ids.push(m.id);
          pageToken = list.data.nextPageToken ?? undefined;
        } while (pageToken && ids.length < MAX_MESSAGES_PER_MAILBOX);

        // A message that failed is read again next run — the cause (a missing
        // browser, a timeout) is usually fixed by then. Everything else is
        // handled once.
        const prior = await db.inboxMessage.findMany({ where: { gmailTokenId: token.id, messageId: { in: ids } }, select: { messageId: true, outcome: true, detail: true, subject: true } });
        // During a backfill, emails skipped as having no amount are looked at
        // again: until long email bodies were read, every long e-bill was
        // skipped that way. Looking costs no Claude read unless it is a bill.
        // Zelle / Venmo emails skipped before payment emails were read are read again too.
        const recheck = (m: { outcome: string; detail: string | null; subject: string | null }) =>
          m.outcome === 'skipped' && (
            (!!token.backfillFrom && (!m.detail || /no amount or bill wording|^skipped|empty email/.test(m.detail)))
            || (/payment confirmation|no amount or bill wording/.test(m.detail ?? '') && P2P_HINT.test(m.subject ?? ''))
            // Notices skipped before notices without an amount were read.
            || (/no amount or bill wording/.test(m.detail ?? '') && SERVICE_NOTICE.test(m.subject ?? '')));
        const seen = new Set(prior.filter(m => m.outcome !== 'error' && !recheck(m)).map(m => m.messageId));
        // A message is retried once. If it fails again it is marked failed and
        // left alone, so one bad email cannot cost a read every night.
        const retrying = new Set(prior.filter(m => m.outcome === 'error').map(m => m.messageId));
        let capped = false;

        // Oldest first, so a backlog files in order and a cap leaves the newest for next run.
        const todo = ids.filter(id => !seen.has(id)).reverse();
        let left = 0;
        for (const [n, messageId] of todo.entries()) {
          if (documents >= budgetEnd) { capped = true; left = todo.length - n; break; }
          const msg = (await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' })).data;
          const subject = header(msg, 'Subject'), from = header(msg, 'From');
          const rfcMessageId = header(msg, 'Message-ID').slice(0, 300) || null;
          const receivedAt = msg.internalDate ? new Date(Number(msg.internalDate)) : null;
          const record = (outcome: string, detail?: string | null, utilityAccountId?: string | null) =>
            db.inboxMessage.upsert({
              where: { gmailTokenId_messageId: { gmailTokenId: token.id, messageId } },
              create: { userId, gmailTokenId: token.id, messageId, rfcMessageId, fromAddress: from.slice(0, 300), subject: subject.slice(0, 300), receivedAt, outcome, detail: detail?.slice(0, 500) ?? null, utilityAccountId: utilityAccountId ?? null },
              update: { outcome, rfcMessageId, detail: detail?.slice(0, 500) ?? null, utilityAccountId: utilityAccountId ?? null, createdAt: new Date() },
            }).catch(() => {});
          sum.read++;

          const parts = walk(msg.payload);
          // Gmail hands a long body over like an attachment (body.attachmentId,
          // no body.data), and SDG&E's, Republic's and most utilities' e-bill
          // emails are long. Reading only body.data found nothing in them,
          // so the bill emails were skipped as having no amount.
          const textOf = async (mime: string) => {
            const out: string[] = [];
            for (const p of parts.filter(x => x.mimeType === mime)) {
              if (p.body?.data) out.push(decode(p.body.data).toString('utf8'));
              else if (p.body?.attachmentId) {
                const att = await gmail.users.messages.attachments.get({ userId: 'me', messageId, id: p.body.attachmentId });
                out.push(decode(att.data.data).toString('utf8'));
              }
            }
            return out.join('\n');
          };

          // Supplemental, read-only evidence. No card writes, no stored email body.
          if (/payment/i.test(subject) && /@(notify\.wellsfargo\.com|servicing\.synchrony\.com|notification\.capitalone\.com)\b/i.test(from)) {
            try {
              const html = await textOf('text/html');
              const receipt = readReceipt(header(msg,'Authentication-Results'),subject,html ? htmlToText(html) : await textOf('text/plain'));
              if(receipt) {
                const matched = await db.creditCard.findMany({where:{userId,last4:receipt.suffix},select:{id:true},take:2});
                if(matched.length===1){
                  const key='issuer-receipt:'+userId+':'+receipt.day.slice(0,7)+':'+(rfcMessageId||messageId);
                  const value=JSON.stringify({...receipt,cardId:matched[0].id});
                  await db.appSetting.upsert({where:{key},create:{key,value},update:{value}});
                }
              }
            } catch { sum.errors.push('A card receipt could not be compared.'); }
          }

          // "JORDAN SAMPLE sent you $1,850.00": a tenant's payment, before the
          // receipt rule below (a bank's "Zelle payment received" is not a bill
          // receipt). Goes to Finances -> Incoming, logged when the tenant is certain.
          if (P2P_HINT.test(subject) || P2P_SENDER.test(from) || (WALLET_SENDER.test(from) && WITHDRAW_HINT.test(subject))) {
            try {
              const html = await textOf('text/html');
              const text = html ? htmlToText(html) : await textOf('text/plain');
              const p2p = parseP2PEmail(from, subject, text, receivedAt);
              if (p2p) {
                const r = await recordP2PEmail(userId, p2p, rfcMessageId ?? messageId);
                sum.applied++;
                await record(r.outcome, r.detail);
                continue;
              }
              // "You sent $8,333.33 to …": money the owner sent — a loan payment when it surely is one.
              const sent = parseOutgoingP2P(from, subject, text, receivedAt);
              if (sent) {
                const r = await recordOutgoingP2P(userId, sent, rfcMessageId ?? messageId);
                if (r.outcome !== 'skipped') sum.applied++; else sum.skipped++;
                await record(r.outcome === 'loan' ? 'applied' : r.outcome, r.detail);
                continue;
              }
              // Money moved from Venmo / Cash App / PayPal / Apple Cash to a bank.
              const out = parseWithdrawalEmail(from, subject, text, receivedAt);
              if (out) {
                const r = await recordWithdrawal(userId, out, rfcMessageId ?? messageId);
                sum.applied++;
                await record(r.outcome, r.detail);
                continue;
              }
              // Money added to an app's balance from a bank.
              const top = parseTopUpEmail(from, subject, text, receivedAt);
              if (top) {
                const r = await recordTopUp(userId, top, rfcMessageId ?? messageId);
                sum.applied++;
                await record(r.outcome, r.detail);
                continue;
              }
            } catch (err) {
              const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
              sum.errors.push(`${subject || messageId}: ${why}`);
              await record(retrying.has(messageId) ? 'failed' : 'error', why);
              continue;
            }
          }

          // A check the owner deposited that came back: marked bounced on the tenant's payment, or waiting (bouncedRent.ts).
          if (RETURNED_SUBJECT.test(subject)) {
            try {
              const html = await textOf('text/html');
              const text = html ? htmlToText(html) : await textOf('text/plain');
              const ret = parseReturnedDepositEmail(from, subject, text, receivedAt);
              if (ret) { const r = await recordReturnedEmail(userId, ret, rfcMessageId ?? messageId); sum.applied++; await record(r.outcome, r.detail); continue; }
            } catch { /* read as before */ }
          }
          // A loan paid on the servicer's website: logged on the loan (lenderPaymentEmails.ts).
          if (PAYMENT_CONFIRMATION.test(subject) || /payment (?:scheduled|submitted|posted)/i.test(subject)) {
            try {
              const html = await textOf('text/html');
              const text = html ? htmlToText(html) : await textOf('text/plain');
              const lent = parseLenderPaymentEmail(from, subject, text, receivedAt);
              if (lent) {
                const r = await recordLenderPayment(userId, lent, rfcMessageId ?? messageId);
                if (r.outcome !== 'skipped') { sum.applied++; await record(r.outcome === 'loan' ? 'applied' : r.outcome, r.detail); continue; }
              }
            } catch { /* read as before */ }
          }
          if (PAYMENT_CONFIRMATION.test(subject)) { sum.skipped++; await record('skipped', 'payment confirmation or receipt'); continue; }
          // The same email delivered to two connected inboxes (sent to both, or
          // forwarded) is read once: a second read files nothing new and costs a read.
          if (rfcMessageId) {
            const twin = await db.inboxMessage.findFirst({
              where: { userId, rfcMessageId, gmailTokenId: { not: token.id }, outcome: { notIn: ['error', 'failed'] } },
              select: { outcome: true, gmailToken: { select: { email: true } } },
            });
            if (twin) { sum.skipped++; await record('skipped', `same email already read in ${twin.gmailToken.email} (${twin.outcome})`); continue; }
          }

          const pdfs = parts.filter(p => p.body?.attachmentId && (p.mimeType === 'application/pdf' || /\.pdf$/i.test(p.filename ?? '')));
          const outcomes: string[] = [];
          const problems: string[] = [];
          // Why something was not read, so a missed bill can be spotted in the log.
          const skips: string[] = [];
          let accountId: string | null = null;

          const handle = async (buffer: Buffer, filename: string, emailBody = false) => {
            documents++;
            const r = await withAiContext({ userId, source: 'inbox' }, () => intakeBill(buffer, filename, userId, 'ai', batchId, 'email', { emailBody }));
            if (r.outcome === 'filed') { sum.filed++; accountId = r.utilityAccountId; outcomes.push('filed'); }
            else if (r.outcome === 'review') { sum.review++; review.push(r.reviewItem); outcomes.push('review'); }
            else if (r.outcome === 'error') { sum.errors.push(r.error); problems.push(r.error); outcomes.push('error'); }
            else if (r.outcome === 'skipped') { outcomes.push('skipped'); skips.push(`${filename}: ${r.reason}`); }
            else if (r.outcome === 'expense') { sum.filed++; outcomes.push('filed'); skips.push(r.duplicate ? 'expense already recorded' : 'recorded as an expense on the property'); }
            else if (r.outcome === 'card') {
              sum.filed++; outcomes.push('filed'); skips.push(`credit card ${r.cardName}${r.created ? ' (new card added)' : ''}`);
              // A "your statement is ready" email: the statement itself is on the card's website.
              if (emailBody && await fetchPostedCard(r.cardId).catch(() => false)) skips.push('fetching the statement PDF from the card\'s website');
            }
            else if (r.outcome === 'not_a_bill') { outcomes.push('skipped'); skips.push(`${filename}: read, not a bill`); }
            else { sum.applied++; outcomes.push(r.outcome); }
          };

          try {
            // A manager's statement: from an address the owner's manager uses, or reading like one.
            const fromManager = pdfs.length ? await managerForSender(userId, from) : null;
            if (pdfs.length) {
              for (const p of pdfs) {
                const att = await gmail.users.messages.attachments.get({ userId: 'me', messageId, id: p.body!.attachmentId! });
                const buffer = decode(att.data.data);
                let text = '';
                try { text = (await pdfParse(buffer)).text; } catch { /* scanned or odd — let Claude decide if the email says bill */ }
                const scanned = text.replace(/\s/g, '').length < 200;
                if (isManagerStatementPdf(text, !!fromManager)) {
                  documents++;
                  const r = await withAiContext({ userId, source: 'inbox' }, () =>
                    intakeManagerStatement(userId, buffer, p.filename || `${subject || 'statement'}.pdf`, from, receivedAt, `${rfcMessageId ?? messageId}|${p.filename ?? ''}`));
                  sum.applied++; outcomes.push('manager'); skips.push(r.detail);
                  continue;
                }
                if (scanned ? !BILL_SUBJECT.test(subject) : !looksLikeBill(text)) { outcomes.push('skipped'); skips.push(`${p.filename || 'attachment'}: no amount or bill wording`); continue; }
                await handle(buffer, p.filename || `${subject || 'email'}.pdf`);
              }
            } else {
              const htmlRaw = await textOf('text/html');
              const plainRaw = htmlRaw ? '' : await textOf('text/plain');
              const body = htmlRaw ? htmlToText(htmlRaw) : plainRaw;
              if (isBillEmail(subject, body)) {
                const page = htmlRaw
                  ? htmlRaw
                  : `<pre style="font:13px/1.4 sans-serif;white-space:pre-wrap">${esc(body)}</pre>`;
                const stamped = `<div style="font:12px sans-serif;color:#555;border-bottom:1px solid #ddd;margin-bottom:12px;padding-bottom:6px">From: ${esc(from)}<br>Subject: ${esc(subject)}<br>Received: ${receivedAt?.toISOString().slice(0, 10) ?? ''}</div>${page}`;
                let pdf: Buffer;
                try { pdf = await printToPdf(stamped); }
                catch (e) {
                  console.warn(`[InboxAgent] browser print failed (${e instanceof Error ? e.message.split('\n')[0] : e}); using a plain-text PDF`);
                  browserP = null;
                  pdf = await textToPdf(`From: ${from}\nSubject: ${subject}\nReceived: ${receivedAt?.toISOString().slice(0, 10) ?? ''}\n\n${body}`);
                }
                // The email is a notice, not the statement: its figures are
                // filed, the printout used to read them is not kept.
                await handle(pdf, `${(subject || 'e-bill').replace(/[^\w .-]+/g, '').slice(0, 80)}.pdf`, true);
              } else if (BILL_POSTED.test(subject) || BILL_POSTED.test(body.slice(0, 2000))) {
                outcomes.push('online');
                // The statement is on the provider's site: fetch it now, with
                // the portal agent, for the account(s) this sender bills.
                const fetching = await fetchPostedBill(userId, from).catch(() => [] as string[]);
                skips.push(fetching.length
                  ? `bill posted on the provider's site; fetching it from the portal for ${fetching.join(', ')}`
                  : 'bill posted on the provider\'s site; the email has no amount. Add the portal login on the account and Sollux fetches these itself.');
              } else { outcomes.push('skipped'); skips.push(body ? 'email has no amount or bill wording' : 'empty email'); }
            }
          } catch (err) {
            outcomes.push('error');
            const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
            problems.push(why);
            sum.errors.push(`${subject || messageId}: ${why}`);
          }

          let best = ['filed', 'manager', 'review', 'notice', 'policy', 'error', 'online'].find(o => outcomes.includes(o)) ?? 'skipped';
          if (best === 'error' && retrying.has(messageId)) best = 'failed';
          if (best === 'skipped') sum.skipped++;
          // An error says why, so the log can be acted on.
          await record(best, problems.length ? problems.join('; ') : best === 'skipped' || best === 'online' || best === 'filed' || best === 'manager' ? (skips.join('; ') || (best === 'filed' ? null : 'nothing to read')) : null, accountId);
        }
        // Stopping at the limit is progress, not an error: it was shown as
        // "backfilling (with errors)", and a 30-day backfill crept along at
        // 8 documents a night. The rest is read in rounds a few minutes apart.
        await db.gmailToken.update({ where: { id: token.id }, data: {
          lastScanAt: capped ? token.lastScanAt : startedAt,
          lastScanError: null,
          backlog: capped ? left : null,
          // A backfill is done once a run gets through all of it.
          ...(capped ? {} : { backfillFrom: null }),
        } });
        if (capped) await continueLater(userId, token.id);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        sum.errors.push(`${token.email}: ${message}`);
        await db.gmailToken.update({ where: { id: token.id }, data: { lastScanError: message.slice(0, 500) } }).catch(() => {});
      }
    }
  } finally {
    await closeBrowser();
  }

  // Anything that needs a look goes to Import Bills, the same review a Drive import uses.
  if (review.length || sum.filed) {
    const job = await db.driveImportJob.create({
      data: {
        userId, source: 'email', folderName: `Email · ${tokens.map(t => t.email).join(', ')}`.slice(0, 190),
        status: sum.errors.length ? 'PARTIAL' : 'SUCCESS', totalFiles: documents, processedFiles: documents, autoImported: sum.filed,
        needsReviewJson: review as unknown as Prisma.InputJsonValue, errorLog: sum.errors.length ? sum.errors.join('\n').slice(0, 5000) : null, finishedAt: new Date(),
      },
    });
    sum.jobId = job.id;
    if (review.length) await db.inboxMessage.updateMany({ where: { userId, outcome: 'review', importJobId: null }, data: { importJobId: job.id } });
  }
  console.log(`[InboxAgent] ${userId}: ${sum.read} read, ${sum.filed} filed, ${sum.review} to review, ${sum.applied} applied, ${sum.skipped} skipped, ${sum.errors.length} errors`);
  return sum;
}

/** Every owner with a connected mailbox — the nightly run. */
/**
 * What a money email says, recorded at once without Claude: rent received through Zelle / Venmo /
 * Cash App / PayPal / Apple Cash, money the owner sent (a loan payment), an app's transfer to the
 * bank, money added to an app. null when it is none of these.
 */
async function applyMoneyEmail(userId: string, from: string, subject: string, text: string, receivedAt: Date | null, ref: string): Promise<{ outcome: string; detail: string } | null> {
  const p2p = parseP2PEmail(from, subject, text, receivedAt);
  if (p2p) return recordP2PEmail(userId, p2p, ref);
  const sent = parseOutgoingP2P(from, subject, text, receivedAt);
  if (sent) { const r = await recordOutgoingP2P(userId, sent, ref); return { outcome: r.outcome === 'loan' ? 'applied' : r.outcome, detail: r.detail }; }
  const out = parseWithdrawalEmail(from, subject, text, receivedAt);
  if (out) return recordWithdrawal(userId, out, ref);
  const top = parseTopUpEmail(from, subject, text, receivedAt);
  if (top) return recordTopUp(userId, top, ref);
  // A loan paid on the servicer's website: its payment confirmation. One about no loan of the
  // owner's (a utility's receipt) is left for the nightly read, which may have a bill to file in it.
  const lent = parseLenderPaymentEmail(from, subject, text, receivedAt);
  if (lent) {
    const r = await recordLenderPayment(userId, lent, ref);
    if (r.outcome !== 'skipped') return { outcome: r.outcome === 'loan' ? 'applied' : r.outcome, detail: r.detail };
  }
  // The bank saying a check the owner deposited came back: marked bounced on the tenant's payment when it is sure
  // whose (services/bouncedRent.ts), else waiting on Incoming payments; the owner is told either way.
  const returned = parseReturnedDepositEmail(from, subject, text, receivedAt);
  if (returned) return recordReturnedEmail(userId, returned, ref);
  return null;
}

// Messages the quick check looked at and found nothing in, by mailbox: not fetched again (the nightly read still reads them).
const quickChecked = new Map<string, Set<string>>();

/**
 * Every few minutes (workers/index.ts), each mailbox's money emails from the last two days: a
 * Venmo cash-out, money added to Cash App, rent received, a payment sent — recorded within minutes
 * instead of at the nightly read. Patterns only, no Claude, so it costs nothing to run often.
 */
export async function checkMoneyEmailsNow(): Promise<number> {
  if (!process.env.GMAIL_CLIENT_ID) return 0;
  const tokens = await db.gmailToken.findMany({ orderBy: { createdAt: 'asc' } });
  let applied = 0;
  for (const token of tokens) {
    try {
      const gmail = google.gmail({ version: 'v1', auth: oauthFor(token) });
      // Loans paid on the servicer's site: their confirmations, the last 60 days once, then the last two.
      const backKey = `lender-receipts:${token.id}`;
      const lookBack = !(await db.appSetting.findUnique({ where: { key: backKey } }).catch(() => null));
      const q = `newer_than:2d -category:promotions (from:(venmo.com OR cash.app OR square.com OR squareup.com OR paypal.com OR apple.com) OR subject:(zelle OR "sent you" OR "paid you" OR "you sent" OR "you paid" OR "received money" OR "got money" OR ${LENDER_PAID_SUBJECTS} OR ${RETURNED_SUBJECTS}))`;
      const ids = ((await gmail.users.messages.list({ userId: 'me', q, maxResults: 50 })).data.messages ?? []).map(m => m.id).filter((id): id is string => !!id);
      if (lookBack) {
        const back = await gmail.users.messages.list({ userId: 'me', q: `newer_than:60d -category:promotions subject:(${LENDER_PAID_SUBJECTS})`, maxResults: 150 }).catch(() => null);
        for (const m of back?.data.messages ?? []) if (m.id && !ids.includes(m.id)) ids.push(m.id);
        await db.appSetting.upsert({ where: { key: backKey }, create: { key: backKey, value: new Date().toISOString() }, update: {} }).catch(() => {});
      }
      // Checks the owner deposited that came back: the bank's emails of the last 60 days once, then the last two.
      const bounceKey = `returned-deposits:${token.id}`;
      if (!(await db.appSetting.findUnique({ where: { key: bounceKey } }).catch(() => null))) {
        const back = await gmail.users.messages.list({ userId: 'me', q: `newer_than:60d -category:promotions subject:(${RETURNED_SUBJECTS})`, maxResults: 50 }).catch(() => null);
        for (const m of back?.data.messages ?? []) if (m.id && !ids.includes(m.id)) ids.push(m.id);
        await db.appSetting.upsert({ where: { key: bounceKey }, create: { key: bounceKey, value: new Date().toISOString() }, update: {} }).catch(() => {});
      }
      if (!ids.length) continue;
      const checked = quickChecked.get(token.id) ?? new Set<string>();
      quickChecked.set(token.id, checked);
      const done = new Set((await db.inboxMessage.findMany({ where: { gmailTokenId: token.id, messageId: { in: ids } }, select: { messageId: true } })).map(m => m.messageId));
      for (const messageId of ids.reverse()) {
        if (done.has(messageId) || checked.has(messageId)) continue;
        checked.add(messageId);
        const msg = (await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'full' })).data;
        const subject = header(msg, 'Subject'), from = header(msg, 'From');
        const rfcMessageId = header(msg, 'Message-ID').slice(0, 300) || null;
        const receivedAt = msg.internalDate ? new Date(Number(msg.internalDate)) : null;
        const parts = walk(msg.payload);
        const textOf = (mime: string) => parts.filter(x => x.mimeType === mime && x.body?.data).map(x => decode(x.body!.data).toString('utf8')).join('\n');
        const html = textOf('text/html');
        const text = html ? htmlToText(html) : textOf('text/plain');
        const r = await applyMoneyEmail(token.userId, from, subject, text, receivedAt, rfcMessageId ?? messageId);
        if (!r) continue;
        applied++;
        await db.inboxMessage.upsert({
          where: { gmailTokenId_messageId: { gmailTokenId: token.id, messageId } },
          create: { userId: token.userId, gmailTokenId: token.id, messageId, rfcMessageId, fromAddress: from.slice(0, 300), subject: subject.slice(0, 300), receivedAt, outcome: r.outcome, detail: r.detail.slice(0, 500) },
          update: { outcome: r.outcome, rfcMessageId, detail: r.detail.slice(0, 500), createdAt: new Date() },
        }).catch(() => {});
      }
      if (checked.size > 2000) quickChecked.set(token.id, new Set([...checked].slice(-500)));
    } catch (err) {
      console.warn(`[MoneyMail] ${token.email}:`, err instanceof Error ? err.message.split('\n')[0] : err);
    }
  }
  return applied;
}

export async function runInboxAgentForEveryone(): Promise<void> {
  const owners = await db.gmailToken.findMany({ distinct: ['userId'], select: { userId: true } });
  for (const { userId } of owners) {
    // Each owner's reading counts against their own AI allowance.
    try { await withAiContext({ userId }, () => runInboxAgent(userId)); }
    catch (err) { console.warn(`[InboxAgent] ${userId} failed:`, err instanceof Error ? err.message : err); }
  }
}


/**
 * A provider's "your bill is ready" email: queue the portal agent for each
 * of the owner's accounts with that provider that has a portal login, so the
 * statement is fetched the day it posts instead of on the next schedule.
 * The provider is known by the sender's domain (providerDirectory). Returns
 * the provider names queued. One run per account per day (the job id).
 */
async function fetchPostedBill(userId: string, from: string): Promise<string[]> {
  const cards = await fetchPostedCards(userId, from).catch(() => [] as string[]);
  const site = providerForEmail(from);
  if (!site) return cards;
  const accounts = await db.utilityAccount.findMany({
    where: { property: { userId }, syncEnabled: true, isActive: true, usernameEnc: { not: null } },
    select: { id: true, providerName: true, providerSlug: true },
  });
  const mine = accounts.filter(a => findProvider(a.providerName, a.providerSlug) === site);
  const day = new Date().toISOString().slice(0, 10);
  for (const a of mine) {
    await scrapeQueue.add('scrape', { utilityAccountId: a.id, trigger: 'bill_posted' }, { jobId: `bill-posted-${a.id}-${day}`, attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } });
  }
  return [...new Set([...mine.map(a => a.providerName), ...cards])];
}

/** The last two labels of a host name: alertsp.chase.com → chase.com. */
const rootDomain = (host: string) => host.toLowerCase().split('.').filter(Boolean).slice(-2).join('.');

/** Queue a card's fetch from its website (scrapeWorker cardJob), once a day. False when it has no login or fetching is off. */
async function fetchPostedCard(cardId: string): Promise<boolean> {
  const login = await db.cardLogin.findUnique({ where: { cardId }, select: { autoFetch: true } });
  if (!login?.autoFetch) return false;
  const day = new Date().toISOString().slice(0, 10);
  await scrapeQueue.add('scrape', { utilityAccountId: '', cardId, trigger: 'bill_posted' }, { jobId: `card-posted-${cardId}-${day}`, attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 50 } });
  return true;
}

/** A card issuer's "your statement is ready" email with no figures: the cards whose website is the sender's domain are fetched. */
async function fetchPostedCards(userId: string, from: string): Promise<string[]> {
  const sender = rootDomain(from.match(/@([\w.-]+)/)?.[1] ?? '');
  if (!sender) return [];
  const logins = await db.cardLogin.findMany({ where: { userId, autoFetch: true }, select: { cardId: true, loginUrl: true, card: { select: { name: true, issuer: true, loginUrl: true, status: true } } } });
  const names: string[] = [];
  for (const l of logins) {
    if (l.card.status === 'CLOSED') continue;
    const url = cardStartUrl(l.card, l.loginUrl);
    let host = '';
    try { host = url ? new URL(url).hostname : ''; } catch { /* not a web address */ }
    if (host && rootDomain(host) === sender && await fetchPostedCard(l.cardId)) names.push(l.card.name);
  }
  return names;
}
