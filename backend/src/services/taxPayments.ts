/**
 * Property tax payments: one payment to the county logged on each parcel it
 * paid (lib/taxPayment.ts says what each part does), taken back with Undo,
 * and a county receipt read into those parts (lib/taxReceipt.ts matches it).
 */
import { randomUUID } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { calendarFor } from '../lib/propertyTaxRules';
import { payInstallment, payDefault, undoFields, unpayPlan, spreadFee, partLabel, type TaxPaymentKind, type PayPlan, type DefaultFacts } from '../lib/taxPayment';
import { cleanReceipt, matchReceipt, type ReceiptRead, type DraftPart } from '../lib/taxReceipt';
import { sameTaxYear } from '../lib/taxLookupReport';
import { checkPendingWithBank } from './pendingMoney';

const r2 = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const atNoon = (day: string) => new Date(`${day.slice(0, 10)}T12:00:00Z`);
const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

export interface PartInput {
  propertyId: string;
  kind: TaxPaymentKind;
  taxYear?: string | null;
  taxAssessmentId?: string | null;
  installment?: 1 | 2 | null;
  taxDefaultId?: string | null;
  amount: number;
}
export interface PaymentInput {
  date: string;
  method?: string | null;
  confirmation?: string | null;
  bankAccountId?: string | null;
  /** It has not come out of the account yet: pending there until the bank shows it. */
  notOutYet?: boolean;
  fee?: number | null;
  notes?: string | null;
  parts: PartInput[];
}

/** Whether a tax year has a second installment: its own figures, else the state's calendar. */
function hasSecond(t: { taxYear: string; installment2Due: Date | null; installment2Amount: unknown }, state: string | null | undefined): boolean {
  if (t.installment2Due || t.installment2Amount != null) return true;
  return (calendarFor(state, t.taxYear)?.installments.length ?? 2) > 1;
}

/**
 * Log one payment: each part on its parcel, the installments it paid marked
 * paid, the unpaid years' plans brought down or redeemed, and — paid from an
 * account it has not come out of yet — pending there.
 */
