/**
 * Did the provider credit the owner's payments to the right charge? Two ways in:
 *  - the owner uploads the provider's Account Activity page (screenshots, a PDF or pasted text; account page →
 *    More… → Check against the provider's account activity…): one model call reads its charges and payments, and
 *    lib/providerActivity.ts compareActivity sets them against the bills and payments Sollux has;
 *  - each bill filed (saveStatement) is checked against the bill before and the payments since (checkBillCredits),
 *    from the provider's own printed figures, with no model.
 * A payment put on a newer charge (the older one then reads as two months unpaid, and a fee follows) or not credited
 * at all alerts the owner — an alert on the property, an email and text (PAYMENT_MISAPPLIED, on unless switched off)
 * and a to-do on the account with the words to send the provider — once per payment, however it was found.
 */
import Anthropic from '@anthropic-ai/sdk';
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { askClaude, jsonIn, needsJson } from '../ai/models';
import { fileBlockForClaude } from './pdfImportService';
import { billMonthsFor } from './billMonths';
import { billMonthName } from '../lib/billMonths';
import { printedTotal } from '../lib/notOnBill';
import { emailConfigured, smsConfigured, sendAlertEmail, sendAlertSMS } from './notificationService';
import {
  compareActivity, checkBillCredits, disputeMessage, shortDay,
  type ProviderActivity, type MyBill, type MyPayment, type ActivityFinding,
} from '../lib/providerActivity';

const DAY = 86_400_000;
const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const usd = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** YYYY-MM-DD from what the page printed: 2026-12-07, 12/07/2026, 12-07-2026, 12/7/26. */
export function isoDay(v: unknown): string | null {
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (m) { const y = m[3]!.length === 2 ? `20${m[3]}` : m[3]; return `${y}-${m[1]!.padStart(2, '0')}-${m[2]!.padStart(2, '0')}`; }
  return null;
}

const PROMPT = (provider: string) => `These are pages from ${provider}'s website (screenshots, a PDF, or text copied from it) for one account: its account activity — the charges it billed (open and closed: each one's date, description, amount and what is still open of it) and the payments and credits it received. Read every row exactly as printed. Return JSON only:
{"charges": [{"date": "YYYY-MM-DD", "description": "as printed", "amount": n or null, "balance": n}],
 "payments": [{"date": "YYYY-MM-DD", "amount": n, "description": "as printed", "reference": "confirmation or reference number, or null", "credit": false}]}
- amount is the charge's whole amount, when the page prints it; balance is what is still open of it (0 for a closed or paid charge). A list of open charges with one money column prints what is still open: put it in balance and leave amount null unless the original amount is printed too. A closed charge's amount is its whole amount, balance 0.
- A payment's amount is positive. credit is true for a credit or adjustment the provider gave (a fee waived, a correction, a transfer of credit), false for money paid in.
- A date with no year takes the year from the nearest row or heading that has one; lists are usually newest first, so a December row above a January one is the year before.
- Leave out totals, subtotals and summary rows. Amounts as plain numbers.`;

/** The activity as the model read it, cleaned: dated, in date order, nothing twice. */
export function cleanActivity(raw: any): ProviderActivity {
  const rows = (v: unknown) => (Array.isArray(v) ? v : []) as any[];
  const seen = new Set<string>();
  const once = (k: string) => (seen.has(k) ? false : (seen.add(k), true));
  const charges = rows(raw?.charges)
    .map(r => ({ date: isoDay(r?.date), description: String(r?.description ?? 'Charge').slice(0, 80), amount: num(r?.amount), balance: Math.max(0, num(r?.balance) ?? 0) }))
    .filter((r): r is typeof r & { date: string } => !!r.date && !/^\s*(sub)?total/i.test(r.description) && (r.amount != null || r.balance > 0))
    .map(r => ({ ...r, amount: r.amount != null ? Math.abs(r.amount) : null }))
    .filter(r => once(`c|${r.date}|${r.description}|${r.amount}|${r.balance}`))
    .sort((a, b) => a.date.localeCompare(b.date));
  const payments = rows(raw?.payments)
    .map(r => ({ date: isoDay(r?.date), amount: Math.abs(num(r?.amount) ?? 0), description: r?.description ? String(r.description).slice(0, 80) : null, reference: r?.reference ? String(r.reference).slice(0, 40) : null, credit: r?.credit === true }))
    .filter((r): r is typeof r & { date: string } => !!r.date && r.amount > 0)
    .filter(r => once(`p|${r.date}|${r.amount}|${r.reference ?? ''}|${r.description ?? ''}`))
    .sort((a, b) => a.date.localeCompare(b.date));
  return { charges, payments };
}

