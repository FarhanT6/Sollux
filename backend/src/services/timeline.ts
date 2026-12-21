/**
 * The timeline's items (lib/timeline.ts): what the owner logged and what the records say happened, for the whole
 * portfolio, one property, one lease or one tenant, between two dates. Each is gathered from the table that holds it —
 * timeline_entries, rent_payments, rent_charges, lease_deposits, rent_notices, message_drafts (reminders sent),
 * maintenance_requests and their updates, legal events, leases and rent changes — and its PDF for printing or handing
 * over (a record of what a tenant said and did is what an eviction or a dispute asks for).
 */
import { PDFDocument, PDFFont, StandardFonts, rgb, type PDFPage } from 'pdf-lib';
import { db } from '../config/db';
import { addDaysIso, dueDateOf, homeToday } from '../lib/rentDueState';
import { chargeLabel } from '../lib/rentChargeKinds';
import { methodLabel } from '../lib/rentLedger';
import {
  matchesQuery, noteGroups, sortTimeline, sourceLabel, whenText, whoLabel, kindLabel,
  type TimelineGroup, type TimelineItem,
} from '../lib/timeline';

export interface TimelineFilter {
  propertyId?: string | null;
  leaseId?: string | null;
  tenantId?: string | null;
  groups?: TimelineGroup[] | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
}

