/**
 * An eviction, followed from the tenant: started from their lease (a legal matter of type Eviction on that lease, so
 * it is on Legal, the property's Legal and Documents tabs and the timeline too), its steps done on dates
 * (lib/eviction.ts), the papers for each step kept as the matter's documents, and the end — the lockout that marks
 * the tenant evicted and ends the lease, or another ending (paid and stayed, moved out, dismissed, settled). What the
 * lease was before it ended is kept so it can be undone.
 */
import { db } from '../config/db';
import { EVICTION_STEPS, evictionProgress, isEvictionType, statusForStep, stepLabel, withSteps, type EvictionStep } from '../lib/eviction';
import { homeToday } from '../lib/rentDueState';

export class EvictionError extends Error {}

const r2 = (n: number) => Math.round(n * 100) / 100;
const usd = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayIso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);
const at = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const undoKey = (leaseId: string) => `eviction-undo:${leaseId}`;

async function ownLease(userId: string, leaseId: string) {
  return db.lease.findFirst({
    where: { id: leaseId, unit: { property: { userId } } },
    select: {
      id: true, status: true, endDate: true, endReason: true, arrearsBalance: true, rentAmount: true,
      unit: { select: { unitLabel: true, property: { select: { id: true, address: true, nickname: true } } } },
      leaseTenants: { select: { tenant: { select: { id: true, fullName: true } } } },
    },
  });
}

async function evictionMatter(userId: string, leaseId: string) {
  const matters = await db.legalMatter.findMany({ where: { userId, leaseId }, orderBy: { createdAt: 'desc' }, include: { events: true, fees: true } });
  return matters.find(m => isEvictionType(m.matterType)) ?? null;
}

/** The eviction on a lease: the case, each step, its papers, the 3-day notices served, what it has cost, the lease's end. */
export async function evictionOf(userId: string, leaseId: string) {
  const lease = await ownLease(userId, leaseId);
  if (!lease) return null;
  const today = homeToday();
  const notices = await db.rentNotice.findMany({ where: { leaseId }, orderBy: { noticeDate: 'desc' }, select: { id: true, noticeDate: true, totalDue: true } });
  const m = await evictionMatter(userId, leaseId);
  const base = {
    lease: {
      id: lease.id, status: lease.status, endDate: dayIso(lease.endDate), endReason: lease.endReason, backRent: Number(lease.arrearsBalance),
      tenants: lease.leaseTenants.map(t => t.tenant.fullName), place: `${lease.unit.property.nickname || lease.unit.property.address}${lease.unit.unitLabel ? ` · ${lease.unit.unitLabel}` : ''}`,
      propertyId: lease.unit.property.id,
    },
    notices: notices.map(n => ({ id: n.id, date: dayIso(n.noticeDate)!, totalDue: Number(n.totalDue) })),
  };
  if (!m) return { ...base, matter: null, progress: null, documents: [], costs: null };
  const progress = evictionProgress(stepsOf(m), today);
  const documents = await db.document.findMany({
    where: { userId, linkedType: 'LegalMatter', linkedId: m.id }, orderBy: { createdAt: 'desc' },
    select: { id: true, title: true, category: true, notes: true, createdAt: true },
  });
  return {
    ...base,
    matter: {
      id: m.id, title: m.title, status: m.status, court: m.court, caseNumber: m.caseNumber, attorney: m.attorney, attorneyFirm: m.attorneyFirm,
      filedDate: dayIso(m.filedDate), nextHearingDate: dayIso(m.nextHearingDate), closedDate: dayIso(m.closedDate), outcome: m.outcome,
      claimAmount: m.claimAmount != null ? Number(m.claimAmount) : null, judgmentAmount: m.judgmentAmount != null ? Number(m.judgmentAmount) : null,
      amountCollected: m.amountCollected != null ? Number(m.amountCollected) : null,
    },
    progress,
    documents: documents.map(d => ({ id: d.id, title: d.title, category: d.category, step: /^step:(\w+)/.exec(d.notes ?? '')?.[1] ?? null, at: d.createdAt.toISOString() })),
    costs: { total: r2(m.fees.reduce((s, f) => s + Number(f.amount), 0)), paid: r2(m.fees.filter(f => f.isPaid).reduce((s, f) => s + Number(f.amount), 0)) },
  };
}

