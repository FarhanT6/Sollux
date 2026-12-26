/**
 * What a notice is about, for saying it the way that kind of debt works (pure; routes/serviceNotices.ts):
 * a missed mortgage, student-loan or other loan payment, a credit card's minimum, HOA dues, property tax,
 * an insurance cancellation, or a utility's shut-off. A loan has no "shut-off date": what matters is how
 * late it is and what that leads to (late fees, credit reporting, default, foreclosure).
 *
 * And whether the "sender" Sollux read is really the owner: their own company, the property's address
 * written as a company ("1200-1210 Elm Grove Ln LLC"), the name rent is paid to, or their own name — the
 * addressee read as the sender, or the owner's own paper (a 3-day notice to a tenant) read as a notice to
 * them.
 */
import { sameStreetAddress } from './taxLookupReport';

export interface NoticeOrder { id: string; utilityAccountId: string | null; provider: string | null; accountLast4: string | null; kind: string; noticeDate: Date; cutoffDate: Date | null; createdAt: Date }

/**
 * Open notices a newer one of the same account takes the place of: a provider that sends a second shut-off notice (a
 * later date, what is still owed now) has replaced the first, and both were listed as urgent — one with its date
 * passed. The newest by the day it was sent stands. A past-due reminder never replaces a shut-off notice, and a newer
 * one that states no date does not hide a date still ahead. Not matched to an account: the same company and last 4.
 */
export function replacedNotices(open: NoticeOrder[], now = new Date()): { id: string; by: NoticeOrder }[] {
  const RANK: Record<string, number> = { PAST_DUE: 1, FINAL_NOTICE: 1, DISCONNECTION: 2 };
  const key = (n: NoticeOrder) => n.utilityAccountId ?? (n.accountLast4 && n.provider ? `${n.provider.toLowerCase().replace(/[^a-z0-9]/g, '')}:${n.accountLast4}` : null);
  const sent = (n: NoticeOrder) => n.noticeDate.toISOString().slice(0, 10);
  const newer = (a: NoticeOrder, b: NoticeOrder) =>
    sent(b).localeCompare(sent(a)) || (b.cutoffDate?.getTime() ?? 0) - (a.cutoffDate?.getTime() ?? 0) || b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id);
  const groups = new Map<string, NoticeOrder[]>();
  for (const n of open) { const k = key(n); if (k) groups.set(k, [...(groups.get(k) ?? []), n]); }
  const today = new Date(now.toISOString().slice(0, 10)).getTime();
  const out: { id: string; by: NoticeOrder }[] = [];
  for (const list of groups.values()) {
    const sorted = [...list].sort(newer);
    sorted.forEach((n, i) => {
      const by = sorted.slice(0, i).find(x => {
        // A policy's cancellation is replaced only by another cancellation; a shut-off, by another shut-off.
        if (n.kind === 'CANCELLATION' || x.kind === 'CANCELLATION') { if (n.kind !== x.kind) return false; }
        else if ((RANK[x.kind] ?? 1) < (RANK[n.kind] ?? 1)) return false;
        return !(n.cutoffDate && n.cutoffDate.getTime() >= today && !x.cutoffDate);
      });
      if (by) out.push({ id: n.id, by });
    });
  }
  return out;
}

export type NoticeAccountKind = 'MORTGAGE' | 'STUDENT_LOAN' | 'LOAN' | 'CREDIT_CARD' | 'HOA' | 'INSURANCE' | 'TAXES' | 'UTILITY';

const STUDENT = /mohela|nelnet|aidvantage|edfinancial|navient|great lakes|fedloan|student|ecsi|sallie mae|earnest|sofi/i;
const MORTGAGE = /mortgage|home loans?|mr\.? cooper|rocket|pennymac|loancare|newrez|shellpoint|freedom mortgage|cenlar|dovenmuehle|carrington|lakeview|nationstar|servicing/i;