export async function logTaxPayment(userId: string, input: PaymentInput) {
  const parts = input.parts.filter(p => p.amount > 0.005);
  if (!parts.length) throw fail('Pick what the payment paid.');
  const props = await db.property.findMany({ where: { userId, id: { in: [...new Set(parts.map(p => p.propertyId))] } }, select: { id: true, state: true, address: true, nickname: true } });
  if (props.length !== new Set(parts.map(p => p.propertyId)).size) throw fail('Property not found', 404);
  if (input.bankAccountId && !(await db.bankAccount.findFirst({ where: { id: input.bankAccountId, userId }, select: { id: true } }))) throw fail('Bank account not found', 404);
  const state = new Map(props.map(p => [p.id, p.state]));
  const day = input.date.slice(0, 10);
  const fees = spreadFee(parts.map(p => p.amount), input.fee ?? 0);
  const groupId = randomUUID();

  const made = await db.$transaction(async tx => {
    const rows = [];
    for (const [i, p] of parts.entries()) {
      let taxYear = p.taxYear?.trim() || 'Year not given';
      let undo: { before: Record<string, unknown>; after: Record<string, unknown>; year?: { id: string; before: string; after: string } } | null = null;
      if (p.kind === 'INSTALLMENT') {
        const t = p.taxAssessmentId ? await tx.taxAssessment.findFirst({ where: { id: p.taxAssessmentId, propertyId: p.propertyId } }) : null;
        if (!t) throw fail('That tax year is not on file for the property.', 404);
        const n = p.installment === 2 ? 2 : 1;
        const after = payInstallment({ status: t.status, installment1Paid: iso(t.installment1Paid), installment2Paid: iso(t.installment2Paid), hasSecond: hasSecond(t, state.get(p.propertyId)) }, n, day);
        const key = n === 1 ? 'installment1Paid' : 'installment2Paid';
        undo = { before: { [key]: iso(t[key]), status: t.status }, after: { [key]: after[key], status: after.status } };
        await tx.taxAssessment.update({ where: { id: t.id }, data: { [key]: atNoon(day), status: after.status } });
        taxYear = t.taxYear;
      } else if (p.kind === 'PLAN' || p.kind === 'REDEEM') {
        const d = p.taxDefaultId ? await tx.taxDefault.findFirst({ where: { id: p.taxDefaultId, propertyId: p.propertyId } }) : null;
        if (!d) throw fail('That unpaid year is not on file for the property.', 404);
        const before: DefaultFacts = { status: d.status, redeemedOn: iso(d.redeemedOn), payPlan: (d.payPlanJson as PayPlan | null) ?? null };
        const after = payDefault(before, p.kind, p.amount, day);
        undo = { before: { ...before }, after: { ...after } };
        await tx.taxDefault.update({ where: { id: d.id }, data: { status: after.status, redeemedOn: after.redeemedOn ? atNoon(after.redeemedOn) : null, payPlanJson: (after.payPlan ?? Prisma.DbNull) as any } });
        // Redeemed: the year itself is paid now (its installments were paid by the redemption, not one by one — no paid dates, so costs count the redemption alone).
        if (after.status === 'REDEEMED' && before.status !== 'REDEEMED') {
          const year = (await tx.taxAssessment.findMany({ where: { propertyId: p.propertyId, status: { not: 'PAID' } }, select: { id: true, taxYear: true, status: true } })).find(t => sameTaxYear(t.taxYear, d.taxYear));
          if (year) {
            await tx.taxAssessment.update({ where: { id: year.id }, data: { status: 'PAID' } });
            undo.year = { id: year.id, before: year.status, after: 'PAID' };
          }
        }
        taxYear = d.taxYear;
      }
      rows.push(await tx.propertyTaxPayment.create({
        data: {
          userId, propertyId: p.propertyId, groupId, kind: p.kind, taxYear,
          taxAssessmentId: p.kind === 'INSTALLMENT' ? p.taxAssessmentId! : null, installment: p.kind === 'INSTALLMENT' ? (p.installment === 2 ? 2 : 1) : null,
          taxDefaultId: p.kind === 'PLAN' || p.kind === 'REDEEM' ? p.taxDefaultId! : null,
          amount: r2(p.amount), fee: fees[i] ? fees[i] : null, date: atNoon(day),
          method: input.method ?? null, confirmation: input.confirmation?.trim() || null, bankAccountId: input.bankAccountId ?? null, notes: input.notes?.trim() || null,
          undoJson: (undo ?? Prisma.DbNull) as any,
        },
      }));
    }
    return rows;
  });

  const total = r2(parts.reduce((t, p) => t + p.amount, 0) + (input.fee ?? 0));
  if (input.bankAccountId && input.notOutYet) {
    const check = input.method === 'CHECK';
    const names = props.map(p => p.nickname || p.address);
    await db.pendingOutflow.create({
      data: {
        userId, bankAccountId: input.bankAccountId, amount: total, direction: 'OUT', kind: check ? 'CHECK' : 'SCHEDULED',
        description: `${check ? `Check${input.confirmation ? ` #${input.confirmation}` : ''} — ` : ''}Property tax · ${names.length > 2 ? `${names.length} parcels` : names.join(', ')}`.slice(0, 300),
        expectedDate: atNoon(day), sourceRef: `taxpay:${groupId}`,
      },
    });
    void checkPendingWithBank(userId).catch(() => 0);
  }
  return { groupId, total, parts: made.map(r => ({ id: r.id, propertyId: r.propertyId, label: partLabel(r), amount: Number(r.amount) })) };
}

/**
 * Take a payment back: each part's year or unpaid year as it was before, where
 * nothing has changed it since (a plan that a later installment moved gets this
 * one's amount back on it), and its pending item, unless the bank took it.
 */