/** Start an eviction on a lease (or return the one under way): the case on Legal, the 3-day notice served as its first step. */
export async function startEviction(userId: string, leaseId: string) {
  const lease = await ownLease(userId, leaseId);
  if (!lease) throw new EvictionError('Lease not found.');
  const open = await evictionMatter(userId, leaseId);
  if (open && !['CLOSED', 'DISMISSED', 'SETTLED'].includes(open.status)) return open.id;
  const tenants = lease.leaseTenants.map(t => t.tenant.fullName).join(', ') || 'Tenant';
  const place = `${lease.unit.property.nickname || lease.unit.property.address}${lease.unit.unitLabel ? ` ${lease.unit.unitLabel}` : ''}`;
  const backRent = Number(lease.arrearsBalance);
  const m = await db.legalMatter.create({
    data: {
      userId, propertyId: lease.unit.property.id, leaseId, matterType: 'Eviction', status: 'PENDING_FILING', priority: 'HIGH',
      title: `Eviction — ${tenants} · ${place}`.slice(0, 190), opposingParty: tenants.slice(0, 190),
      claimAmount: backRent > 0 ? backRent : null, description: backRent > 0 ? `Back rent ${usd(backRent)} when the eviction was started.` : null,
    },
  });
  // The latest 3-day notice is the first step, on the day it was served.
  const notice = await db.rentNotice.findFirst({ where: { leaseId }, orderBy: { noticeDate: 'desc' }, select: { noticeDate: true, totalDue: true } });
  if (notice) {
    await db.legalEvent.create({ data: { legalMatterId: m.id, step: 'NOTICE', eventType: 'NOTICE', title: stepLabel('NOTICE'), date: notice.noticeDate, isCompleted: true, notes: `3-day notice to pay rent or quit: ${usd(Number(notice.totalDue))} demanded` } });
  }
  await refreshStatus(m.id);
  return m.id;
}

/** The case's events as steps, those entered on the Legal page by their kind (lib/eviction.ts withSteps). */
type MatterWithEvents = { filedDate: Date | null; nextHearingDate: Date | null; events: { id: string; step: string | null; eventType: string; date: Date; isCompleted: boolean; notes: string | null; outcome: string | null }[] };
function stepsOf(m: MatterWithEvents) {
  return withSteps(m.events.map(e => ({ id: e.id, step: e.step, eventType: e.eventType, date: dayIso(e.date)!, isCompleted: e.isCompleted, notes: e.notes, outcome: e.outcome })),
    { filedDate: dayIso(m.filedDate), nextHearingDate: dayIso(m.nextHearingDate) });
}

async function ownMatter(userId: string, matterId: string) {
  const m = await db.legalMatter.findFirst({ where: { id: matterId, userId }, include: { events: true } });
  if (!m || !isEvictionType(m.matterType) || !m.leaseId) throw new EvictionError('Eviction not found.');
  return m;
}

/** The case's status from the furthest step done (a trial set ahead, money still owed on the judgment). */
async function refreshStatus(matterId: string) {
  const m = await db.legalMatter.findUnique({ where: { id: matterId }, include: { events: true } });
  if (!m || ['DISMISSED', 'SETTLED'].includes(m.status) || (m.status === 'CLOSED' && m.closedDate && !m.events.some(e => e.step === 'LOCKOUT' || e.step === 'COLLECTED'))) return;
  const today = homeToday();
  const p = evictionProgress(stepsOf(m), today);
  const hearingAhead = p.steps.some(s => s.key === 'HEARING' && s.scheduled && (s.date ?? '') >= today);
  const owed = Math.max(0, Number(m.judgmentAmount ?? 0) - Number(m.amountCollected ?? 0));
  await db.legalMatter.update({ where: { id: matterId }, data: { status: statusForStep(p.lastDone, hearingAhead, owed) as any } });
}

export interface StepInput { date: string; notes?: string | null; outcome?: string | null; done?: boolean; clear?: boolean; amount?: number | null; court?: string | null; caseNumber?: string | null }

