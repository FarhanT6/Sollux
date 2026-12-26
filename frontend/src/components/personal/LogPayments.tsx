import { useState } from 'react';
import { Link } from 'react-router-dom';
import { createPayment, logBillPaymentsBatch, logCardPaymentsBatch, logLoanPaymentsBatch, type PersonalDueT, type PersonalOverviewT } from '../../api/client';
import { describeApiError } from '../../lib/apiError';
import { todayISO } from '../../lib/date';
import { fmtMoney } from '../../lib/money';
import { nameOf, whatFor } from '../../lib/personal';
import Overlay from '../ui/Overlay';

/**
 * Log one payment, or several made the same day: each with its own amount and account, through the same calls the
 * card, the loan and the account pages use, so each lands where it would have been logged from there. Sollux keeps the
 * record; the payment itself is made on the company's site.
 */
export default function LogPayments({ items, accounts, onClose }: { items: PersonalDueT[]; accounts: PersonalOverviewT['accounts']; onClose: () => void }) {
  const today = todayISO();
  const [date, setDate] = useState(today);
  const [rows, setRows] = useState(() => items.map(d => ({ d, amount: d.amount.toFixed(2), from: d.fromBankAccountId ?? '' })));
  const [holdTouched, setHoldTouched] = useState<boolean | null>(null);
  // A payment made in the last few days has usually not reached the bank yet, as where bills are logged together.
  const hold = holdTouched ?? (Date.parse(today) - Date.parse(date) < 4 * 86_400_000);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [skipped, setSkipped] = useState<string[] | null>(null);
  const set = (key: string, over: { amount?: string; from?: string }) => setRows(rs => rs.map(r => (r.d.key === key ? { ...r, ...over } : r)));
  const paying = rows.filter(r => Number(r.amount) > 0);
  const total = paying.reduce((t, r) => t + Number(r.amount), 0);
  const canPend = paying.some(r => r.d.kind !== 'card' && r.from);

  async function save() {
    if (!paying.length || saving) return;
    setSaving(true); setErr('');
    const of = (kind: PersonalDueT['kind']) => paying.filter(r => r.d.kind === kind).map(r => ({ d: r.d, amount: Number(r.amount), from: r.from || null }));
    const cards = of('card'), loans = of('loan');
    // A bill that carries an earlier one is paid as the account's page does with no bill picked: the oldest first.
    const bills = of('bill'), whole = bills.filter(b => b.d.statementId && b.d.pastDue <= 0), carried = bills.filter(b => !whole.includes(b));
    const left: string[] = [], done: string[] = [];
    try {
      if (cards.length) {
        const r = await logCardPaymentsBatch(cards.map(c => ({ cardId: c.d.id, amount: c.amount, date, fromBankAccountId: c.from })));
        left.push(...r.skipped.map(s => `${s.name}: ${s.why}`)); done.push(...cards.map(c => c.d.key));
      }
      if (loans.length) {
        const r = await logLoanPaymentsBatch(loans.map(l => ({ loanId: l.d.id, date, amount: l.amount, status: 'PAID' as const, periodMonth: l.d.month ?? undefined, pendingFrom: hold ? l.from : null })));
        left.push(...r.skipped.map(s => `${s.lender}: ${s.why}`)); done.push(...loans.map(l => l.d.key));
      }
      if (whole.length) {
        const r = await logBillPaymentsBatch(whole.map(b => ({ utilityAccountId: b.d.id, parts: [{ statementId: b.d.statementId!, amount: b.amount }], paymentDate: date, bankAccountId: b.from, notes: 'Logged from Personal.', pendingFrom: hold ? b.from : null })));
        left.push(...r.skipped.map(s => `${s.provider}: ${s.why}`)); done.push(...whole.map(b => b.d.key));
      }
      for (const b of carried) { await createPayment({ utilityAccountId: b.d.id, amount: b.amount, paymentDate: date, bankAccountId: b.from, notes: 'Logged from Personal.' }); done.push(b.d.key); }
      if (left.length) setSkipped(left); else onClose();
    } catch (e) {
      // What went in before the failure is not offered again.
      setRows(rs => rs.filter(r => !done.includes(r.d.key)));
      setErr(`${done.length ? `${done.length} logged; the rest did not save. ` : ''}${describeApiError(e, 'The payment did not save.')}`);
    } finally { setSaving(false); }
  }

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Log payment" className="w-full max-w-lg max-h-[90vh] flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="p-5 pb-3 flex items-start justify-between gap-3">
          <div>
            <p className="text-base font-semibold text-white">{items.length === 1 ? `Log a payment to ${nameOf(items[0])}` : `Log ${items.length} payments`}</p>
            <p className="text-xs text-gray-500 mt-0.5">Pay on the company&rsquo;s site first. This keeps the record.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white p-1" aria-label="Close">✕</button>
        </div>
        {skipped ? (
          <div className="px-5 pb-5 space-y-3">
            <p className="text-sm text-gray-200">{skipped.length === items.length ? 'Nothing new was logged. It is already on record:' : 'Logged, except what is already on record:'}</p>
            <ul className="text-xs text-gray-400 space-y-1">{skipped.map(s => <li key={s}>{s}</li>)}</ul>
            <div className="flex justify-end"><button onClick={onClose} className="btn btn-primary text-sm">Done</button></div>
          </div>
        ) : <>
          <div className="px-5 overflow-y-auto divide-y divide-white/5">
            {rows.map(({ d, amount, from }) => (
              <div key={d.key} className="py-3 space-y-2">
                <div className="flex items-baseline justify-between gap-3">
                  {items.length > 1 ? <p className="text-sm font-medium text-white min-w-0">{nameOf(d)}</p> : <p className="text-xs text-gray-400">{whatFor(d)}</p>}
                  <span className="flex gap-3 shrink-0 text-xs">
                    <Link to={d.href} className="text-gray-400 hover:text-gray-200">Open its page</Link>
                    {d.payUrl && <a href={d.payUrl} target="_blank" rel="noreferrer" className="text-amber-400 hover:text-amber-300">Pay on its site ↗</a>}
                  </span>
                </div>
                <div className="flex flex-wrap items-end gap-3">
                  <label className="text-xs text-gray-500">Amount
                    <input type="number" inputMode="decimal" min="0" step="0.01" value={amount} onChange={e => set(d.key, { amount: e.target.value })} className="input-dark text-sm w-32 block mt-1" />
                  </label>
                  <label className="text-xs text-gray-500 flex-1 min-w-[170px]">Paid from
                    <select value={from} onChange={e => set(d.key, { from: e.target.value })} className="input-dark text-sm w-full block mt-1">
                      <option value="">Not sure</option>
                      {accounts.map(a => <option key={a.id} value={a.id}>{nameOf(a)}</option>)}
                    </select>
                  </label>
                </div>
                {d.statementBalance != null && (
                  <div className="flex gap-2 flex-wrap">
                    {[[whatFor({ ...d, statementBalance: null }), d.amount], ['Full statement', d.statementBalance]].map(([label, v]) => (
                      <button key={label} type="button" onClick={() => set(d.key, { amount: Number(v).toFixed(2) })}
                        className={`text-xs px-2.5 py-1 rounded-full border ${Number(amount) === v ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>{label} {fmtMoney(v)}</button>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="p-5 pt-3 space-y-3" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
            <label className="text-xs text-gray-500 inline-block">Paid on
              <input type="date" value={date} max={today} onChange={e => setDate(e.target.value || today)} className="input-dark text-sm block mt-1" />
            </label>
            {canPend && (
              <label className="flex items-start gap-2 text-xs text-gray-300">
                <input type="checkbox" className="mt-0.5" checked={hold} onChange={e => setHoldTouched(e.target.checked)} />
                <span>{paying.some(r => r.d.kind === 'card') ? 'The loan and bill payments haven’t' : 'It hasn’t'} come out of the bank yet<span className="block text-gray-500">Held back from the account&rsquo;s balance until the bank shows it.</span></span>
              </label>
            )}
            {err && <p className="text-xs text-red-400" role="alert">{err}</p>}
            <div className="flex justify-end gap-2">
              <button onClick={onClose} className="btn text-sm">Cancel</button>
              <button onClick={() => void save()} disabled={saving || !paying.length} className="btn btn-primary text-sm disabled:opacity-40">{saving ? 'Logging…' : `Log ${fmtMoney(total)}`}</button>
            </div>
          </div>
        </>}
      </div>
    </Overlay>
  );
}
