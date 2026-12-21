/**
 * A tenant added where a payment of theirs turned up — a check in a bank deposit from someone not in Sollux yet (a new
 * space at a park, a tenant never entered). One step: the people, the unit (one on file with no tenant, or a new one by
 * its label), and a month-to-month lease at the rent given, so the check can be recorded against it at once.
 *
 * Back rent is not invented: the lease counts as caught up through last month (as the month-end roll would set it on
 * its first pass), so a move-in date years back makes no months owed — only rent from here on, and what the owner sets.
 */
import { db } from '../config/db';

export class QuickLeaseError extends Error {}

/** The owner's properties with their units, and who lives in each now: what the form offers. */
export async function quickPlaces(userId: string) {
  const props = await db.property.findMany({
    where: { userId, status: { not: 'SOLD' } },
    select: {
      id: true, nickname: true, address: true,
      units: {
        select: {
          id: true, unitLabel: true,
          leases: { where: { status: { in: ['ACTIVE', 'PENDING'] } }, select: { leaseTenants: { select: { tenant: { select: { fullName: true } } } } } },
        },
      },
    },
    orderBy: { address: 'asc' },
  });
  return props.map(p => ({
    id: p.id, name: p.nickname || p.address,
    units: p.units
      .map(u => ({ id: u.id, label: u.unitLabel, occupiedBy: u.leases.flatMap(l => l.leaseTenants.map(t => t.tenant.fullName)).join(' & ') || null }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true })),
  }));
}

export interface QuickLeaseInput {
  propertyId: string;
  /** A unit on file with no tenant… */
  unitId?: string | null;
  /** …or a new one by its label ("Space 7"); a unit of that label with no tenant is used. */
  unitLabel?: string | null;
  names: string[];
  rentAmount: number;
  rentDueDay?: number | null;
  /** YYYY-MM-DD; the first of this month when not given. */
  startDate?: string | null;
}

const firstOf = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));

export async function addTenantQuick(userId: string, input: QuickLeaseInput) {
  const property = await db.property.findFirst({ where: { id: input.propertyId, userId }, select: { id: true } });
  if (!property) throw new QuickLeaseError('Property not found.');
  const names = [...new Set(input.names.map(n => n.trim().replace(/\s+/g, ' ')).filter(Boolean))].slice(0, 4);
  if (!names.length) throw new QuickLeaseError('Give the tenant’s name.');
  if (!(input.rentAmount > 0)) throw new QuickLeaseError('Give the rent a month.');

  const occupied = async (unitId: string) => db.lease.findFirst({
    where: { unitId, status: { in: ['ACTIVE', 'PENDING'] } },
    select: { leaseTenants: { select: { tenant: { select: { fullName: true } } } } },
  });
  let unitId: string;
  if (input.unitId) {
    const unit = await db.unit.findFirst({ where: { id: input.unitId, propertyId: property.id }, select: { id: true, unitLabel: true } });
    if (!unit) throw new QuickLeaseError('Unit not found.');
    const l = await occupied(unit.id);
    if (l) throw new QuickLeaseError(`${unit.unitLabel} already has a tenant (${l.leaseTenants.map(t => t.tenant.fullName).join(' & ') || 'on a lease'}). Pick another unit, or end that lease first.`);
    unitId = unit.id;
  } else {
    const label = (input.unitLabel ?? '').trim();
    if (!label) throw new QuickLeaseError('Pick the unit, or type a new one (like “Space 7”).');
    const same = await db.unit.findFirst({ where: { propertyId: property.id, unitLabel: { equals: label, mode: 'insensitive' } }, select: { id: true, unitLabel: true } });
    if (same) {
      const l = await occupied(same.id);
      if (l) throw new QuickLeaseError(`${same.unitLabel} already has a tenant (${l.leaseTenants.map(t => t.tenant.fullName).join(' & ') || 'on a lease'}). Pick another unit, or end that lease first.`);
      unitId = same.id;
    } else {
      unitId = (await db.unit.create({ data: { propertyId: property.id, unitLabel: label.slice(0, 80) }, select: { id: true } })).id;
    }
  }

  // A person already in Sollux by that name, on no lease now, is that person (a tenant entered before, moved back).
  const tenantIds: string[] = [];
  for (const name of names) {
    const known = await db.tenant.findFirst({
      where: { userId, fullName: { equals: name, mode: 'insensitive' }, leaseTenants: { none: { lease: { status: { in: ['ACTIVE', 'PENDING'] } } } } },
      select: { id: true },
    });
    tenantIds.push(known?.id ?? (await db.tenant.create({ data: { userId, fullName: name.slice(0, 120) }, select: { id: true } })).id);
  }

  const today = new Date();
  const start = input.startDate && /^\d{4}-\d{2}-\d{2}$/.test(input.startDate) ? new Date(`${input.startDate}T00:00:00.000Z`) : firstOf(today);
  const lastMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
  const lease = await db.lease.create({
    data: {
      unitId, startDate: start, rentAmount: Math.round(input.rentAmount * 100) / 100, rentDueDay: input.rentDueDay ?? 1,
      leaseType: 'MONTH_TO_MONTH', status: start.getTime() > today.getTime() ? 'PENDING' : 'ACTIVE',
      arrearsCaughtUpThrough: lastMonth,
      leaseTenants: { create: tenantIds.map((tenantId, i) => ({ tenantId, isPrimary: i === 0 })) },
    },
    select: {
      id: true, rentAmount: true, rentDueDay: true, status: true, startDate: true,
      unit: { select: { id: true, unitLabel: true, property: { select: { id: true, nickname: true, address: true } } } },
      leaseTenants: { select: { tenant: { select: { id: true, fullName: true } } } },
    },
  });
  return lease;
}

