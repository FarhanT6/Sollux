/**
 * Presets for a 3-day notice (routes/notices.ts): who signs it, and who the rent is paid to, where, how and when, kept
 * under a name. One set of details was kept for the whole account, the last notice's, so an owner whose properties are
 * paid to different people typed them again each time. A property's next notice starts with the preset its last one
 * used; details on past notices that no preset has are offered too.
 */
import { db } from '../config/db';
import type { NoticePayable } from '../lib/threeDayNotice';

export interface PresetDetails { signer: string; payable: NoticePayable }
export interface PresetOut extends PresetDetails { id: string; label: string }
const KEYS = ['name', 'phone', 'address', 'email', 'hours'] as const;

const tidy = (s: string | null | undefined) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
/** The same details, whatever the spaces and capitals; a phone number by its digits. */
export const sameDetails = (a: PresetDetails, b: PresetDetails) => tidy(a.signer) === tidy(b.signer)
  && KEYS.every(k => (k === 'phone' ? (a.payable.phone ?? '').replace(/\D/g, '') === (b.payable.phone ?? '').replace(/\D/g, '') : tidy(a.payable[k]) === tidy(b.payable[k])));

type Row = { id: string; label: string; signer: string; name: string; phone: string; address: string; email: string; hours: string };
const out = (r: Row): PresetOut => ({ id: r.id, label: r.label, signer: r.signer, payable: { name: r.name, phone: r.phone, address: r.address, email: r.email, hours: r.hours } });
const columns = (d: PresetDetails) => ({ signer: d.signer, name: d.payable.name, phone: d.payable.phone, address: d.payable.address, email: d.payable.email, hours: d.payable.hours });

/** The presets, by name, and up to four sets of details from past notices that none of them has, the latest first. */
export async function listPresets(userId: string): Promise<{ presets: PresetOut[]; used: PresetDetails[] }> {
  const [rows, notices] = await Promise.all([
    db.payablePreset.findMany({ where: { userId }, orderBy: [{ label: 'asc' }, { createdAt: 'asc' }] }),
    db.rentNotice.findMany({ where: { lease: { unit: { property: { userId } } } }, orderBy: { createdAt: 'desc' }, take: 200, select: { signedByName: true, detailsJson: true } }),
  ]);
  const presets = rows.map(out), used: PresetDetails[] = [];
  for (const n of notices) {
    const p = (n.detailsJson as { payable?: Partial<NoticePayable> } | null)?.payable;
    if (!p?.name) continue;
    const d: PresetDetails = { signer: n.signedByName, payable: { name: p.name, phone: p.phone ?? '', address: p.address ?? '', email: p.email ?? '', hours: p.hours ?? '' } };
    if (![...presets, ...used].some(x => sameDetails(x, d))) used.push(d);
    if (used.length === 4) break;
  }
  return { presets, used };
}

/** The preset the property's last notice used. */
export async function presetFor(userId: string, propertyId: string): Promise<PresetOut | null> {
  const r = await db.payablePreset.findFirst({ where: { userId, propertyIds: { has: propertyId } } });
  return r && out(r);
}

/** Another preset of this name is taken; two named alike could not be told apart. */
async function taken(userId: string, label: string, but?: string) {
  return (await db.payablePreset.findMany({ where: { userId, ...(but ? { id: { not: but } } : {}) }, select: { label: true } })).some(p => tidy(p.label) === tidy(label));
}

export async function addPreset(userId: string, label: string, d: PresetDetails): Promise<PresetOut | 'taken'> {
  if (await taken(userId, label)) return 'taken';
  return out(await db.payablePreset.create({ data: { userId, label, ...columns(d) } }));
}

export async function changePreset(userId: string, id: string, label: string | undefined, d: PresetDetails | undefined): Promise<PresetOut | 'taken' | null> {
  if (!(await db.payablePreset.findFirst({ where: { id, userId }, select: { id: true } }))) return null;
  if (label !== undefined && await taken(userId, label, id)) return 'taken';
  return out(await db.payablePreset.update({ where: { id }, data: { ...(label !== undefined ? { label } : {}), ...(d ? columns(d) : {}) } }));
}

export async function removePreset(userId: string, id: string): Promise<boolean> {
  return (await db.payablePreset.deleteMany({ where: { id, userId } })).count > 0;
}

/** The notice just saved for a property: its next one starts with the preset that has these details, or with none. */
export async function rememberFor(userId: string, propertyId: string, d: PresetDetails): Promise<void> {
  const rows = await db.payablePreset.findMany({ where: { userId } });
  const now = rows.find(r => sameDetails(out(r), d));
  for (const r of rows) {
    const has = r.propertyIds.includes(propertyId);
    if (r.id === now?.id ? !has : has) await db.payablePreset.update({ where: { id: r.id }, data: { propertyIds: r.id === now?.id ? [...r.propertyIds, propertyId] : r.propertyIds.filter(x => x !== propertyId) } });
  }
}
