import { CHARGE_KINDS, type ChargeKind } from '../../lib/rentChargeKinds';
import { fmtMoney } from '../../lib/money';
import type { SplitParts } from '../../api/client';

/**
 * A rent payment over what the month owes: what the extra is for — next month's rent, back rent, utilities, a late
 * fee, or something else (a pet fee, parking, damage, keys, or Other with what it was for). Logged as a split
 * (backend services/paymentSplit.ts): the month's rent, and the extra where the owner says. The same on Log payment
 * and on a transfer on Incoming payments.
 */
export type ExtraTo = 'next' | 'back' | 'utilities' | 'late' | 'other';
export interface ExtraPick { to: ExtraTo; kind: ChargeKind; note: string }

/** Back rent when some is owed, else next month's rent. */
export const defaultExtra = (arrears: number): ExtraPick => ({ to: arrears > 0.5 ? 'back' : 'next', kind: 'OTHER', note: '' });

/** The parts for the API: the month's rent, and the extra where it goes. */
export function extraSplit(pick: ExtraPick, monthRent: number, extra: number, month: string): SplitParts {
  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    rent: monthRent > 0.005 ? { amount: r(monthRent), month } : null,
    ...(pick.to === 'next' ? { nextMonth: { amount: r(extra), month } }
      : pick.to === 'back' ? { backRent: { amount: r(extra), month } }
      : pick.to === 'utilities' ? { utilities: { amount: r(extra), invoiceId: null } }
      : pick.to === 'late' ? { lateFee: { amount: r(extra), month } }
      : { others: [{ kind: pick.kind, amount: r(extra), note: pick.note.trim() || null, month }] }),
  };
}

export default function ExtraChoice({ extra, arrears, value, onChange, compact = false }: {
  extra: number;
  /** Back rent owed now: offered (and the default) only when there is some. */
  arrears: number;
  value: ExtraPick;
  onChange: (v: ExtraPick) => void;
  compact?: boolean;
}) {
  const chip = (to: ExtraTo, label: string) => (
    <button key={to} type="button" onClick={() => onChange({ ...value, to })}
      className={`text-xs px-2 py-0.5 rounded-full border ${value.to === to ? 'border-amber-500/70 text-amber-300 bg-amber-500/10' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>
      {label}
    </button>
  );
  return (
    <div className={compact ? 'space-y-1.5' : 'rounded-lg px-3 py-2 space-y-1.5'} style={compact ? undefined : { background: 'rgba(245,166,35,0.06)', border: '1px solid rgba(245,166,35,0.2)' }}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs text-gray-400 mr-1">The extra {fmtMoney(extra)} is for</span>
        {chip('next', "Next month's rent")}
        {arrears > 0.5 && chip('back', `Back rent (${fmtMoney(arrears)} owed)`)}
        {chip('utilities', 'Utilities')}
        {chip('late', 'Late fee')}
        {chip('other', 'Something else')}
      </div>
      {value.to === 'other' && (
        <div className="flex flex-wrap items-center gap-2">
          <select className="input-dark text-xs py-1" value={value.kind} onChange={e => onChange({ ...value, kind: e.target.value as ChargeKind })}>
            {CHARGE_KINDS.map(k => <option key={k.key} value={k.key}>{k.label}</option>)}
          </select>
          <input className="input-dark text-xs py-1 flex-1 min-w-[10rem]" value={value.note} onChange={e => onChange({ ...value, note: e.target.value })}
            placeholder={value.kind === 'OTHER' ? 'What it was for (optional)' : 'Note (optional)'} maxLength={200} />
        </div>
      )}
      <p className="text-[11px] text-gray-500">
        {value.to === 'next' ? "Logged as next month's rent."
          : value.to === 'back' ? 'Pays down back rent.'
          : value.to === 'utilities' ? 'Recorded as utilities paid back, on the open utility invoice when there is one.'
          : value.to === 'late' ? "The month's late fee (charged at this amount if none was)."
          : 'Charged to the month at this amount and paid: income, and back rent stays as it was.'}
      </p>
    </div>
  );
}
