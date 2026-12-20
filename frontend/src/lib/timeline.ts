/**
 * The timeline's kinds and groups (the same lists as backend/src/lib/timeline.ts): what an owner logs — a call, a
 * text, something a tenant did or said — and the topics a list is filtered by.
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

export const WHO = [
  { key: 'TENANT', label: 'The tenant' },
  { key: 'OWNER', label: 'Us' },
  { key: 'MANAGER', label: 'Property manager' },
  { key: 'VENDOR', label: 'A vendor' },
  { key: 'NEIGHBOR', label: 'A neighbor' },
  { key: 'OTHER', label: 'Someone else' },
] as const;
export type Who = (typeof WHO)[number]['key'];

export const GROUPS = [
  { key: 'notes', label: 'Notes' },
  { key: 'payments', label: 'Payments' },
  { key: 'repairs', label: 'Repairs' },
  { key: 'notices', label: 'Notices' },
  { key: 'legal', label: 'Legal' },
  { key: 'lease', label: 'Lease' },
] as const;
export type TimelineGroup = (typeof GROUPS)[number]['key'];

export type TimelineSource =
  | 'NOTE' | 'PAYMENT' | 'PENDING_PAYMENT' | 'BOUNCED' | 'CHARGE' | 'DEPOSIT' | 'NOTICE' | 'REMINDER'
  | 'REPAIR' | 'REPAIR_UPDATE' | 'REPAIR_DONE' | 'LEGAL' | 'LEASE' | 'RENT_CHANGE';

export interface TimelineItem {
  id: string;
  source: TimelineSource;
  groups: TimelineGroup[];
  at: string;
  hasTime: boolean;
  title: string;
  detail: string | null;
  amount: number | null;
  propertyId: string | null;
  property: string | null;
  leaseId: string | null;
  tenantId: string | null;
  tenants: string[];
  who: string | null;
  kind: string | null;
  link: string | null;
  entryId?: string;
  /** A note's who and their name, as logged. */
  whoKey?: string | null;
  whoName?: string | null;
  files?: { id: string; title: string }[];
}

export interface TimelineFilter {
  propertyId?: string | null;
  leaseId?: string | null;
  tenantId?: string | null;
  groups?: TimelineGroup[];
  from?: string | null;
  to?: string | null;
  q?: string | null;
}

export const kindLabel = (k?: string | null) => NOTE_KINDS.find(n => n.key === k)?.label ?? 'Note';

const SOURCE_LABEL: Record<TimelineSource, string> = {
  NOTE: 'Note', PAYMENT: 'Payment', PENDING_PAYMENT: 'Pending', BOUNCED: 'Bounced', CHARGE: 'Charge', DEPOSIT: 'Deposit',
  NOTICE: 'Notice', REMINDER: 'Reminder', REPAIR: 'Repair', REPAIR_UPDATE: 'Repair', REPAIR_DONE: 'Repair',
  LEGAL: 'Legal', LEASE: 'Lease', RENT_CHANGE: 'Lease',
};
export const sourceLabel = (i: Pick<TimelineItem, 'source' | 'kind'>) => (i.source === 'NOTE' ? kindLabel(i.kind) : SOURCE_LABEL[i.source]);

/** The dot's color for each kind of item, on the dark cards. */
export function sourceTone(i: Pick<TimelineItem, 'source' | 'kind'>): string {
  switch (i.source) {
    case 'NOTE': return i.kind === 'COMPLAINT' || i.kind === 'VIOLATION' ? '#f87171' : '#F5A623';
    case 'PAYMENT': case 'DEPOSIT': return '#34d399';
    case 'PENDING_PAYMENT': return '#6ee7b7';
    case 'BOUNCED': case 'CHARGE': case 'NOTICE': case 'REMINDER': return '#f87171';
    case 'REPAIR': case 'REPAIR_UPDATE': case 'REPAIR_DONE': return '#60a5fa';
    case 'LEGAL': return '#c084fc';
    default: return '#9ca3af';
  }
}

/** The query string for a filter (the API's and the page address's). */
export function filterParams(f: TimelineFilter): Record<string, string> {
  const p: Record<string, string> = {};
  if (f.propertyId) p.propertyId = f.propertyId;
  if (f.leaseId) p.leaseId = f.leaseId;
  if (f.tenantId) p.tenantId = f.tenantId;
  if (f.groups?.length) p.groups = f.groups.join(',');
  if (f.from) p.from = f.from;
  if (f.to) p.to = f.to;
  if (f.q?.trim()) p.q = f.q.trim();
  return p;
}

const HOME_TZ = 'America/Los_Angeles';
/** The day an item happened (YYYY-MM-DD), in the home time zone when it has a time. */
export function dayOf(i: Pick<TimelineItem, 'at' | 'hasTime'>): string {
  if (!i.hasTime) return i.at.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: HOME_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(i.at));
}
/** "2:05 PM", or '' for an item with no time of day. */
export function timeOf(i: Pick<TimelineItem, 'at' | 'hasTime'>): string {
  if (!i.hasTime) return '';
  return new Intl.DateTimeFormat('en-US', { timeZone: HOME_TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(i.at));
}
/** The date and time fields of a form from an item's `at` (the time empty when it has none). */
export function formWhen(i: Pick<TimelineItem, 'at' | 'hasTime'>): { date: string; time: string } {
  if (!i.hasTime) return { date: i.at.slice(0, 10), time: '' };
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: HOME_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(i.at));
  const g = (t: string) => parts.find(p => p.type === t)?.value ?? '00';
  return { date: dayOf(i), time: `${g('hour')}:${g('minute')}` };
}
/** A form's date and time as the API takes them: a date alone, or the moment (the home time zone's wall time). */
export function whenOfForm(date: string, time: string): { occurredAt: string; hasTime: boolean } {
  if (!time) return { occurredAt: date, hasTime: false };
  // The wall time in the home time zone: find the UTC moment whose Pacific reading is date + time.
  const guess = new Date(`${date}T${time}:00Z`);
  const shown = new Intl.DateTimeFormat('en-CA', { timeZone: HOME_TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(guess);
  const g = (t: string) => Number(shown.find(p => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'));
  const offset = asUtc - guess.getTime();
  return { occurredAt: new Date(guess.getTime() - offset).toISOString(), hasTime: true };
}
