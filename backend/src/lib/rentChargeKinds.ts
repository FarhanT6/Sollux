/**
 * What a tenant can pay for besides rent, utilities and the deposit — charged to the month when it is paid (a
 * payment's extra, or a part of a split) so it counts as income and leaves back rent as it was. The same list in
 * frontend/src/lib/rentChargeKinds.ts.
 */
export const CHARGE_KINDS = [
  { key: 'PET', label: 'Pet fee or pet rent' },
  { key: 'PARKING', label: 'Parking' },
  { key: 'DAMAGE', label: 'Damage or repair' },
  { key: 'CLEANING', label: 'Cleaning' },
  { key: 'KEYS', label: 'Keys or locks' },
  { key: 'APPLICATION', label: 'Application fee' },
  { key: 'RETURNED', label: 'Returned payment fee' },
  { key: 'OTHER', label: 'Other' },
] as const;
export type ChargeKind = (typeof CHARGE_KINDS)[number]['key'];
export const CHARGE_KIND_KEYS = CHARGE_KINDS.map(k => k.key) as unknown as [ChargeKind, ...ChargeKind[]];

/** "Late fee", "Pet fee or pet rent", "Other: gate remote". */
export function chargeLabel(kind: string, note?: string | null): string {
  const base = kind === 'LATE_FEE' ? 'Late fee' : CHARGE_KINDS.find(k => k.key === kind)?.label ?? 'Other';
  const n = note?.trim();
  return n ? (kind === 'OTHER' ? n : `${base}: ${n}`) : base;
}