const MAX_ITEMS = 2000;
const usd = (n: number) => `$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthName = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const dayIso = (d: Date) => d.toISOString().slice(0, 10);
const atDay = (iso: string) => `${iso}T00:00:00.000Z`;
const words = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, ' ');

/** The range asked for: a lease's or a tenant's whole history, else the last year. */
export function timelineRange(f: TimelineFilter, today = homeToday()): { from: string; to: string } {
  const ok = (v?: string | null) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
  const to = ok(f.to) ?? today;
  const from = ok(f.from) ?? (f.leaseId || f.tenantId ? '2000-01-01' : addDaysIso(today, -365));
  return { from, to };
}

export async function timelineItems(userId: string, f: TimelineFilter): Promise<{ items: TimelineItem[]; from: string; to: string; truncated: boolean } | null> {
  const { from, to } = timelineRange(f);
  const fromD = new Date(atDay(from));
  const toD = new Date(`${to}T23:59:59.999Z`);
  const inRange = { gte: fromD, lte: toD };
  const want = (g: TimelineGroup) => !f.groups?.length || f.groups.includes(g);

  // The scope: the leases it covers (with their property and tenants), and the property.
  if (f.propertyId && !(await db.property.findFirst({ where: { id: f.propertyId, userId }, select: { id: true } }))) return null;
  let tenantLeaseIds: string[] | null = null;
  if (f.tenantId) {
    const t = await db.tenant.findFirst({ where: { id: f.tenantId, userId }, select: { leaseTenants: { select: { leaseId: true } } } });
    if (!t) return null;
    tenantLeaseIds = t.leaseTenants.map(lt => lt.leaseId);
  }
  const leases = await db.lease.findMany({
    where: {
      unit: { property: { userId }, ...(f.propertyId ? { propertyId: f.propertyId } : {}) },
      ...(f.leaseId ? { id: f.leaseId } : tenantLeaseIds ? { id: { in: tenantLeaseIds } } : {}),
    },
    select: {
      id: true, startDate: true, endDate: true, status: true, endReason: true, rentAmount: true, rentDueDay: true, lateFeeGraceDays: true,
      unit: { select: { unitLabel: true, property: { select: { id: true, nickname: true, address: true } } } },
      leaseTenants: { select: { tenantId: true, tenant: { select: { fullName: true } } } },
    },
  });
  if (f.leaseId && !leases.length) return null;
  const leaseIds = leases.map(l => l.id);
  const leaseOf = new Map(leases.map(l => [l.id, l]));
  const scoped = !!(f.leaseId || f.tenantId);
  const propName = (p?: { nickname: string | null; address: string } | null) => (p ? p.nickname || p.address : null);
  const base = (leaseId: string | null, propertyId?: string | null): Pick<TimelineItem, 'propertyId' | 'property' | 'leaseId' | 'tenantId' | 'tenants'> => {
    const l = leaseId ? leaseOf.get(leaseId) : null;
    const pid = l?.unit.property.id ?? propertyId ?? null;
    const unit = l && l.unit.unitLabel && !/^(main|house|home)$/i.test(l.unit.unitLabel) ? ` · ${l.unit.unitLabel}` : '';
    return {
      propertyId: pid,
      property: l ? `${propName(l.unit.property)}${unit}` : propertyId ? propNames.get(propertyId) ?? null : null,
      leaseId: l?.id ?? leaseId ?? null,
      tenantId: l?.leaseTenants[0]?.tenantId ?? null,
      tenants: l ? l.leaseTenants.map(lt => lt.tenant.fullName) : [],
    };
  };
  const propNames = new Map<string, string>();
  for (const l of leases) propNames.set(l.unit.property.id, propName(l.unit.property)!);
  const items: TimelineItem[] = [];

  // What the owner logged.
  if (want('notes') || want('payments') || want('repairs') || want('notices')) {
    const entries = await db.timelineEntry.findMany({
      where: {
        userId, occurredAt: inRange,
        ...(f.propertyId ? { propertyId: f.propertyId } : {}),
        ...(f.leaseId ? { leaseId: f.leaseId } : f.tenantId ? { OR: [{ tenantId: f.tenantId }, { leaseId: { in: leaseIds } }] } : {}),
      },
      orderBy: { occurredAt: 'desc' },
      take: MAX_ITEMS,
    });
    const missing = [...new Set(entries.map(e => e.propertyId).filter((p): p is string => !!p && !propNames.has(p)))];
    if (missing.length) for (const p of await db.property.findMany({ where: { id: { in: missing }, userId }, select: { id: true, nickname: true, address: true } })) propNames.set(p.id, propName(p)!);
    const files = entries.length
      ? await db.document.findMany({ where: { userId, linkedType: 'TimelineEntry', linkedId: { in: entries.map(e => e.id) } }, select: { id: true, title: true, linkedId: true }, orderBy: { createdAt: 'asc' } })
      : [];
    const tenantNames = new Map<string, string>();
    const strayTenants = [...new Set(entries.filter(e => e.tenantId && !e.leaseId).map(e => e.tenantId!))];
    if (strayTenants.length) for (const t of await db.tenant.findMany({ where: { id: { in: strayTenants }, userId }, select: { id: true, fullName: true } })) tenantNames.set(t.id, t.fullName);
    for (const e of entries) {
      const groups = noteGroups(e.kind).filter(want);
      if (!groups.length) continue;
      const b = base(e.leaseId, e.propertyId);
      items.push({
        id: `note:${e.id}`, source: 'NOTE', groups, at: e.occurredAt.toISOString(), hasTime: e.hasTime,
        title: e.title, detail: e.detail, amount: null, ...b,
        tenantId: e.tenantId ?? b.tenantId, tenants: b.tenants.length ? b.tenants : e.tenantId && tenantNames.has(e.tenantId) ? [tenantNames.get(e.tenantId)!] : [],
        who: whoLabel(e.who, e.whoName), kind: e.kind,
        link: e.leaseId ? `/timeline?lease=${e.leaseId}` : e.propertyId ? `/timeline?property=${e.propertyId}` : null,
        entryId: e.id, whoKey: e.who, whoName: e.whoName, files: files.filter(d => d.linkedId === e.id).map(d => ({ id: d.id, title: d.title })),
      });
    }
  }

  if (leaseIds.length && want('payments')) {
    const [payments, charges, deposits, bounced] = await Promise.all([
      db.rentPayment.findMany({ where: { leaseId: { in: leaseIds }, paidDate: inRange }, select: { id: true, leaseId: true, amount: true, appliedToArrears: true, periodDate: true, paidDate: true, method: true, status: true, notes: true, applyTo: true, expectedDate: true } }),
      db.rentCharge.findMany({ where: { leaseId: { in: leaseIds } }, select: { id: true, leaseId: true, amount: true, periodDate: true, kind: true, note: true, chargedOn: true } }),
      db.leaseDeposit.findMany({ where: { leaseId: { in: leaseIds }, paidDate: inRange }, select: { id: true, leaseId: true, amount: true, paidDate: true, method: true, notes: true } }),
      db.bouncedRentPayment.findMany({ where: { leaseId: { in: leaseIds }, returnedOn: inRange }, select: { id: true, leaseId: true, amount: true, paidDate: true, returnedOn: true, method: true, reason: true, bankFee: true, tenantFee: true } }),
    ]);
    // A payment that bounced: when it came back (services/bouncedRent.ts).
    const REASON: Record<string, string> = { NSF: 'not enough money in their account', STOP_PAYMENT: 'they stopped payment', ACCOUNT_CLOSED: 'their account is closed' };
    for (const b of bounced) {
      const how = methodLabel(b.method);
      items.push({
        id: `bounced:${b.id}`, source: 'BOUNCED', groups: ['payments'], at: atDay(dayIso(b.returnedOn)), hasTime: false,
        title: `${b.method === 'MONEY_ORDER' ? 'Money order' : ['CHECK', 'BANK_DEPOSIT'].includes(b.method) ? 'Check' : 'Payment'} bounced · ${usd(Number(b.amount))}${how ? ` · ${how}` : ''}`,
        detail: [`paid ${dayIso(b.paidDate)}`, b.reason ? REASON[b.reason] ?? null : null, b.tenantFee ? `${usd(Number(b.tenantFee))} returned-payment fee charged` : null, b.bankFee ? `bank's fee ${usd(Number(b.bankFee))}` : null].filter(Boolean).join(' · ') || null,
        amount: Number(b.amount), ...base(b.leaseId), who: null, kind: null, link: `/tenants/ledger/${b.leaseId}`,
      });
    }
    for (const p of payments) {
      const how = methodLabel(p.method);
      const amount = Number(p.amount);
      const toBack = Number(p.appliedToArrears);
      const toward = p.applyTo === 'HISTORY' ? `for ${monthName(p.periodDate)} (marked paid to date)`
        : toBack > 0.005 && amount - toBack > 0.005 ? `${usd(toBack)} toward back rent, ${usd(amount - toBack)} for ${monthName(p.periodDate)}`
        : toBack > 0.005 ? 'toward back rent' : `for ${monthName(p.periodDate)}`;
      const pending = p.status !== 'RECEIVED';
      items.push({
        id: `payment:${p.id}`, source: pending ? 'PENDING_PAYMENT' : 'PAYMENT', groups: ['payments'], at: atDay(dayIso(p.paidDate)), hasTime: false,
        title: pending ? `Payment pending · ${usd(amount)}${how ? ` · ${how}` : ''}` : p.method === 'CREDIT' ? `Credit toward rent · ${usd(amount)}` : `Rent received · ${usd(amount)}${how ? ` · ${how}` : ''}`,
        detail: [toward, pending && p.expectedDate ? `expected ${dayIso(p.expectedDate)}` : null, p.notes?.trim()].filter(Boolean).join(' · ') || null,
        amount, ...base(p.leaseId), who: null, kind: null, link: `/tenants/ledger/${p.leaseId}`,
      });
    }
    for (const c of charges) {
      const l = leaseOf.get(c.leaseId)!;
      const late = !c.kind || c.kind === 'LATE_FEE';
      const on = c.chargedOn ? dayIso(c.chargedOn) : late ? addDaysIso(dueDateOf(dayIso(c.periodDate).slice(0, 7), l.rentDueDay), (l.lateFeeGraceDays ?? 0) + 1) : dayIso(c.periodDate);
      if (on < from || on > to) continue;
      items.push({
        id: `charge:${c.id}`, source: 'CHARGE', groups: ['payments'], at: atDay(on), hasTime: false,
        title: late ? `Late fee charged · ${usd(Number(c.amount))}` : `${chargeLabel(c.kind, c.note)} · ${usd(Number(c.amount))}`,
        detail: late ? `${monthName(c.periodDate)} rent` : null, amount: Number(c.amount), ...base(c.leaseId), who: null, kind: null, link: `/tenants/ledger/${c.leaseId}`,
      });
    }
    for (const d of deposits) {
      const how = methodLabel(d.method);
      items.push({
        id: `deposit:${d.id}`, source: 'DEPOSIT', groups: ['payments'], at: atDay(dayIso(d.paidDate)), hasTime: false,
        title: `Security deposit received · ${usd(Number(d.amount))}${how ? ` · ${how}` : ''}`, detail: d.notes?.trim() || null,
        amount: Number(d.amount), ...base(d.leaseId), who: null, kind: null, link: `/tenants/ledger/${d.leaseId}`,
      });
    }
  }

  if (leaseIds.length && want('notices')) {
    const [notices, reminders] = await Promise.all([
      db.rentNotice.findMany({ where: { leaseId: { in: leaseIds }, noticeDate: inRange }, select: { id: true, leaseId: true, noticeDate: true, totalDue: true } }),
      db.messageDraft.findMany({ where: { userId, leaseId: { in: leaseIds }, status: 'SENT', sentAt: inRange }, select: { id: true, leaseId: true, kind: true, sentAt: true, amountDue: true, toName: true, subject: true } }),
    ]);
    for (const n of notices) items.push({
      id: `notice:${n.id}`, source: 'NOTICE', groups: ['notices'], at: atDay(dayIso(n.noticeDate)), hasTime: false,
      title: `3-day notice to pay rent or quit served · ${usd(Number(n.totalDue))}`, detail: null, amount: Number(n.totalDue),
      ...base(n.leaseId), who: 'Us', kind: null, link: `/notices/${n.id}`,
    });
    for (const m of reminders) items.push({
      id: `reminder:${m.id}`, source: 'REMINDER', groups: ['notices'], at: m.sentAt!.toISOString(), hasTime: true,
      title: m.kind === 'FIRM' ? 'Late rent notice sent' : 'Rent reminder sent', detail: [m.subject, m.amountDue != null ? `${usd(Number(m.amountDue))} due` : null].filter(Boolean).join(' · ') || null,
      amount: m.amountDue == null ? null : Number(m.amountDue), ...base(m.leaseId), who: 'Us', kind: null, link: m.leaseId ? `/tenants/ledger/${m.leaseId}` : null,
    });
  }

  if (want('repairs')) {
    const tenantIds = f.tenantId ? [f.tenantId] : [];
    const requests = await db.maintenanceRequest.findMany({
      where: {
        ownerUserId: userId,
        ...(f.propertyId ? { propertyId: f.propertyId } : {}),
        ...(scoped ? { OR: [{ leaseId: { in: leaseIds } }, ...(tenantIds.length ? [{ tenantId: { in: tenantIds } }] : [])] } : {}),
      },
      select: { id: true, propertyId: true, leaseId: true, title: true, description: true, status: true, urgency: true, createdAt: true, completedAt: true, createdBy: true, vendor: true, cost: true, scheduledFor: true,
        updates: { where: { createdAt: inRange }, select: { id: true, author: true, body: true, createdAt: true } } },
    });
    const missing = [...new Set(requests.map(r => r.propertyId).filter(p => !propNames.has(p)))];
    if (missing.length) for (const p of await db.property.findMany({ where: { id: { in: missing }, userId }, select: { id: true, nickname: true, address: true } })) propNames.set(p.id, propName(p)!);
    for (const r of requests) {
      const b = base(r.leaseId, r.propertyId);
      if (r.createdAt >= fromD && r.createdAt <= toD) items.push({
        id: `repair:${r.id}`, source: 'REPAIR', groups: ['repairs'], at: r.createdAt.toISOString(), hasTime: true,
        title: `${r.createdBy === 'TENANT' ? 'Repair requested by the tenant' : 'Repair opened'}: ${r.title}`,
        detail: [r.description?.trim(), r.urgency && r.urgency !== 'ROUTINE' ? words(r.urgency) : null].filter(Boolean).join(' · ') || null,
        amount: null, ...b, who: r.createdBy === 'TENANT' ? 'The tenant' : 'Us', kind: null, link: `/repairs/${r.id}`,
      });
      for (const u of r.updates) items.push({
        id: `repair-update:${u.id}`, source: 'REPAIR_UPDATE', groups: ['repairs'], at: u.createdAt.toISOString(), hasTime: true,
        title: `${u.author === 'TENANT' ? 'The tenant wrote' : 'You wrote'} on “${r.title}”`, detail: u.body,
        amount: null, ...b, who: u.author === 'TENANT' ? 'The tenant' : 'Us', kind: null, link: `/repairs/${r.id}`,
      });
      if (r.completedAt && r.completedAt >= fromD && r.completedAt <= toD) items.push({
        id: `repair-done:${r.id}`, source: 'REPAIR_DONE', groups: ['repairs'], at: r.completedAt.toISOString(), hasTime: true,
        title: `Repair completed: ${r.title}`, detail: [r.vendor ? `by ${r.vendor}` : null, r.cost != null ? usd(Number(r.cost)) : null].filter(Boolean).join(' · ') || null,
        amount: r.cost == null ? null : Number(r.cost), ...b, who: null, kind: null, link: `/repairs/${r.id}`,
      });
    }
  }

  if (want('legal')) {
    const matters = await db.legalMatter.findMany({
      where: { userId, ...(f.propertyId ? { propertyId: f.propertyId } : {}), ...(scoped ? { leaseId: { in: leaseIds } } : {}) },
      select: { id: true, title: true, propertyId: true, leaseId: true, filedDate: true, caseNumber: true, events: { where: { date: inRange }, select: { id: true, date: true, eventType: true, title: true, notes: true, outcome: true, isCompleted: true } } },
    });
    for (const m of matters) {
      const b = base(m.leaseId, m.propertyId);
      const link = m.propertyId ? `/portfolio/${m.propertyId}?tab=Legal` : '/legal';
      if (m.filedDate && m.filedDate >= fromD && m.filedDate <= toD) items.push({
        id: `legal-filed:${m.id}`, source: 'LEGAL', groups: ['legal'], at: atDay(dayIso(m.filedDate)), hasTime: false,
        title: `Case filed: ${m.title}`, detail: m.caseNumber ? `Case ${m.caseNumber}` : null, amount: null, ...b, who: null, kind: null, link,
      });
      for (const e of m.events) items.push({
        id: `legal:${e.id}`, source: 'LEGAL', groups: ['legal'], at: atDay(dayIso(e.date)), hasTime: false,
        title: `${e.isCompleted ? '' : 'Scheduled — '}${e.title}`, detail: [m.title, e.notes?.trim(), e.outcome?.trim()].filter(Boolean).join(' · ') || null,
        amount: null, ...b, who: null, kind: null, link,
      });
    }
  }

  if (leaseIds.length && want('lease')) {
    const changes = await db.rentChange.findMany({ where: { leaseId: { in: leaseIds }, effectiveDate: inRange }, select: { id: true, leaseId: true, effectiveDate: true, previousAmount: true, newAmount: true, note: true } });
    const today = homeToday();
    for (const l of leases) {
      const start = l.startDate ? dayIso(l.startDate) : null;
      if (start && start >= from && start <= to) items.push({
        id: `lease-start:${l.id}`, source: 'LEASE', groups: ['lease'], at: atDay(start), hasTime: false,
        title: 'Lease began', detail: `${usd(Number(l.rentAmount))} a month`, amount: null, ...base(l.id), who: null, kind: null, link: `/tenants/ledger/${l.id}`,
      });
      const end = l.endDate ? dayIso(l.endDate) : null;
      if (end && end >= from && end <= to && end <= today && (l.status === 'ENDED' || l.status === 'TERMINATED')) items.push({
        id: `lease-end:${l.id}`, source: 'LEASE', groups: ['lease'], at: atDay(end), hasTime: false,
        title: l.endReason === 'EVICTED' ? 'Evicted — possession back' : l.endReason === 'MOVED_OUT' ? 'Moved out during the eviction' : l.status === 'TERMINATED' ? 'Lease terminated' : 'Lease ended', detail: null, amount: null, ...base(l.id), who: null, kind: null, link: `/tenants/ledger/${l.id}`,
      });
    }
    for (const c of changes) items.push({
      id: `rent-change:${c.id}`, source: 'RENT_CHANGE', groups: ['lease'], at: atDay(dayIso(c.effectiveDate)), hasTime: false,
      title: `Rent changed to ${usd(Number(c.newAmount))} a month`, detail: [c.previousAmount != null ? `from ${usd(Number(c.previousAmount))}` : null, c.note && c.note !== 'Updated via edit' ? c.note : null].filter(Boolean).join(' · ') || null,
      amount: Number(c.newAmount), ...base(c.leaseId), who: null, kind: null, link: `/tenants/ledger/${c.leaseId}`,
    });
  }

  const matched = sortTimeline(items.filter(i => matchesQuery(i, f.q)));
  return { items: matched.slice(0, MAX_ITEMS), from, to, truncated: matched.length > MAX_ITEMS };
}