export function noticeAccountKind(a: { category?: string | null; providerName?: string | null; serviceLabel?: string | null; loanType?: string | null } | null): NoticeAccountKind {
  if (!a) return 'UTILITY';
  const name = `${a.providerName ?? ''} ${a.serviceLabel ?? ''}`;
  switch (a.category) {
    case 'CREDIT_CARD': return 'CREDIT_CARD';
    case 'HOA': return 'HOA';
    case 'INSURANCE': return 'INSURANCE';
    case 'TAXES': return 'TAXES';
    case 'LOAN':
      if (a.loanType === 'STUDENT' || STUDENT.test(name)) return 'STUDENT_LOAN';
      if (a.loanType === 'MORTGAGE' || a.loanType === 'HELOC' || a.loanType === 'DSCR' || MORTGAGE.test(name)) return 'MORTGAGE';
      return 'LOAN';
    default: return 'UTILITY';
  }
}

/**
 * The day the account first went past due, from its bills (newest first): the newest bill's carried past due
 * is the oldest bills' charges it still owes, so it went past due on the due date of the oldest of them.
 * Null when the newest bill carries nothing.
 */
export function pastDueSince(bills: { dueDate: Date | null; amountDue: number | null; trueUpDeferred?: number | null; pastDueCarried: number | null }[]): Date | null {
  const [newest, ...older] = bills;
  const owed = newest?.pastDueCarried ?? 0;
  if (!newest || owed <= 1) return null;
  let sum = 0;
  let since: Date | null = null;
  for (const b of older) {
    if (!b.dueDate) continue;
    sum += Math.max(0, (b.amountDue ?? 0) - (b.trueUpDeferred ?? 0));
    since = b.dueDate;
    if (sum >= owed - 1) break;
  }
  return since;
}

const ENTITY = /\b(llc|l\.l\.c\.|inc|incorporated|corp|corporation|co|company|lp|llp|ltd|trust|holdings|properties|property|investments?|group|partners)\b\.?/gi;
const norm = (s: string) => s.toUpperCase().replace(/&/g, ' AND ').replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * The owner's own name in the "sender" of a notice: a property's owner entity, the property's address written
 * as a company, the name rent is paid to, or their own name. Gives which, and the property it points to.
 */
export function ownSender(provider: string | null | undefined, owner: {
  fullName?: string | null; payableTo?: string | null;
  properties: { id: string; label: string; address: string; ownerEntity: string | null }[];
}): { name: string; why: 'entity' | 'address' | 'payable-to' | 'owner'; propertyId: string | null; property: string | null } | null {
  if (!provider?.trim()) return null;
  const p = norm(provider);
  for (const prop of owner.properties) {
    if (prop.ownerEntity && norm(prop.ownerEntity) === p) return { name: provider, why: 'entity', propertyId: prop.id, property: prop.label };
  }
  // "1200-1210 Elm Grove Ln LLC": a company named for the property's address.
  if (ENTITY.test(provider)) {
    ENTITY.lastIndex = 0;
    const bare = provider.replace(ENTITY, ' ').replace(/[,.]/g, ' ').replace(/\s+/g, ' ').trim();
    ENTITY.lastIndex = 0;
    if (/^\d/.test(bare)) {
      const prop = owner.properties.find(x => sameStreetAddress(x.address, bare));
      if (prop) return { name: provider, why: 'address', propertyId: prop.id, property: prop.label };
    }
  }
  ENTITY.lastIndex = 0;
  if (owner.payableTo && norm(owner.payableTo) === p) return { name: provider, why: 'payable-to', propertyId: null, property: null };
  if (owner.fullName && norm(owner.fullName) === p) return { name: provider, why: 'owner', propertyId: null, property: null };
  return null;
}

/** A landlord's notice to a tenant — the owner's own paper, never a notice to them. */
export const TENANT_NOTICE = /pay rent or quit|notice to pay rent|notice to quit|(3|three)[\s-]*day notice|notice of (rent increase|termination of tenancy)|notice to perform covenant|notice of belief of abandonment/i;
