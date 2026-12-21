/**
 * The sender names Sollux learns for a tenant: applying a transfer saves the sender as one of the lease's payer names
 * (lease_payment_aliases), so their next payment is logged without asking; moving it to another tenant, or undoing
 * it, takes that back. Used by Incoming payments (routes/transactions.ts) and a rent payment moved to another tenant
 * (routes/rentPayments.ts).
 */
import { db } from '../config/db';
import { matchLease } from './transactionMatchService';

/**
 * Applying a payment teaches Sollux the sender: the name becomes one of the
 * lease's payment aliases, so the next payment from them is logged without
 * asking. A clean name only: an email's payer, or the name inside a bank
 * descriptor; the rest of a descriptor ("REF # 123") is not a name.
 */
const LEARNED = 'Learned from a payment matched to this tenant';

/** The sender's name in a transaction: an email's payer, or the name between FROM and ON in a bank descriptor ("ZELLE FROM JANE SAMPLE ON 10/01 REF # ..."). */
export function senderName(name: string | null, source: string | null): string | null {
  // An email's payer and the name on a check are names already; a bank descriptor holds one between FROM and ON.
  const raw = source === 'email' || source === 'check' ? name : /\bfrom\s+(.+?)\s+on\s+\d/i.exec(name ?? '')?.[1];
  const clean = (raw ?? '').trim();
  return !clean || /\d/.test(clean) || clean.split(/\s+/).length > 6 ? null : clean;
}

/** True when the name was saved as a new payer name (so whoever learned it can forget it again). */
export async function learnSender(leaseId: string, name: string | null, source: string | null): Promise<boolean> {
  const clean = senderName(name, source);
  if (!clean) return false;
  // Already recognised as this tenant (their own name or a saved payer): nothing to learn.
  const already = await matchLease(clean, (await db.lease.findUnique({ where: { id: leaseId }, select: { unit: { select: { property: { select: { userId: true } } } } } }))?.unit.property.userId ?? '');
  if (already?.leaseId === leaseId && already.exact) return false;
  // The sender is someone else's whole name — a manager or relative who is a
  // tenant elsewhere, paying for this one. Saving it here would send all of
  // their own rent to this lease; the memo's unit routes theirs (matchPayer).
  if (already && already.leaseId !== leaseId && already.exact) return false;
  const known = await db.leasePaymentAlias.findFirst({ where: { leaseId, name: { equals: clean, mode: 'insensitive' } }, select: { id: true } });
  if (known) return false;
  return !!(await db.leasePaymentAlias.create({ data: { leaseId, name: clean, note: LEARNED } }).catch(() => null));
}

/** Undo learnSender when a payment is moved off a tenant it was wrongly matched to. Names the owner typed are kept. */
export async function forgetSender(leaseId: string, name: string | null, source: string | null) {
  const clean = senderName(name, source);
  if (clean) await db.leasePaymentAlias.deleteMany({ where: { leaseId, note: LEARNED, name: { equals: clean, mode: 'insensitive' } } });
}

