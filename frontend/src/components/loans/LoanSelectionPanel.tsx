import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getLoans, planLoanPayments, logLoanPaymentsBatch, getWallets, addWalletMovement, type LoanTrackerRow, type WalletT } from '../../api/client';
import type { Loan, LoanPaymentMethod, PayPlan } from '../../types';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { PAYMENT_METHOD_LABELS, PAYMENT_METHODS, methodsShort } from '../../lib/loanPayment';
import { selectionFacts, USUAL_LATE_FEE } from '../../lib/loanSelection';
import Overlay from '../ui/Overlay';
import { useDataRefresh } from '../../lib/dataChanged';

const CHECK_METHODS = ['CHECK', 'CHECK_DROPPED'];
const tile = { background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)' };
const acctName = (a: { name: string; last4: string | null }) => `${a.name}${a.last4 && !a.name.includes(a.last4) ? ` ··${a.last4}` : ''}`;

/**
 * Loans picked on Payments by month, looked at together: what they add up to this month, their balance and
 * interest rate weighted by it, what this month's payments do (interest, principal), what is late and what a
 * miss would cost, which mature within a year; where to pay each from — each payment from one account, by
 * the bank balances, with cash and checks on hand deposited or a transfer made where an account comes up
 * short (backend lib/payPlan.ts, POST /api/pay-plan/loans); and Log as paid, all of them at once (POST
 * /api/loans/batch-payments: one already on record is skipped and said so).
 */