// ─── PDF ─────────────────────────────────────────────────────────────────────

function printable(font: PDFFont, s: string): string {
  const swaps: Record<string, string> = { '−': '-', ' ': ' ', '​': '', ' ': ' ', ' ': ' ', '→': '->' };
  let out = '';
  for (const ch of s) {
    const c = swaps[ch] ?? ch;
    if (!c) continue;
    try { font.widthOfTextAtSize(c, 10); out += c; } catch { /* no glyph */ }
  }
  return out;
}
function wrap(font: PDFFont, text: string, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of printable(font, text).split(/\n+/)) {
    let line = '';
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) out.push(line);
      let rest = w;
      while (font.widthOfTextAtSize(rest, size) > width && rest.length > 1) {
        let n = rest.length - 1;
        while (n > 1 && font.widthOfTextAtSize(rest.slice(0, n), size) > width) n--;
        out.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    if (line) out.push(line);
  }
  return out;
}

/** The timeline as a document, oldest first (the order a record is read in), with what it covers at the top. */
export async function timelinePdf(items: TimelineItem[], heading: { title: string; scope: string; from: string; to: string; today: string }): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(heading.title);
  doc.setProducer('Sollux');
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.1), soft = rgb(0.4, 0.4, 0.4), rule = rgb(0.85, 0.85, 0.85);
  const W = 612, H = 792, M = 46, bottom = 50, whenW = 92, x2 = M + whenW, textW = W - M - x2;
  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;
  const draw = (s: string, x: number, yy: number, font: PDFFont, size: number, color = ink) => page.drawText(printable(font, s), { x, y: yy, size, font, color });
  const add = () => { page = doc.addPage([W, H]); pages.push(page); y = H - M; };
  add();
  draw(heading.title, M, y - 16, bold, 17);
  y -= 26;
  for (const line of wrap(regular, heading.scope, 9.5, W - 2 * M)) { draw(line, M, y - 10, regular, 9.5, soft); y -= 13; }
  draw(`${heading.from} to ${heading.to} · ${items.length} ${items.length === 1 ? 'entry' : 'entries'} · prepared ${heading.today}`, M, y - 10, regular, 9.5, soft);
  y -= 24;

  const oldestFirst = [...items].reverse();
  for (const i of oldestFirst) {
    const label = sourceLabel(i);
    const titleLines = wrap(bold, i.title, 10, textW);
    const detailLines = i.detail ? wrap(regular, i.detail, 9, textW) : [];
    const meta = [i.who ? `Who: ${i.who}` : null, i.property, i.tenants.length ? i.tenants.join(', ') : null, i.files?.length ? `${i.files.length} file${i.files.length === 1 ? '' : 's'} attached in Sollux` : null].filter(Boolean).join(' · ');
    const metaLines = meta ? wrap(regular, meta, 8, textW) : [];
    const h = titleLines.length * 13 + detailLines.length * 12 + metaLines.length * 10.5 + 12;
    if (y - h < bottom) add();
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: rule });
    let yy = y - 13;
    draw(whenText(i), M, yy, bold, 9);
    draw(label, M, yy - 12, regular, 8, soft);
    for (const l of titleLines) { draw(l, x2, yy, bold, 10); yy -= 13; }
    for (const l of detailLines) { draw(l, x2, yy, regular, 9); yy -= 12; }
    for (const l of metaLines) { draw(l, x2, yy, regular, 8, soft); yy -= 10.5; }
    y -= h;
  }
  if (!items.length) draw('Nothing in this range.', M, y - 12, regular, 10, soft);
  pages.forEach((pg, n) => {
    const s = `Page ${n + 1} of ${pages.length}`;
    pg.drawText(s, { x: W - M - regular.widthOfTextAtSize(s, 7.5), y: 26, size: 7.5, font: regular, color: soft });
    pg.drawText(printable(regular, heading.title).slice(0, 100), { x: M, y: 26, size: 7.5, font: regular, color: soft });
  });
  return doc.save();
}