export async function readProviderActivity(provider: string, input: { files?: { buf: Buffer; name: string }[]; text?: string | null }): Promise<ProviderActivity> {
  const blocks: Anthropic.ContentBlockParam[] = await Promise.all((input.files ?? []).map(f => fileBlockForClaude(f.buf, f.name)));
  if (input.text?.trim()) blocks.push({ type: 'text', text: `Copied from the page:\n${input.text.trim().slice(0, 30_000)}` });
  if (!blocks.length) throw Object.assign(new Error('Upload the account activity page, or paste it.'), { status: 400 });
  const { text } = await askClaude(new Anthropic(), {
    label: `${provider} account activity`.slice(0, 80), feature: 'provider-activity-read', maxTokens: 4000, check: needsJson,
    messages: [{ role: 'user', content: [...blocks, { type: 'text', text: PROMPT(provider) }] }],
  });
  const raw = jsonIn(text);
  if (!raw) throw Object.assign(new Error('Could not read the charges or payments from that page.'), { status: 422 });
  const read = cleanActivity(raw);
  if (!read.charges.length && !read.payments.length) throw Object.assign(new Error('No charges or payments were found on that page — upload the page that lists them.'), { status: 422 });
  return read;
}

type PayRow = { id: string; paymentDate: Date; amount: Prisma.Decimal; confirmationNumber: string | null; paymentMethod: string | null; notes: string | null; splitGroupId: string | null; status: string };

