import { useEffect, useState } from 'react';
import { getSplitFacts, type SplitFacts, type SplitParts } from '../../api/client';
import { fmtMoney } from '../../lib/money';

/**
 * One payment split across what it pays — the month's rent, its late fee, the security deposit and utilities — as
 * the owner types it (backend services/paymentSplit.ts). It starts filled in from what is owed (rent, then the late
 * fee, then the deposit, then utilities, up to the amount; anything beyond goes on rent, which sends it to back rent)
 * and stays as typed once a part is changed. The same on Incoming payments (a transfer) and Log payment.
 */
export interface SplitDraft { rent: string; lateFee: string; deposit: string; utilities: string; invoiceId: string; typed: boolean }
export const emptySplit: SplitDraft = { rent: '', lateFee: '', deposit: '', utilities: '', invoiceId: '', typed: false };

const num = (s: string) => { const n = parseFloat(s); return Number.isFinite(n) ? n : 0; };
const r2 = (n: number) => Math.round(n * 100) / 100;
const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** What is left to place (positive) or over (negative). */
export const splitLeft = (v: SplitDraft, total: number) => r2(total - num(v.rent) - num(v.lateFee) - num(v.deposit) - num(v.utilities));

/** Why the split cannot be saved yet, or null. */
export function splitProblem(v: SplitDraft, total: number): string | null {
  if ([v.rent, v.lateFee, v.deposit, v.utilities].some(s => num(s) < 0)) return 'A part cannot be below zero.';
  const left = splitLeft(v, total);
  if (Math.abs(left) > 0.01) return left > 0 ? `${fmtMoney(left)} is not placed yet.` : `The parts are ${fmtMoney(-left)} more than the payment.`;
  if (num(v.rent) + num(v.lateFee) + num(v.deposit) + num(v.utilities) <= 0) return 'Put the payment toward at least one part.';
  return null;
}

/** The parts for the API. */
export function splitParts(v: SplitDraft, month: string): SplitParts {
  return {
    rent: num(v.rent) > 0 ? { amount: r2(num(v.rent)), month } : null,
    lateFee: num(v.lateFee) > 0 ? { amount: r2(num(v.lateFee)), month } : null,
    deposit: num(v.deposit) > 0 ? { amount: r2(num(v.deposit)) } : null,
    utilities: num(v.utilities) > 0 ? { amount: r2(num(v.utilities)), invoiceId: v.invoiceId || null } : null,
  };
}

/** Filled in from what is owed, in order, up to the amount; the rest on rent. */
function fill(f: SplitFacts, total: number, invoiceId: string): SplitDraft {
  let left = r2(Math.max(0, total));
  const take = (owed: number) => { const t = r2(Math.min(left, Math.max(0, owed))); left = r2(left - t); return t; };
  const rent = take(f.rentOwed);
  const lateFee = take(f.feeOwed);
  const deposit = take(f.depositOwed);
  const open = f.invoices.filter(i => i.outstanding > 0.005);
  const inv = open.find(i => i.id === invoiceId) ?? open[open.length - 1];
  const utilities = take(inv?.outstanding ?? 0);
  const s = (n: number) => (n > 0 ? n.toFixed(2) : '');
  return { rent: s(r2(rent + left)), lateFee: s(lateFee), deposit: s(deposit), utilities: s(utilities), invoiceId: inv?.id ?? '', typed: false };
}