export default function LoanSelectionPanel({ rows, month, onClose, onLogged }: {
  rows: LoanTrackerRow[];
  month: string;
  onClose: () => void;
  onLogged: (note: string) => void;
}) {
  const today = todayISO();
  const [loans, setLoans] = useState<Loan[]>([]);
  useEffect(() => { getLoans().then(setLoans).catch(() => setLoans([])); }, []);
  const facts = useMemo(() => selectionFacts(rows, loans, today), [rows, loans, today]);

  // What to pay on each: what is still owed this month, unless the owner types another figure.
  const [amounts, setAmounts] = useState<Record<string, string>>(() => Object.fromEntries(rows.map(r => [r.loanId, r.remaining > 0.005 ? r.remaining.toFixed(2) : ''])));
  const amountOf = (id: string) => { const n = Number(amounts[id]); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };
  const paying = rows.filter(r => amountOf(r.loanId) > 0);
  const payTotal = paying.reduce((t, r) => t + amountOf(r.loanId), 0);

  // Cash and the payment apps: a lender paid in cash or by app is paid from there, not from a bank account.
  const [wallets, setWallets] = useState<WalletT[]>([]);
  useEffect(() => { getWallets().then(w => setWallets(w.wallets)).catch(() => setWallets([])); }, []);
  useDataRefresh(() => { getLoans().then(setLoans).catch(() => {}); getWallets().then(w => setWallets(w.wallets)).catch(() => {}); });
  const payerWallets = wallets.filter(w => w.kind !== 'CHECK');
  const checksOnHand = wallets.find(w => w.kind === 'CHECK');
  const walletOf = (choice: string | undefined) => (choice?.startsWith('wallet:') ? wallets.find(w => w.id === choice.slice(7)) ?? null : null);

  // Where each is paid from: the plan's pick, or the owner's (a bank account, or wallet:<id>).
  const [choices, setChoices] = useState<Record<string, string>>({});
  const byWallet = (r: LoanTrackerRow) => !!walletOf(choices[r.loanId]);
  const bankPaying = paying.filter(r => !byWallet(r));
  const [plan, setPlan] = useState<PayPlan | null>(null);
  const [planErr, setPlanErr] = useState('');
  // Cash or app money put toward payments here: the planner does not deposit it into a bank as well.
  const held: Record<string, number> = {};
  for (const r of paying) { const w = walletOf(choices[r.loanId]); if (w) held[w.label] = Math.round(((held[w.label] ?? 0) + amountOf(r.loanId)) * 100) / 100; }
  const planKey = JSON.stringify([paying.map(r => [r.loanId, amountOf(r.loanId)]), choices, wallets.length]);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      setPlanErr('');
      // Even with none paid from a bank: every account's balance is listed to allocate by.
      planLoanPayments(
        bankPaying.map(r => ({ loanId: r.loanId, amount: amountOf(r.loanId), dueDate: r.dueDate })),
        Object.entries(choices).filter(([id, c]) => !c.startsWith('wallet:') && bankPaying.some(r => r.loanId === id)).map(([id, account]) => ({ payment: `loan:${id}`, account })),
        held,
      ).then(p => { if (live) setPlan(p); }).catch(e => { if (live) setPlanErr(describeApiError(e, 'Could not work out where to pay from.')); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);
  const fromOf = (id: string) => {
    if (walletOf(choices[id])) return choices[id];
    return plan?.obligations.find(o => o.id === id && o.kind === 'LOAN')?.payFrom[0]?.accountId ?? null;
  };
  const accountById = (id: string | null) => plan?.accounts.find(a => a.id === id) ?? null;
  const fromName = (id: string | null) => { const w = walletOf(id ?? undefined); if (w) return w.label; const a = accountById(id); return a ? acctName(a) : null; };
  // What each wallet pays in this plan.
  const fromWallet = (w: WalletT) => paying.filter(r => choices[r.loanId] === `wallet:${w.id}`).reduce((t, r) => t + amountOf(r.loanId), 0);

  // Logging them.
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState<LoanPaymentMethod | ''>('');
  const usualMethod = (r: LoanTrackerRow) => {
    const w = walletOf(choices[r.loanId]);
    if (w) return method || (w.kind === 'CASH' ? 'CASH' : 'OTHER');
    return (method || (r.paymentMethods.includes('AUTOPAY') ? 'AUTOPAY' : r.paymentMethods[0]) || null) as string | null;
  };
  const recent = Date.now() - new Date(`${date}T12:00:00`).getTime() < 4 * 86_400_000;
  const [holdTouched, setHoldTouched] = useState<boolean | null>(null);
  const hold = holdTouched ?? (recent || CHECK_METHODS.includes(method));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  async function logAll() {
    if (!paying.length) { setErr('Nothing to log: every amount is empty.'); return; }
    if (!window.confirm(`Log ${paying.length} payment${paying.length === 1 ? '' : 's'} — ${fmtMoney(payTotal)} — as paid on ${fmtDate(date)} for ${fmtDate(`${month}-01`, 'MMMM yyyy')}?`)) return;
    setSaving(true); setErr('');
    try {
      const r = await logLoanPaymentsBatch(paying.map(row => ({
        loanId: row.loanId, date, amount: amountOf(row.loanId), billAmount: row.expected || undefined, status: 'PAID' as const,
        periodMonth: month, method: usualMethod(row), pendingFrom: hold && !byWallet(row) ? fromOf(row.loanId) : null,
      })));
      // Paid from cash or an app: it comes out of that wallet (Cash, checks & apps), for the ones logged.
      for (const x of r.logged) {
        const row = paying.find(p => p.loanId === x.loanId);
        const w = row ? walletOf(choices[row.loanId]) : null;
        if (row && w) await addWalletMovement(w.id, { date, amount: x.amount, type: 'SPENT', description: `Loan payment — ${row.lender}` }).catch(() => {});
      }
      const total = r.logged.reduce((t, x) => t + x.amount, 0);
      onLogged([
        `Logged ${r.logged.length} payment${r.logged.length === 1 ? '' : 's'}, ${fmtMoney(total)}${hold && r.logged.length ? ' — pending on the accounts they come from until the bank shows them' : ''}.`,
        r.skipped.length ? `${r.skipped.length} left out, already on record: ${r.skipped.map(s => `${s.lender} (${s.why})`).join('; ')}` : '',
      ].filter(Boolean).join(' '));
    } catch (e) { setErr(describeApiError(e, 'Not logged.')); setSaving(false); }
  }

  // A plain list to work through: what to pay, from where, how.
  const [copied, setCopied] = useState(false);
  function copyList() {
    const lines = paying.map(r => {
      const from = fromName(fromOf(r.loanId));
      return `${r.lender}${r.property ? ` — ${r.property}` : ''}: ${fmtMoney(amountOf(r.loanId))}${from ? ` from ${from}` : ''}${r.paymentMethods.length ? ` · ${methodsShort(r.paymentMethods)}` : ''}${r.mailingAddress ? ` · mail to ${r.mailingAddress}` : ''} (due ${fmtDate(r.dueDate, 'MMM d')}${r.gracePeriodDays ? `, late after ${fmtDate(r.graceEnds, 'MMM d')}` : ''})`;
    });
    const moves = (plan?.deposits ?? []).filter(d => d.makeUp !== false).map(d => `${d.kind === 'TRANSFER' ? 'Transfer' : 'Deposit'} ${fmtMoney(d.amount)} from ${d.from} into ${d.into}`);
    void navigator.clipboard?.writeText([`Loan payments — ${fmtMoney(payTotal)}`, ...lines, ...(moves.length ? ['', 'First:', ...moves] : [])].join('\n')).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); });
  }

  const short = plan?.accounts.filter(a => (a.stillShort ?? 0) > 0.005) ?? [];
  const deposits = (plan?.deposits ?? []).filter(d => d.makeUp !== false);

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)', paddingTop: 'calc(16px + var(--safe-top))', paddingBottom: 'calc(16px + var(--safe-bottom))' }} onClick={onClose}>
      <div className="w-full max-w-4xl max-h-full flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="p-5 pb-3 flex items-start justify-between gap-3 flex-shrink-0">
          <div>
            <p className="text-sm font-semibold text-white">{rows.length} loan{rows.length === 1 ? '' : 's'} selected · {fmtDate(`${month}-01`, 'MMMM yyyy')}</p>
            <p className="text-xs text-gray-500 mt-0.5">{facts.properties} propert{facts.properties === 1 ? 'y' : 'ies'} · {fmtMoney(facts.toPay)} still to pay of {fmtMoney(facts.owed)} owed{facts.paid > 0.005 ? ` · ${fmtMoney(facts.paid)} paid` : ''}</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto min-h-0 flex-1 space-y-5 text-sm" style={{ overscrollBehavior: 'contain' }}>

          {/* What they add up to */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <Stat label="Still to pay this month" value={fmtMoney(facts.toPay)} note={`${fmtMoney(facts.owed)} owed · ${fmtMoney(facts.paid)} paid${facts.paidCount ? ` (${facts.paidCount} in full)` : ''}`} tone="amber" />
            <Stat label="Monthly payments" value={fmtMoney(facts.monthly.total)} note={facts.monthly.escrow > 0.005 ? `${fmtMoney(facts.monthly.pi)} P&I + ${fmtMoney(facts.monthly.escrow)} escrow` : 'principal and interest'} />
            <Stat label="Balance" value={fmtMoney(facts.balance.total)} note={[facts.balance.estimated ? `${facts.balance.estimated} estimated` : null, facts.balance.unknown ? `${facts.balance.unknown} with none on file` : null].filter(Boolean).join(' · ') || 'as on file'} tone="red" />
            <Stat label="Interest rate" value={facts.rate != null ? `${facts.rate.toFixed(2)}%` : '—'} note={`weighted by balance${facts.rateLeftOut ? ` · ${facts.rateLeftOut} without a rate or balance left out` : ''}`} />
            <Stat label="This month's interest" value={`≈ ${fmtMoney(facts.interestThisMonth)}`} note={`≈ ${fmtMoney(facts.principalThisMonth)} goes to principal`} />
            <Stat label="Interest a year" value={`≈ ${fmtMoney(facts.interestYear)}`} note="at today's balances and rates" />
            <Stat label="Late" value={facts.late.n ? fmtMoney(facts.late.amount) : 'None'} note={facts.late.n ? `${facts.late.n} past the grace period` : `${facts.inGrace.n} in grace · ${facts.notDue.n} not due yet`} tone={facts.late.n ? 'red' : undefined} />
            <Stat label="Late fees at stake" value={`≈ ${fmtMoney(facts.lateFeeIfMissed)}`} note={`at the usual ${Math.round(USUAL_LATE_FEE * 100)}% of each payment still unpaid`} />
          </div>
          <ul className="text-xs text-gray-400 space-y-1 list-disc pl-4">
            {facts.late.n > 0 && <li className="text-red-300">Late: {facts.late.lenders.join(', ')} — a late fee has likely been charged; pay these first.</li>}
            {facts.nextLate && <li>Next to turn late: {facts.nextLate.lender}, {fmtMoney(facts.nextLate.amount)} after {fmtDate(facts.nextLate.date, 'MMM d')}.</li>}
            {facts.maturing.map(m => <li key={m.lender} className="text-amber-300/90">{m.lender} matures {fmtDate(m.date, 'MMM d, yyyy')}{m.balloon ? ` — a ${fmtMoney(m.balloon)} balloon is due then` : ' — plan the payoff or a refinance'}.</li>)}
            {facts.variable.length > 0 && <li>Variable rate: {facts.variable.join(', ')} — the payment can change at each adjustment.</li>}
            {facts.balance.estimated > 0 && <li>{facts.balance.estimated} balance{facts.balance.estimated === 1 ? ' is' : 's are'} projected from the schedule, not a statement; the interest figures lean on them.</li>}
          </ul>

          {/* Where the money is, and where it goes */}
          {paying.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-gray-300 mb-1">Your money, and where to pay them from</p>
              <p className="text-xs text-gray-500 mb-2">Every account&rsquo;s balance less what is pending, and your cash and app balances. Each payment is planned from one account; where one comes up short, cash and checks on hand are deposited first and a transfer covers the rest. Pick an account — or Cash, or an app, for a lender paid that way — in Pay from below and the rest are planned around it.</p>
              {planErr && <p className="text-xs text-red-400">{planErr}</p>}
              {!plan && !planErr && <p className="text-xs text-gray-500">Working it out…</p>}
              {plan && (
                <>
                  <YourMoney plan={plan} wallets={payerWallets} checks={checksOnHand ?? null} fromWallet={fromWallet} deposits={deposits} toPay={payTotal} />
                  {deposits.length > 0 && (
                    <div className="mt-2 space-y-1">
                      <p className="text-xs text-gray-300">First:</p>
                      {deposits.map((d, i) => (
                        <p key={i} className="text-xs text-amber-300/90">{d.kind === 'TRANSFER' ? 'Transfer' : 'Deposit'} {fmtMoney(d.amount)} from {d.from} into {d.into}<span className="text-gray-500"> — {d.why}</span></p>
                      ))}
                    </div>
                  )}
                  {short.map(a => <p key={a.id} className="text-xs text-red-400 mt-1">{acctName(a)} is still {fmtMoney(a.stillShort ?? 0)} short after every deposit and transfer — pay less now, or move money in first.</p>)}
                  {plan.warnings.length > 0 && <ul className="text-[11px] text-gray-500 mt-1 list-disc pl-4">{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}
                </>
              )}
            </div>
          )}

          {/* Each payment */}
          <div>
            <p className="text-xs font-semibold text-gray-300 mb-2">Each payment</p>
            {/* Phones: a card each (the table runs off the screen). */}
            <div className="md:hidden space-y-2">
              {rows.map(r => {
                const from = fromOf(r.loanId);
                const chosen = choices[r.loanId];
                return (
                  <div key={r.loanId} className="rounded-lg p-3 space-y-2" style={tile}>
                    <div className="flex justify-between gap-2 text-xs">
                      <div className="min-w-0"><Link to={`/loans/${r.loanId}`} className="text-white">{r.lender}</Link><span className="block text-gray-500">{r.property}</span></div>
                      <div className="text-right shrink-0"><span className="text-gray-300">{fmtMoney(r.expected)}</span><span className={`block ${r.status === 'late' ? 'text-red-400' : 'text-gray-500'}`}>{r.status === 'paid' ? 'paid' : `due ${fmtDate(r.dueDate, 'MMM d')}${r.gracePeriodDays ? ` · late after ${fmtDate(r.graceEnds, 'MMM d')}` : ''}`}</span>{r.paid > 0.005 && r.status !== 'paid' && <span className="block text-emerald-500">{fmtMoney(r.paid)} paid</span>}</div>
                    </div>
                    <div className="flex gap-2 items-end">
                      <label className="w-28 shrink-0"><span className="block text-[11px] text-gray-500 mb-0.5">Pay</span><input type="number" step="0.01" className="input-dark text-sm w-full" value={amounts[r.loanId] ?? ''} placeholder="0.00" onChange={e => setAmounts(a => ({ ...a, [r.loanId]: e.target.value }))} /></label>
                      {amountOf(r.loanId) > 0 && plan && (
                        <label className="min-w-0 flex-1"><span className="block text-[11px] text-gray-500 mb-0.5">From{chosen ? ' (your pick)' : ''}</span>
                          <select className="input-dark text-sm w-full" value={chosen ?? from ?? ''} onChange={e => setChoices(c => ({ ...c, [r.loanId]: e.target.value }))}>
                            {!from && !chosen && <option value="">—</option>}
                            <PayFromOptions plan={plan} wallets={payerWallets} />
                          </select>
                        </label>
                      )}
                    </div>
                    {(r.paymentMethods.length > 0 || r.mailingAddress || r.paymentUrl) && (
                      <p className="text-[11px] text-gray-400">{[methodsShort(r.paymentMethods), r.mailingAddress ? `mail to ${r.mailingAddress}` : null].filter(Boolean).join(' · ')}{r.paymentUrl && <a href={r.paymentUrl} target="_blank" rel="noreferrer" className="text-amber-400 ml-1">Pay online ↗</a>}</p>
                    )}
                  </div>
                );
              })}
              <p className="text-xs text-white font-semibold">{paying.length} to pay · {fmtMoney(payTotal)}</p>
            </div>
            <div className="overflow-x-auto hidden md:block">
              <table className="w-full text-xs">
                <thead><tr className="text-gray-500 uppercase tracking-wider border-b border-white/5">
                  <th className="text-left pb-2">Lender</th><th className="text-left pb-2">Due</th><th className="text-right pb-2">Owed</th><th className="text-right pb-2 pl-2">Pay</th><th className="text-left pb-2 pl-3">Pay from</th><th className="text-left pb-2 pl-3">How</th>
                </tr></thead>
                <tbody>
                  {rows.map(r => {
                    const from = fromOf(r.loanId);
                    const chosen = choices[r.loanId];
                    return (
                      <tr key={r.loanId} className="border-b border-white/5 align-top">
                        <td className="py-2 pr-2"><Link to={`/loans/${r.loanId}`} className="text-white hover:text-amber-400">{r.lender}</Link><span className="block text-gray-500">{r.property}</span></td>
                        <td className="py-2 whitespace-nowrap text-gray-300">{fmtDate(r.dueDate, 'MMM d')}<span className={`block ${r.status === 'late' ? 'text-red-400' : 'text-gray-500'}`}>{r.status === 'paid' ? 'paid' : r.gracePeriodDays ? `late after ${fmtDate(r.graceEnds, 'MMM d')}` : r.status === 'late' ? 'late' : ''}</span></td>
                        <td className="py-2 text-right tabular-nums text-gray-300 whitespace-nowrap">{fmtMoney(r.expected)}{r.paid > 0.005 && <span className="block text-emerald-500">{fmtMoney(r.paid)} paid</span>}</td>
                        <td className="py-2 pl-2 text-right"><input type="number" step="0.01" className="input-dark text-xs w-28 text-right" value={amounts[r.loanId] ?? ''} placeholder="0.00" onChange={e => setAmounts(a => ({ ...a, [r.loanId]: e.target.value }))} /></td>
                        <td className="py-2 pl-3">
                          {amountOf(r.loanId) > 0 && plan ? (
                            <select className="input-dark text-xs max-w-[13rem]" value={chosen ?? from ?? ''} onChange={e => setChoices(c => ({ ...c, [r.loanId]: e.target.value }))}>
                              {!from && !chosen && <option value="">—</option>}
                              <PayFromOptions plan={plan} wallets={payerWallets} />
                            </select>
                          ) : <span className="text-gray-600">—</span>}
                          {chosen && <span className="block text-[11px] text-gray-500 mt-0.5">your pick</span>}
                        </td>
                        <td className="py-2 pl-3 text-gray-400 max-w-[16rem]">
                          {[methodsShort(r.paymentMethods), r.mailingAddress ? `mail to ${r.mailingAddress}` : null].filter(Boolean).join(' · ') || '—'}
                          {r.paymentUrl && <a href={r.paymentUrl} target="_blank" rel="noreferrer" className="block text-amber-400 hover:text-amber-300">Pay online ↗</a>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot><tr className="text-white font-semibold"><td colSpan={3} className="pt-2">{paying.length} to pay</td><td className="pt-2 text-right tabular-nums">{fmtMoney(payTotal)}</td><td colSpan={2} /></tr></tfoot>
              </table>
            </div>
          </div>

          {/* Log as paid */}
          <div className="rounded-lg p-3 space-y-2" style={tile}>
            <p className="text-xs font-semibold text-gray-300">Log them as paid</p>
            <div className="flex flex-wrap items-end gap-3">
              <label><span className="block text-[11px] text-gray-500 mb-0.5">Paid on</span><input type="date" className="input-dark text-xs" value={date} max={today} onChange={e => setDate(e.target.value)} /></label>
              <label><span className="block text-[11px] text-gray-500 mb-0.5">How</span>
                <select className="input-dark text-xs" value={method} onChange={e => setMethod(e.target.value as LoanPaymentMethod | '')}>
                  <option value="">Each loan&rsquo;s usual way</option>
                  {PAYMENT_METHODS.map(m => <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>)}
                </select>
              </label>
              <span className="text-[11px] text-gray-500 pb-1.5">For {fmtDate(`${month}-01`, 'MMMM yyyy')}</span>
            </div>
            <label className="flex items-start gap-2 text-xs text-gray-300 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={hold} onChange={e => setHoldTouched(e.target.checked)} />
              <span>They haven&rsquo;t come out of the accounts yet — show each as pending on the account it&rsquo;s paid from<span className="block text-gray-500">Each clears when the bank shows it (a check when it&rsquo;s cashed), so the balances above stay true meanwhile.</span></span>
            </label>
            {err && <p className="text-xs text-red-400">{err}</p>}
            <div className="flex flex-wrap justify-end gap-2 pt-1">
              <button onClick={copyList} disabled={!paying.length} className="btn text-xs disabled:opacity-40">{copied ? 'Copied' : 'Copy the list'}</button>
              <button onClick={onClose} className="btn text-xs">Close</button>
              <button onClick={() => void logAll()} disabled={saving || !paying.length} className="btn btn-primary text-xs disabled:opacity-40">
                {saving ? 'Logging…' : `Log ${paying.length} as paid · ${fmtMoney(payTotal)}`}
              </button>
            </div>
          </div>
        </div>
      </div>
    </Overlay>
  );
}

/** "Pay from": each bank account with what it can spend, then cash and the apps with their balances. */
export function PayFromOptions({ plan, wallets }: { plan: PayPlan; wallets: WalletT[] }) {
  return (
    <>
      <optgroup label="Bank accounts">
        {plan.accounts.map(a => <option key={a.id} value={a.id}>{acctName(a)} — {fmtMoney(a.spendable)} to spend</option>)}
      </optgroup>
      {wallets.length > 0 && (
        <optgroup label="Cash & apps">
          {wallets.map(w => <option key={w.id} value={`wallet:${w.id}`}>{w.label} — {fmtMoney(w.balance)}</option>)}
        </optgroup>
      )}
    </>
  );
}

/**
 * Every account and wallet, to allocate by: what it holds, what is pending out of it, what it can spend, what these
 * payments take from it (and what deposits or transfers bring in), and what is left.
 */
export function YourMoney({ plan, wallets, checks, fromWallet, deposits, toPay }: {
  plan: PayPlan; wallets: WalletT[]; checks: WalletT | null; fromWallet: (w: WalletT) => number;
  deposits: NonNullable<PayPlan['deposits']>; toPay: number;
}) {
  const out = (label: string) => deposits.filter(d => d.kind === 'DEPOSIT' && d.from === label).reduce((t, d) => t + d.amount, 0)
    + deposits.filter(d => d.kind === 'TRANSFER' && d.from === label).reduce((t, d) => t + d.amount, 0);
  const inTo = (id: string) => deposits.filter(d => d.intoAccountId === id).reduce((t, d) => t + d.amount, 0);
  const shownWallets = wallets.filter(w => Math.abs(w.balance) > 0.005 || fromWallet(w) > 0.005);
  const rows: { key: string; name: string; note: string | null; balance: number; pending: number; spend: number; paying: number; moved: number; left: number; group: 'bank' | 'cash' }[] = [
    ...plan.accounts.map(a => {
      const moved = inTo(a.id) - out(a.name);
      return { key: a.id, name: acctName(a), note: a.stale ? 'balance not current' : null, balance: a.available ?? a.balance, pending: a.pendingTotal, spend: a.spendable, paying: a.assigned, moved, left: a.remaining, group: 'bank' as const };
    }),
    ...shownWallets.map(w => {
      const paying = fromWallet(w), moved = -out(w.label);
      return { key: w.id, name: w.label, note: w.kind === 'CASH' ? 'cash on hand' : 'app balance', balance: w.balance, pending: 0, spend: w.balance, paying, moved, left: Math.round((w.balance - paying + moved) * 100) / 100, group: 'cash' as const };
    }),
    ...(checks && checks.balance > 0.005 ? [{ key: checks.id, name: 'Checks on hand', note: 'deposit before paying from them', balance: checks.balance, pending: 0, spend: checks.balance, paying: 0, moved: -out('Checks on hand'), left: Math.round((checks.balance - out('Checks on hand')) * 100) / 100, group: 'cash' as const }] : []),
  ];
  const total = (k: 'spend' | 'left') => rows.reduce((t, r) => t + r[k], 0);
  const money = (n: number) => (Math.abs(n) < 0.005 ? '—' : fmtMoney(n));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead><tr className="text-gray-500 uppercase tracking-wider border-b border-white/5">
          <th className="text-left pb-2">Account</th><th className="text-right pb-2">Balance</th><th className="text-right pb-2 hidden sm:table-cell">Pending out</th>
          <th className="text-right pb-2">To spend</th><th className="text-right pb-2">These payments</th><th className="text-right pb-2 hidden sm:table-cell">Moved in / out</th><th className="text-right pb-2">Left</th>
        </tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r.key} className={`border-b border-white/5 ${i > 0 && r.group !== rows[i - 1].group ? 'border-t border-white/10' : ''}`}>
              <td className="py-1.5 pr-2 text-gray-200">{r.name}{r.note && <span className="block text-[11px] text-gray-500">{r.note}</span>}</td>
              <td className="py-1.5 text-right tabular-nums text-gray-300">{fmtMoney(r.balance)}</td>
              <td className="py-1.5 text-right tabular-nums text-gray-500 hidden sm:table-cell">{money(r.pending)}</td>
              <td className={`py-1.5 text-right tabular-nums ${r.spend < -0.005 ? 'text-red-400' : 'text-gray-300'}`}>{fmtMoney(r.spend)}</td>
              <td className="py-1.5 text-right tabular-nums text-amber-400">{r.paying > 0.005 ? `−${fmtMoney(r.paying)}` : '—'}</td>
              <td className={`py-1.5 text-right tabular-nums hidden sm:table-cell ${r.moved > 0.005 ? 'text-emerald-400' : r.moved < -0.005 ? 'text-amber-300' : 'text-gray-600'}`}>{r.moved > 0.005 ? `+${fmtMoney(r.moved)}` : r.moved < -0.005 ? `−${fmtMoney(-r.moved)}` : '—'}</td>
              <td className={`py-1.5 text-right tabular-nums font-medium ${r.left < -0.005 ? 'text-red-400' : 'text-white'}`}>{fmtMoney(r.left)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr className="text-white font-semibold">
          <td className="pt-2">All of it</td><td /><td className="hidden sm:table-cell" />
          <td className="pt-2 text-right tabular-nums">{fmtMoney(total('spend'))}</td>
          <td className="pt-2 text-right tabular-nums text-amber-400">−{fmtMoney(toPay)}</td><td className="hidden sm:table-cell" />
          <td className={`pt-2 text-right tabular-nums ${total('left') < -0.005 ? 'text-red-400' : ''}`}>{fmtMoney(total('left'))}</td>
        </tr></tfoot>
      </table>
      {rows.filter(r => r.group === 'cash' && r.paying > 0.005 && r.left < -0.005).map(r => (
        <p key={r.key} className="text-xs text-red-400 mt-1">{r.name} has {fmtMoney(Math.max(0, r.balance))} — {fmtMoney(-r.left)} short for what is put on it. Pay part from a bank account, or record the cash you have on Cash, checks &amp; apps.</p>
      ))}
    </div>
  );
}

export function Stat({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: 'amber' | 'red' }) {
  return (
    <div className="rounded-lg px-3 py-2" style={tile}>
      <p className="text-[11px] text-gray-500">{label}</p>
      <p className={`text-sm font-semibold ${tone === 'amber' ? 'text-amber-400' : tone === 'red' ? 'text-red-400' : 'text-white'}`}>{value}</p>
      {note && <p className="text-[11px] text-gray-500">{note}</p>}
    </div>
  );
}