/** The owner's payments, one real payment each (the parts of a split summed); autopay's and those read off a bill marked as inferred. */
function asPayments(rows: PayRow[]): (MyPayment & { method: string | null })[] {
  const groups = new Map<string, PayRow[]>();
  for (const p of rows) {
    if (p.status === 'FAILED') continue;
    const k = p.splitGroupId ?? p.id;
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  return [...groups.values()].map(g => ({
    id: g[0]!.id,
    date: dayOf(g[0]!.paymentDate),
    amount: r2(g.reduce((t, p) => t + Number(p.amount), 0)),
    confirmation: g.find(p => p.confirmationNumber)?.confirmationNumber ?? null,
    inferred: g.every(p => /\[(from-statement|autopay):/.test(p.notes ?? '')),
    method: g[0]!.paymentMethod,
  })).sort((a, b) => a.date.localeCompare(b.date));
}

const PAY_SELECT = { id: true, paymentDate: true, amount: true, confirmationNumber: true, paymentMethod: true, notes: true, splitGroupId: true, status: true } as const;

/** Sollux's side of an account: its bills (by the month billed) and the owner's payments, the last two years. */
export async function accountSide(userId: string, accountId: string) {
  const account = await db.utilityAccount.findFirst({ where: { id: accountId, property: { userId } }, select: { id: true, providerName: true, propertyId: true } });
  if (!account) return null;
  const since = new Date(Date.now() - 730 * DAY);
  const [rows, payRows, months] = await Promise.all([
    db.statement.findMany({
      where: { utilityAccountId: accountId, statementDate: { gte: since }, isScheduled: false },
      orderBy: { statementDate: 'asc' },
      select: { id: true, statementDate: true, dueDate: true, amountDue: true, trueUpDeferred: true, penaltiesFees: true },
    }),
    db.payment.findMany({ where: { utilityAccountId: accountId, paymentDate: { gte: since } }, orderBy: { paymentDate: 'asc' }, select: PAY_SELECT }),
    billMonthsFor([accountId]),
  ]);
  const bills: MyBill[] = rows.filter(s => s.amountDue != null).map(s => {
    const m = months.of.get(s.id);
    return {
      id: s.id, date: dayOf(s.statementDate), dueDate: s.dueDate ? dayOf(s.dueDate) : null,
      label: m?.month ? billMonthName(m.month, m.nth) : dayOf(s.statementDate),
      charge: r2(Number(s.amountDue) - Number(s.trueUpDeferred ?? 0)), fees: Number(s.penaltiesFees ?? 0),
    };
  });
  return { account, bills, payments: asPayments(payRows as PayRow[]) };
}

/** The account against the provider's activity; the owner alerted when a payment went on the wrong charge or was not credited. */
export async function checkProviderActivity(userId: string, accountId: string, activity: ProviderActivity, opts: { owedNow?: number | null } = {}) {
  const side = await accountSide(userId, accountId);
  if (!side) return null;
  const r = compareActivity(activity, side.bills, side.payments, opts.owedNow ?? null, side.account.providerName);
  const alerted = await alertCreditProblems(userId, side.account, r.findings, r.message);
  return { ...r, alerted, bills: side.bills.length, payments: side.payments.filter(p => !p.inferred).length };
}

/**
 * A bill just filed, against the bill before and the payments since (lib/providerActivity.ts checkBillCredits). Only
 * the account's newest bill, and only a recent one: an old bill read again or imported from years back alerts nobody.
 */
export async function checkBillCredited(statementId: string): Promise<ActivityFinding[]> {
  const s = await db.statement.findUnique({
    where: { id: statementId },
    select: {
      id: true, utilityAccountId: true, statementDate: true, pastDueCarried: true, agingBuckets: true, rawDataJson: true, penaltiesFees: true, carriedFee: true, isScheduled: true,
      utilityAccount: { select: { id: true, providerName: true, propertyId: true, property: { select: { userId: true } } } },
    },
  });
  if (!s || s.isScheduled || Date.now() - s.statementDate.getTime() > 45 * DAY) return [];
  const newer = await db.statement.count({ where: { utilityAccountId: s.utilityAccountId, statementDate: { gt: s.statementDate }, isScheduled: false } });
  if (newer) return [];
  const prior = await db.statement.findFirst({
    where: { utilityAccountId: s.utilityAccountId, statementDate: { lt: new Date(s.statementDate.getTime() - 10 * DAY) }, isScheduled: false },
    orderBy: { statementDate: 'desc' },
    select: { id: true, statementDate: true, amountDue: true, pastDueCarried: true, amountPaid: true, trueUpDeferred: true, carriedFee: true },
  });
  if (!prior) return [];
  const payRows = await db.payment.findMany({
    where: { utilityAccountId: s.utilityAccountId, paymentDate: { gt: prior.statementDate, lte: s.statementDate } },
    orderBy: { paymentDate: 'asc' }, select: { ...PAY_SELECT, statementId: true, lateFeeAdded: true, feesAddedJson: true },
  });
  const raw = (s.rawDataJson ?? {}) as Record<string, unknown>;
  const aging = (s.agingBuckets ?? null) as { days30?: unknown; days60?: unknown; days90plus?: unknown } | null;
  const ledger = Array.isArray(raw.ledgerPayments) ? (raw.ledgerPayments as { amount?: unknown }[]).map(p => num(p?.amount)).filter((n): n is number => n != null && n > 0) : null;
  const received = num(raw.paymentsReceived);
  const findings = checkBillCredits({
    provider: s.utilityAccount.providerName,
    bill: {
      date: dayOf(s.statementDate),
      pastDue: s.pastDueCarried != null ? Number(s.pastDueCarried) : null,
      aging: aging ? { days30: num(aging.days30) ?? 0, days60: num(aging.days60) ?? 0, days90plus: num(aging.days90plus) ?? 0 } : null,
      printedPayments: ledger?.length ? ledger : received != null ? [Math.abs(received)] : null,
      fee: Math.max(0, Number(s.penaltiesFees ?? 0) - Number(s.carriedFee ?? 0)),
    },
    prior: { date: dayOf(prior.statementDate), total: printedTotal(prior, payRows, prior.id), pastDue: prior.pastDueCarried != null ? Number(prior.pastDueCarried) : null },
    payments: asPayments(payRows as PayRow[]),
  });
  if (findings.length) await alertCreditProblems(s.utilityAccount.property.userId, s.utilityAccount, findings, disputeMessage(findings, s.utilityAccount.providerName));
  return findings;
}

/** One key a payment, however it was found (the activity page or the next bill): a payment is told about once. */
const keyOf = (accountId: string, f: ActivityFinding) => `credit:${accountId}:${f.payment!.date}:${Math.round(f.payment!.amount * 100)}`;

/**
 * Each payment put on the wrong charge or not credited: an alert on the property, a to-do on the account with the
 * words to send the provider, and — the first time only — an email and a text. Returns how many were new.
 */
export async function alertCreditProblems(userId: string, account: { id: string; providerName: string; propertyId: string }, findings: ActivityFinding[], message: string | null): Promise<number> {
  const problems = findings.filter(f => (f.kind === 'misapplied' || f.kind === 'not_credited') && f.payment);
  if (!problems.length) return 0;
  const fees = findings.filter(f => f.kind === 'fee_after');
  let fresh = 0;
  for (const f of problems) {
    const key = keyOf(account.id, f);
    const p = f.payment!;
    const headline = f.kind === 'misapplied'
      ? `${account.providerName} put your ${usd(p.amount)} payment of ${shortDay(p.date)} on the wrong charge`
      : `${account.providerName} may not have credited your ${usd(p.amount)} payment of ${shortDay(p.date)}`;
    const lines = [f.text, ...fees.map(x => x.text)];
    const data = {
      insightType: 'REMINDER' as const, severity: 'ALERT' as const, title: headline.slice(0, 190), body: lines.join(' ').slice(0, 4000),
      recommendation: `Send ${account.providerName} the message on the account's to-do — it names the payment, its confirmation and the charge — and ask for any fee it caused to be taken off.`,
      isDismissed: false, isRead: false,
    };
    const existing = await db.aIInsight.findFirst({ where: { dedupeKey: key }, select: { id: true } });
    if (existing) await db.aIInsight.update({ where: { id: existing.id }, data: { title: data.title, body: data.body, recommendation: data.recommendation } });
    else await db.aIInsight.create({ data: { ...data, propertyId: account.propertyId, dedupeKey: key } }).catch(() => {});

    const made = await db.propertyTask.createMany({
      skipDuplicates: true,
      data: [{
        userId, source: 'SOLLUX', sourceRef: key, category: 'BILL', priority: 'HIGH', propertyId: account.propertyId, utilityAccountId: account.id,
        title: (f.kind === 'misapplied'
          ? `Ask ${account.providerName} to put your ${usd(p.amount)} payment of ${shortDay(p.date)} on the right charge${fees.length ? ' and take off the fee' : ''}`
          : `Ask ${account.providerName} to credit your ${usd(p.amount)} payment of ${shortDay(p.date)}`).slice(0, 200),
        detail: [f.text, ...fees.map(x => x.text), message ? `\nWhat to send them:\n${message}` : ''].filter(Boolean).join('\n').slice(0, 2000),
        dueDate: new Date(Date.now() + 7 * DAY),
      }],
    });
    // createMany skips a to-do made before (the unique sourceRef): the owner is emailed once a payment.
    if (made.count) { fresh++; await tellOwner(userId, headline, lines, `/properties/${account.propertyId}/utilities/${account.id}`); }
  }
  return fresh;
}

async function tellOwner(userId: string, headline: string, lines: string[], path: string) {
  const people = await db.user.findMany({ where: { OR: [{ id: userId }, { ownerUserId: userId }] }, select: { email: true, phone: true, isDemo: true } });
  if (people.some(p => p.isDemo)) return;
  const prefs = await db.notificationPreference.findMany({ where: { userId, eventType: 'PAYMENT_MISAPPLIED' } });
  const wants = (channel: 'EMAIL' | 'SMS') => prefs.find(p => p.channel === channel)?.isEnabled ?? true;
  for (const person of people) {
    if (person.email && wants('EMAIL') && emailConfigured()) await sendAlertEmail({ to: person.email, subject: `⚠ ${headline}`, headline, lines, path }).catch(e => console.warn('[Credits] email failed:', e?.message ?? e));
    if (person.phone && wants('SMS') && smsConfigured()) await sendAlertSMS({ to: person.phone, body: `Sollux: ${headline}.`.slice(0, 300) }).catch(() => {});
  }
}