/**
 * A lease's people as the owner corrects them where a check showed the real names (Read a bank deposit → Edit tenant):
 * a name spelled wrong, a first name filled out to the whole name, and someone else on the check added to the lease.
 * The names are what Sollux matches payments by, so the next check from them matches by name.
 */
export async function updateLeaseTenants(userId: string, leaseId: string, input: { rename?: { tenantId: string; fullName: string }[]; add?: string[] }) {
  const lease = await db.lease.findFirst({ where: { id: leaseId, unit: { property: { userId } } }, select: { id: true, leaseTenants: { select: { tenantId: true } } } });
  if (!lease) throw new QuickLeaseError('Lease not found.');
  const onLease = new Set(lease.leaseTenants.map(t => t.tenantId));
  const clean = (n: string) => n.trim().replace(/\s+/g, ' ').slice(0, 120);
  for (const r of input.rename ?? []) {
    if (!onLease.has(r.tenantId)) throw new QuickLeaseError('That person is not on this lease.');
    const name = clean(r.fullName);
    if (!name) throw new QuickLeaseError('A name cannot be empty.');
    await db.tenant.updateMany({ where: { id: r.tenantId, userId }, data: { fullName: name } });
  }
  for (const raw of (input.add ?? []).slice(0, 3)) {
    const name = clean(raw);
    if (!name) continue;
    const known = await db.tenant.findFirst({
      where: { userId, fullName: { equals: name, mode: 'insensitive' }, leaseTenants: { none: { lease: { status: { in: ['ACTIVE', 'PENDING'] } } } } },
      select: { id: true },
    });
    const tenantId = known?.id ?? (await db.tenant.create({ data: { userId, fullName: name }, select: { id: true } })).id;
    if (!onLease.has(tenantId)) { await db.leaseTenant.create({ data: { leaseId, tenantId, isPrimary: onLease.size === 0 } }); onLease.add(tenantId); }
  }
  return db.lease.findUnique({
    where: { id: leaseId },
    select: {
      id: true, rentAmount: true, rentDueDay: true, status: true, startDate: true,
      unit: { select: { id: true, unitLabel: true, property: { select: { id: true, nickname: true, address: true } } } },
      leaseTenants: { select: { tenant: { select: { id: true, fullName: true } } } },
    },
  });
}