export async function undoTaxPayment(userId: string, groupId: string) {
  const rows = await db.propertyTaxPayment.findMany({ where: { userId, groupId }, orderBy: { createdAt: 'desc' } });
  if (!rows.length) throw fail('Not found', 404);
  const left: string[] = [];
  await db.$transaction(async tx => {
    for (const r of rows) {
      const u = r.undoJson as { before: Record<string, any>; after: Record<string, any>; year?: { id: string; before: string; after: string } } | null;
      // The year a redemption marked paid: back as it was, unless it changed since.
      if (u?.year) {
        const y = await tx.taxAssessment.findUnique({ where: { id: u.year.id }, select: { status: true } });
        if (y?.status === u.year.after) await tx.taxAssessment.update({ where: { id: u.year.id }, data: { status: u.year.before as any } });
      }
      if (u && r.kind === 'INSTALLMENT' && r.taxAssessmentId) {
        const t = await tx.taxAssessment.findUnique({ where: { id: r.taxAssessmentId } });
        if (t) {
          const current = { installment1Paid: iso(t.installment1Paid), installment2Paid: iso(t.installment2Paid), status: t.status } as Record<string, unknown>;
          const { restore, left: changed } = undoFields(current, u.before, u.after);
          if (changed.length) left.push(`${partLabel(r)} — changed since, left as it is`);
          const data: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(restore)) data[k] = k === 'status' ? v : v ? atNoon(String(v)) : null;
          if (Object.keys(data).length) await tx.taxAssessment.update({ where: { id: t.id }, data });
        }
      } else if (u && (r.kind === 'PLAN' || r.kind === 'REDEEM') && r.taxDefaultId) {
        const d = await tx.taxDefault.findUnique({ where: { id: r.taxDefaultId } });
        if (d) {
          const current = { status: d.status, redeemedOn: iso(d.redeemedOn), payPlan: (d.payPlanJson as PayPlan | null) ?? null } as Record<string, unknown>;
          const { restore, left: changed } = undoFields(current, u.before, u.after);
          const data: Record<string, unknown> = {};
          if ('status' in restore) data.status = restore.status;
          if ('redeemedOn' in restore) data.redeemedOn = restore.redeemedOn ? atNoon(String(restore.redeemedOn)) : null;
          if ('payPlan' in restore) data.payPlanJson = (restore.payPlan ?? Prisma.DbNull) as any;
          else if (r.kind === 'PLAN' && changed.includes('payPlan')) data.payPlanJson = (unpayPlan(current.payPlan as PayPlan | null, Number(r.amount)) ?? Prisma.DbNull) as any;
          if (changed.some(k => k !== 'payPlan')) left.push(`${partLabel(r)} — changed since, left as it is`);
          if (Object.keys(data).length) await tx.taxDefault.update({ where: { id: d.id }, data });
        }
      }
    }
    await tx.propertyTaxPayment.deleteMany({ where: { userId, groupId } });
    await tx.pendingOutflow.deleteMany({ where: { userId, sourceRef: `taxpay:${groupId}`, cleared: false } });
  });
  return { undone: rows.length, left };
}

/** The payments logged, newest first, each part with what it paid. */
export async function listTaxPayments(userId: string, propertyId?: string) {
  const rows = await db.propertyTaxPayment.findMany({
    where: { userId, ...(propertyId ? { propertyId } : {}) },
    orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    take: 300,
    select: { id: true, groupId: true, propertyId: true, kind: true, taxYear: true, installment: true, taxAssessmentId: true, taxDefaultId: true, amount: true, fee: true, date: true, method: true, confirmation: true, bankAccountId: true, notes: true, createdAt: true },
  });
  // A payment over several parcels: how many, so the property's own list can say so.
  const groups = await db.propertyTaxPayment.groupBy({ by: ['groupId'], where: { userId, groupId: { in: [...new Set(rows.map(r => r.groupId))] } }, _count: { _all: true }, _sum: { amount: true, fee: true } });
  const size = new Map(groups.map(g => [g.groupId, { parts: g._count._all, total: r2(Number(g._sum.amount ?? 0) + Number(g._sum.fee ?? 0)) }]));
  return rows.map(r => ({
    ...r, amount: Number(r.amount), fee: r.fee != null ? Number(r.fee) : null, date: iso(r.date)!, label: partLabel(r),
    groupParts: size.get(r.groupId)?.parts ?? 1, groupTotal: size.get(r.groupId)?.total ?? Number(r.amount),
  }));
}