/** What a timeline covers, in words, for its heading and file name. */
export async function timelineScope(userId: string, f: TimelineFilter): Promise<{ title: string; scope: string; slug: string }> {
  const parts: string[] = [];
  let who: string | null = null;
  let where: string | null = null;
  if (f.leaseId) {
    const l = await db.lease.findFirst({ where: { id: f.leaseId, unit: { property: { userId } } }, select: { unit: { select: { unitLabel: true, property: { select: { nickname: true, address: true } } } }, leaseTenants: { select: { tenant: { select: { fullName: true } } } } } });
    if (l) { who = l.leaseTenants.map(t => t.tenant.fullName).join(', ') || null; where = `${l.unit.property.nickname || l.unit.property.address}${l.unit.unitLabel ? ` · ${l.unit.unitLabel}` : ''}`; }
  } else if (f.tenantId) {
    const t = await db.tenant.findFirst({ where: { id: f.tenantId, userId }, select: { fullName: true } });
    who = t?.fullName ?? null;
  }
  if (f.propertyId && !where) {
    const p = await db.property.findFirst({ where: { id: f.propertyId, userId }, select: { nickname: true, address: true } });
    where = p ? p.nickname || p.address : null;
  }
  if (who) parts.push(who);
  if (where) parts.push(where);
  if (f.groups?.length) parts.push(f.groups.map(g => g.charAt(0).toUpperCase() + g.slice(1)).join(', '));
  if (f.q?.trim()) parts.push(`matching “${f.q.trim()}”`);
  const title = `Timeline${who ? ` · ${who}` : where ? ` · ${where}` : ''}`;
  return { title, scope: parts.length ? parts.join(' · ') : 'Every property and tenant', slug: (who || where || 'all').split(/[,·]/)[0].trim() };
}

export { kindLabel };
