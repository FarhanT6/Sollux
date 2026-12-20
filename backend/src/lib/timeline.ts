/**
 * The timeline: what happened at a property or with a tenant, in one list — what the owner logged (a call, a text,
 * something a tenant did or said) beside what Sollux's records say happened (payments, late fees, notices, repairs,
 * legal steps, move-in and rent changes). The pure parts: the kinds, the groups an item is filtered by, search, the
 * CSV. services/timeline.ts gathers the items. The same kinds and groups in frontend/src/lib/timeline.ts.
 */

export const NOTE_KINDS = [
  { key: 'CALL', label: 'Phone call' },
  { key: 'TEXT', label: 'Text message' },
  { key: 'EMAIL', label: 'Email' },
  { key: 'IN_PERSON', label: 'In person' },
  { key: 'VISIT', label: 'Visit to the property' },
  { key: 'COMPLAINT', label: 'Complaint' },
  { key: 'VIOLATION', label: 'Lease violation' },
  { key: 'AGREEMENT', label: 'Agreement or promise' },
  { key: 'INSPECTION', label: 'Inspection' },
  { key: 'REPAIR', label: 'Repair or work order' },
  { key: 'PAYMENT', label: 'About rent or a payment' },
  { key: 'NOTE', label: 'Note' },
] as const;
export type NoteKind = (typeof NOTE_KINDS)[number]['key'];
export const NOTE_KIND_KEYS = NOTE_KINDS.map(k => k.key) as unknown as [NoteKind, ...NoteKind[]];

export const WHO = [
  { key: 'TENANT', label: 'The tenant' },
  { key: 'OWNER', label: 'Us' },
  { key: 'MANAGER', label: 'Property manager' },
  { key: 'VENDOR', label: 'A vendor' },
  { key: 'NEIGHBOR', label: 'A neighbor' },
  { key: 'OTHER', label: 'Someone else' },
] as const;
export type Who = (typeof WHO)[number]['key'];
export const WHO_KEYS = WHO.map(k => k.key) as unknown as [Who, ...Who[]];

export const GROUPS = [
  { key: 'notes', label: 'Notes' },
  { key: 'payments', label: 'Payments' },
  { key: 'repairs', label: 'Repairs' },
  { key: 'notices', label: 'Notices' },
  { key: 'legal', label: 'Legal' },
  { key: 'lease', label: 'Lease' },
] as const;
export type TimelineGroup = (typeof GROUPS)[number]['key'];
export const GROUP_KEYS = GROUPS.map(g => g.key) as unknown as [TimelineGroup, ...TimelineGroup[]];

export type TimelineSource =
  | 'NOTE' | 'PAYMENT' | 'PENDING_PAYMENT' | 'BOUNCED' | 'CHARGE' | 'DEPOSIT' | 'NOTICE' | 'REMINDER'
  | 'REPAIR' | 'REPAIR_UPDATE' | 'REPAIR_DONE' | 'LEGAL' | 'LEASE' | 'RENT_CHANGE';

export interface TimelineItem {
  id: string;
  source: TimelineSource;
  /** Every group it is listed under: a note about a payment is a note and a payment. */
  groups: TimelineGroup[];
  /** ISO; a date alone is at midnight UTC with hasTime false. */
  at: string;
  hasTime: boolean;
  title: string;
  detail: string | null;
  amount: number | null;
  propertyId: string | null;
  property: string | null;
  leaseId: string | null;
  tenantId: string | null;
  /** The tenants it concerns. */
  tenants: string[];
  /** Who said or did it, in words ("The tenant", "A neighbor — Pat"). */
  who: string | null;
  /** A note's kind (NOTE_KINDS), else null. */
  kind: string | null;
  /** The app page that holds it. */
  link: string | null;
  /** A note the owner logged: it can be edited, and its files. */
  entryId?: string;
  /** A note's who and their name, as logged (for changing it). */
  whoKey?: string | null;
  whoName?: string | null;
  files?: { id: string; title: string }[];
}

export const kindLabel = (k?: string | null) => NOTE_KINDS.find(n => n.key === k)?.label ?? 'Note';
export function whoLabel(who?: string | null, name?: string | null): string | null {
  const base = WHO.find(w => w.key === who)?.label ?? null;
  const n = name?.trim();
  if (base && n) return `${base} — ${n}`;
  return base ?? (n || null);
}

/** A logged note's groups: Notes, and the topic it is about. */
export function noteGroups(kind?: string | null): TimelineGroup[] {
  if (kind === 'PAYMENT') return ['notes', 'payments'];
  if (kind === 'REPAIR' || kind === 'INSPECTION') return ['notes', 'repairs'];
  if (kind === 'VIOLATION') return ['notes', 'notices'];
  return ['notes'];
}

/** Words typed in the search box: each must appear in the item's title, detail, who, property or tenants. */
export function matchesQuery(item: TimelineItem, q?: string | null): boolean {
  const words = (q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [item.title, item.detail, item.who, item.property, ...item.tenants, item.kind ? kindLabel(item.kind) : null]
    .filter(Boolean).join(' ').toLowerCase();
  return words.every(w => hay.includes(w));
}

/** Newest first; on one day, the one with a time after the ones without. */
export function sortTimeline(items: TimelineItem[]): TimelineItem[] {
  return [...items].sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

const SOURCE_LABEL: Record<TimelineSource, string> = {
  NOTE: 'Note', PAYMENT: 'Payment', PENDING_PAYMENT: 'Payment pending', BOUNCED: 'Bounced', CHARGE: 'Charge', DEPOSIT: 'Deposit',
  NOTICE: 'Notice', REMINDER: 'Reminder', REPAIR: 'Repair', REPAIR_UPDATE: 'Repair', REPAIR_DONE: 'Repair',
  LEGAL: 'Legal', LEASE: 'Lease', RENT_CHANGE: 'Lease',
};
export const sourceLabel = (i: TimelineItem) => (i.source === 'NOTE' ? kindLabel(i.kind) : SOURCE_LABEL[i.source]);

/** "2026-12-03" or "2026-12-03 14:05" in the home time zone. */
export function whenText(i: Pick<TimelineItem, 'at' | 'hasTime'>, tz = 'America/Los_Angeles'): string {
  if (!i.hasTime) return i.at.slice(0, 10);
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(i.at));
  const g = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}

export function timelineCsv(items: TimelineItem[], tz?: string): string {
  const cell = (v: string | number | null) => {
    const s = v == null ? '' : typeof v === 'number' ? v.toFixed(2) : v;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [['When', 'Kind', 'What happened', 'Details', 'Amount', 'Who', 'Property', 'Tenant']];
  for (const i of items) rows.push([whenText(i, tz), sourceLabel(i), i.title, i.detail ?? '', i.amount == null ? '' : i.amount.toFixed(2), i.who ?? '', i.property ?? '', i.tenants.join(', ')]);
  return rows.map(r => r.map(cell).join(',')).join('\n') + '\n';
}