const RECEIPT_PROMPT = `These pages are a property tax payment receipt or confirmation from a county tax collector (a web page, its email, a screenshot, or a printed receipt). Read it and answer with JSON only:
{
  "date": "YYYY-MM-DD the payment was made (or submitted)",
  "total": total charged, as a number,
  "confirmation": "the confirmation / receipt / transaction number",
  "method": "ECHECK" | "CARD" | "CHECK" | "CASH" | "OTHER" | null,
  "fee": any convenience or service fee added, as a number, else null,
  "paidFromLast4": "last 4 digits of the bank account or card it was paid from", else null,
  "lines": [ one per parcel and tax year paid: {
    "apn": "the parcel number exactly as printed (APN, parcel, PIN, folio, account)",
    "address": "the property (situs) address if printed",
    "taxYear": "the tax year as printed, e.g. 2026-27 or 2026",
    "installment": 1 | 2 | "both" | null,
    "kind": "installment" (a current year's installment(s)) | "plan" (a plan-of-redemption / installment plan payment on a defaulted year) | "redeem" (pays off a defaulted / prior year or redemption) | null,
    "defaultNumber": "the default / redemption number if printed",
    "amount": the amount paid for this line, as a number (penalties included, the fee not)
  } ]
}
Never invent a figure: null when a field is not on the page. One line per parcel and year; a line paying both installments is one line with "installment": "both".`;

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  if (!client) {
    if (!process.env.ANTHROPIC_API_KEY) throw fail('Reading a receipt needs the AI key (ANTHROPIC_API_KEY).', 503);
    client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  }
  return client;
}

/** Read a receipt's pages with the model (metered "tax-receipt-read"). */
export async function readTaxReceipt(files: { buf: Buffer; name: string }[]): Promise<ReceiptRead> {
  const { askClaude, jsonIn, needsJson } = await import('../ai/models');
  const { fileBlockForClaude } = await import('./pdfImportService');
  const blocks = await Promise.all(files.map(f => fileBlockForClaude(f.buf, f.name)));
  const { text } = await askClaude(anthropic(), {
    label: files.map(f => f.name).join(', ').slice(0, 80), feature: 'tax-receipt-read', maxTokens: 3000, check: needsJson,
    messages: [{ role: 'user', content: [...blocks, { type: 'text', text: RECEIPT_PROMPT }] }],
  });
  const raw = jsonIn(text);
  if (!raw) throw fail('Could not read a tax payment from those pages.', 422);
  const read = cleanReceipt(raw);
  if (!read.lines.length) throw fail('No parcel payments found on those pages.', 422);
  return read;
}

/** The receipt's lines as parts on the owner's parcels, and the bank account it names. */
export async function draftFromReceipt(userId: string, read: ReceiptRead): Promise<{ read: ReceiptRead; parts: DraftPart[]; unmatched: { line: ReceiptRead['lines'][number]; why: string }[]; bankAccountId: string | null }> {
  const [properties, years, defaults] = await Promise.all([
    db.property.findMany({ where: { userId }, select: { id: true, address: true, apn: true, state: true } }),
    db.taxAssessment.findMany({ where: { property: { userId } }, select: { id: true, propertyId: true, taxYear: true, apn: true, installment1Amount: true, installment2Amount: true, annualTaxAmount: true, installment1Paid: true, installment2Paid: true, installment2Due: true, property: { select: { state: true } } } }),
    db.taxDefault.findMany({ where: { property: { userId } }, select: { id: true, propertyId: true, taxYear: true, status: true, defaultNumber: true, payPlanJson: true } }),
  ]);
  const num = (v: unknown) => (v == null ? null : Number(v));
  const { parts, unmatched } = matchReceipt(read, {
    properties: properties.map(p => ({ id: p.id, address: p.address, apn: p.apn })),
    years: years.map(y => ({
      id: y.id, propertyId: y.propertyId, taxYear: y.taxYear, apn: y.apn, installment1Amount: num(y.installment1Amount), installment2Amount: num(y.installment2Amount),
      annualTaxAmount: num(y.annualTaxAmount), installment1Paid: iso(y.installment1Paid), installment2Paid: iso(y.installment2Paid), hasSecond: hasSecond(y, y.property.state),
    })),
    defaults: defaults.map(d => { const plan = d.payPlanJson as PayPlan | null; return { id: d.id, propertyId: d.propertyId, taxYear: d.taxYear, status: d.status, defaultNumber: d.defaultNumber, planBalance: plan?.balance ?? null, planInstallment: plan?.installment ?? null }; }),
  });
  const banks = read.paidFromLast4 ? await db.bankAccount.findMany({ where: { userId, last4: read.paidFromLast4, accountType: { not: 'CREDIT_CARD' }, isActive: true }, select: { id: true } }) : [];
  return { read, parts, unmatched, bankAccountId: banks.length === 1 ? banks[0].id : null };
}