/** A step done (or set ahead, or cleared): its event on the case, and what it means for the case and the lease. */
export async function setStep(userId: string, matterId: string, step: EvictionStep, input: StepInput) {
  const m = await ownMatter(userId, matterId);
  const def = EVICTION_STEPS.find(s => s.key === step)!;
  // The step's event: its own, or one entered on the Legal page that is this step by its kind (it takes the step).
  const found = stepsOf(m).find(e => e.step === step);
  const existing = found && 'id' in found ? found : null;
  if (input.clear) {
    if (existing) await db.legalEvent.delete({ where: { id: existing.id } });
    if (step === 'LOCKOUT') await undoLeaseEnd(userId, m.leaseId!);
    if (step === 'HEARING') await db.legalMatter.update({ where: { id: m.id }, data: { nextHearingDate: null } });
    if (step === 'FILED') await db.legalMatter.update({ where: { id: m.id }, data: { filedDate: null } });
    await refreshStatus(m.id);
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new EvictionError('Give the date.');
  const done = input.done ?? input.date <= homeToday();
  const data = { date: at(input.date), notes: input.notes?.trim() || null, outcome: input.outcome?.trim() || null, isCompleted: done, title: def.label, eventType: def.eventType };
  if (existing) await db.legalEvent.update({ where: { id: existing.id }, data: { ...data, step } });
  else await db.legalEvent.create({ data: { ...data, legalMatterId: m.id, step } });
  const patch: Record<string, unknown> = {};
  if (step === 'FILED') { patch.filedDate = at(input.date); if (input.court?.trim()) patch.court = input.court.trim(); if (input.caseNumber?.trim()) patch.caseNumber = input.caseNumber.trim(); }
  if (step === 'HEARING') patch.nextHearingDate = done ? null : at(input.date);
  if (step === 'JUDGMENT' && input.amount != null) patch.judgmentAmount = r2(input.amount);
  if (step === 'COLLECTED' && input.amount != null) patch.amountCollected = r2(input.amount);
  if (Object.keys(patch).length) await db.legalMatter.update({ where: { id: m.id }, data: patch });
  // Possession back: the tenant is evicted and the lease ends that day.
  if (step === 'LOCKOUT') {
    if (done) await endLease(userId, m.leaseId!, input.date, 'EVICTED');
    else await undoLeaseEnd(userId, m.leaseId!);
  }
  await refreshStatus(m.id);
}

/** The lease ends (evicted, or moved out during the eviction); what it was before is kept for undo. */
async function endLease(userId: string, leaseId: string, date: string, reason: 'EVICTED' | 'MOVED_OUT') {
  const l = await db.lease.findUnique({ where: { id: leaseId }, select: { status: true, endDate: true, endReason: true } });
  if (!l) return;
  if (l.endReason !== 'EVICTED' && l.endReason !== 'MOVED_OUT') {
    const value = JSON.stringify({ status: l.status, endDate: dayIso(l.endDate), endReason: l.endReason });
    await db.appSetting.upsert({ where: { key: undoKey(leaseId) }, create: { key: undoKey(leaseId), value }, update: { value } });
  }
  await db.lease.update({ where: { id: leaseId }, data: { status: reason === 'EVICTED' ? 'TERMINATED' : 'ENDED', endDate: at(date), endReason: reason } });
}

async function undoLeaseEnd(userId: string, leaseId: string) {
  const l = await db.lease.findUnique({ where: { id: leaseId }, select: { endReason: true } });
  if (!l || (l.endReason !== 'EVICTED' && l.endReason !== 'MOVED_OUT')) return;
  const row = await db.appSetting.findUnique({ where: { key: undoKey(leaseId) } });
  const before = row ? JSON.parse(row.value) as { status: string; endDate: string | null; endReason: string | null } : { status: 'ACTIVE', endDate: null, endReason: null };
  await db.lease.update({ where: { id: leaseId }, data: { status: before.status as any, endDate: before.endDate ? at(before.endDate) : null, endReason: before.endReason } });
  if (row) await db.appSetting.delete({ where: { key: undoKey(leaseId) } });
}

export const ENDINGS = { PAID_STAYED: 'Paid and stayed', MOVED_OUT: 'Moved out before the lockout', SETTLED: 'Settled', DISMISSED: 'Dismissed' } as const;
export type Ending = keyof typeof ENDINGS;

/** An eviction that ended another way than a lockout. */
export async function closeEviction(userId: string, matterId: string, how: Ending, date: string, notes?: string | null) {
  const m = await ownMatter(userId, matterId);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new EvictionError('Give the date.');
  if (how === 'MOVED_OUT') await endLease(userId, m.leaseId!, date, 'MOVED_OUT');
  await db.legalMatter.update({
    where: { id: m.id },
    data: { status: how === 'SETTLED' ? 'SETTLED' : how === 'MOVED_OUT' ? 'CLOSED' : 'DISMISSED', closedDate: at(date), outcome: [ENDINGS[how], notes?.trim()].filter(Boolean).join(' — ').slice(0, 500) },
  });
}

/** Under way again: the ending taken back (and the lease, if it ended with it). */
export async function reopenEviction(userId: string, matterId: string) {
  const m = await ownMatter(userId, matterId);
  const l = await db.lease.findUnique({ where: { id: m.leaseId! }, select: { endReason: true } });
  if (l?.endReason === 'MOVED_OUT') await undoLeaseEnd(userId, m.leaseId!);
  await db.legalMatter.update({ where: { id: m.id }, data: { status: 'OPEN', closedDate: null, outcome: null } });
  await refreshStatus(m.id);
}
