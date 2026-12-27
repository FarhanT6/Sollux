/** How a card's statement and its use of its limit read, wherever a card is shown. */
export const STATUS_PILL: Record<string, { label: string; pill: string }> = {
  PAID_IN_FULL: { label: 'Paid in full', pill: 'pill-green' }, NO_BALANCE: { label: 'No balance', pill: 'pill-green' },
  MINIMUM_MET: { label: 'Minimum paid', pill: 'pill-amber' }, DUE: { label: 'Due', pill: 'pill-gray' }, PAST_DUE: { label: 'Past due', pill: 'pill-red' },
};
export const utilTone = (u: number | null) => (u == null ? 'text-gray-400' : u >= 50 ? 'text-red-400' : u >= 30 ? 'text-amber-400' : 'text-emerald-400');