export default function PaymentSplit({ leaseId, total, month, value, onChange }: {
  leaseId: string;
  total: number;
  /** The month the rent and late fee are for (YYYY-MM). */
  month: string;
  value: SplitDraft;
  onChange: (v: SplitDraft) => void;
}) {
  const [facts, setFacts] = useState<SplitFacts | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    setErr('');
    getSplitFacts(leaseId, month).then(f => { if (live) setFacts(f); }).catch(() => { if (live) setErr('Could not load what is owed.'); });
    return () => { live = false; };
  }, [leaseId, month]);
  // Filled in from what is owed until the owner types a part.
  useEffect(() => {
    if (facts && !value.typed) onChange(fill(facts, total, value.invoiceId));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facts, total]);

  const set = (k: keyof SplitDraft) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value, typed: true });
  const left = splitLeft(value, total);
  const box = 'input-dark text-xs w-28 py-1 tabular-nums';
  const row = 'flex items-center justify-between gap-3';
  const hint = 'text-[11px] text-gray-500';
  const open = (facts?.invoices ?? []).filter(i => i.outstanding > 0.005);

  return (
    <div className="rounded-lg px-3 py-2 space-y-2" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
      {err && <p className="text-xs text-red-400">{err}</p>}
      <div className={row}>
        <div>
          <p className="text-xs text-gray-300">Rent for {monthLabel(month)}</p>
          {facts && <p className={hint}>{facts.rentOwed > 0.005 ? `${fmtMoney(facts.rentOwed)} owed` : 'paid in full'}{facts.arrears > 0.005 ? ` · more than that pays back rent (${fmtMoney(facts.arrears)})` : ''}</p>}
        </div>
        <input type="number" min={0} step="0.01" inputMode="decimal" className={box} value={value.rent} onChange={set('rent')} placeholder="0.00" />
      </div>
      <div className={row}>
        <div>
          <p className="text-xs text-gray-300">Late fee for {monthLabel(month)}</p>
          {facts && <p className={hint}>{facts.feeOwed > 0.005 ? `${fmtMoney(facts.feeOwed)} charged, unpaid` : facts.leaseFee ? `none charged · the lease's fee is ${fmtMoney(facts.leaseFee)}; paying one charges it` : 'none charged; paying one charges it'}</p>}
        </div>
        <input type="number" min={0} step="0.01" inputMode="decimal" className={box} value={value.lateFee} onChange={set('lateFee')} placeholder="0.00" />
      </div>
      <div className={row}>
        <div>
          <p className="text-xs text-gray-300">Security deposit</p>
          {facts && <p className={hint}>{facts.deposit != null ? (facts.depositOwed > 0.005 ? `${fmtMoney(facts.depositOwed)} of ${fmtMoney(facts.deposit)} not paid yet` : `${fmtMoney(facts.deposit)} paid`) : 'no deposit on the lease'}</p>}
        </div>
        <input type="number" min={0} step="0.01" inputMode="decimal" className={box} value={value.deposit} onChange={set('deposit')} placeholder="0.00" />
      </div>
      <div className={row}>
        <div className="min-w-0">
          <p className="text-xs text-gray-300">Utilities</p>
          {open.length > 0 ? (
            <select className="input-dark text-[11px] py-0.5 mt-0.5 max-w-[15rem]" value={value.invoiceId} onChange={e => onChange({ ...value, invoiceId: e.target.value })}>
              {open.map(i => <option key={i.id} value={i.id}>{i.label} · {fmtMoney(i.outstanding)} open</option>)}
              <option value="">Not on an invoice</option>
            </select>
          ) : facts && <p className={hint}>no open utility invoice: kept on the lease's utility payments</p>}
        </div>
        <input type="number" min={0} step="0.01" inputMode="decimal" className={box} value={value.utilities} onChange={set('utilities')} placeholder="0.00" />
      </div>
      <div className="flex items-center justify-between pt-1 border-t border-white/5 text-xs">
        <span className={Math.abs(left) <= 0.01 ? 'text-emerald-400' : 'text-amber-300'}>
          {Math.abs(left) <= 0.01 ? `Adds up to ${fmtMoney(total)}` : left > 0 ? `${fmtMoney(left)} left to place` : `${fmtMoney(-left)} more than the ${fmtMoney(total)} paid`}
        </span>
        {facts && value.typed && <button type="button" className="text-gray-500 hover:text-amber-400" onClick={() => onChange(fill(facts, total, value.invoiceId))}>Fill in from what's owed</button>}
      </div>
    </div>
  );
}
