import { useEffect, useMemo, useState } from 'react';
import ExternalLink from '../ui/ExternalLink';
import { Link } from 'react-router-dom';
import { planBillPayments, logBillPaymentsBatch, logLoanPaymentsBatch, getWallets, addWalletMovement, type WalletT } from '../../api/client';
import type { PayPlan } from '../../types';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { payeesOf, pickFacts, spreadOver, type Payee, type PickedItem } from '../../lib/billSelection';
import { PayFromOptions, YourMoney, Stat } from '../loans/LoanSelectionPanel';
import Overlay from '../ui/Overlay';
import { useDataRefresh } from '../../lib/dataChanged';

const tile = { background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.07)' };
const acctName = (a: { name: string; last4: string | null }) => `${a.name}${a.last4 && !a.name.includes(a.last4) ? ` ··${a.last4}` : ''}`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthShort = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(2, 4)}`;
const STATE_TONE = { overdue: 'text-red-400', due: 'text-amber-400', upcoming: 'text-gray-500' } as const;
const STATE_WORD = { overdue: 'overdue', due: 'to pay', upcoming: 'not due yet' } as const;

/** How they were paid, one choice for all of them; a utility keeps the string, a loan its own method. */
const HOW: [string, string][] = [['ONLINE', 'Online'], ['AUTOPAY', 'Autopay'], ['CHECK', 'Check by mail'], ['ACH', 'Bank transfer (ACH)'], ['CARD', 'Card'], ['ZELLE', 'Zelle'], ['CASH', 'Cash'], ['OTHER', 'Other']];
const LOAN_METHOD: Record<string, string> = { ONLINE: 'ONLINE', AUTOPAY: 'AUTOPAY', CHECK: 'CHECK', ACH: 'ONLINE', CARD: 'OTHER', ZELLE: 'ZELLE', CASH: 'CASH', OTHER: 'OTHER' };
const CHECKS = ['CHECK', 'CHECK_DROPPED'];

/**
 * Bills and loan months picked on the Bills page, looked at together: what they add up to (overdue, due within the
 * week, not due yet, on autopay, by kind and by property); where to pay each from — each account's bills, and each
 * loan's months, as one payment from one account, by the bank balances, with cash and checks on hand deposited or a
 * transfer made where an account comes up short (backend lib/payPlan.ts, POST /api/pay-plan/bills); and Log as paid,
 * all at once (POST /api/payments/batch, POST /api/loans/batch-payments: one already on record is skipped and said so).
 */
export default function BillSelectionPanel({ items, onClose, onLogged, onRemove }: {
  items: PickedItem[];
  onClose: () => void;
  onLogged: (note: string) => void;
  /** Take one payment (its bills or months) out of the pick. */
  onRemove: (keys: string[]) => void;
}) {
  const today = todayISO();
  const payees = useMemo(() => payeesOf(items, today), [items, today]);

  // What to pay on each: what it owes, unless the owner types another figure.
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const amountOf = (p: Payee) => { const typed = amounts[p.key]; if (typed == null) return p.owed; const n = Number(typed); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };
  const facts = pickFacts(payees, amountOf, today);
  const paying = payees.filter(p => amountOf(p) > 0);
  const payTotal = Math.round(paying.reduce((t, p) => t + amountOf(p), 0) * 100) / 100;

  // Cash and the payment apps: a bill paid in cash or by app is paid from there, not from a bank account.
  const [wallets, setWallets] = useState<WalletT[]>([]);
  useEffect(() => { getWallets().then(w => setWallets(w.wallets)).catch(() => setWallets([])); }, []);
  useDataRefresh(() => { getWallets().then(w => setWallets(w.wallets)).catch(() => {}); });
  const payerWallets = wallets.filter(w => w.kind !== 'CHECK');
  const checksOnHand = wallets.find(w => w.kind === 'CHECK');
  const walletOf = (choice: string | undefined) => (choice?.startsWith('wallet:') ? wallets.find(w => w.id === choice.slice(7)) ?? null : null);

  // Where each is paid from: the plan's pick, or the owner's (a bank account, or wallet:<id>).
  const [choices, setChoices] = useState<Record<string, string>>({});
  const byWallet = (p: Payee) => !!walletOf(choices[p.key]);
  const bankPaying = paying.filter(p => !byWallet(p));
  const [plan, setPlan] = useState<PayPlan | null>(null);
  const [planErr, setPlanErr] = useState('');
  const held: Record<string, number> = {};
  for (const p of paying) { const w = walletOf(choices[p.key]); if (w) held[w.label] = Math.round(((held[w.label] ?? 0) + amountOf(p)) * 100) / 100; }
  const planKey = JSON.stringify([paying.map(p => [p.key, amountOf(p)]), choices, wallets.length]);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      setPlanErr('');
      planBillPayments(
        bankPaying.filter(p => p.kind === 'bill').map(p => ({ accountId: p.id, amount: amountOf(p), dueDate: p.dueDate })),
        bankPaying.filter(p => p.kind === 'loan').map(p => ({ loanId: p.id, amount: amountOf(p), dueDate: p.dueDate })),
        Object.entries(choices).filter(([k, c]) => !c.startsWith('wallet:') && bankPaying.some(p => p.key === k)).map(([payment, account]) => ({ payment, account })),
        held,
      ).then(pl => { if (live) setPlan(pl); }).catch(e => { if (live) setPlanErr(describeApiError(e, 'Could not work out where to pay from.')); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);
  const fromOf = (p: Payee) => (walletOf(choices[p.key]) ? choices[p.key] : plan?.obligations.find(o => o.key === p.key)?.payFrom[0]?.accountId ?? null);
  const fromName = (id: string | null) => { const w = walletOf(id ?? undefined); if (w) return w.label; const a = plan?.accounts.find(x => x.id === id); return a ? acctName(a) : null; };
  const reasonOf = (p: Payee) => plan?.obligations.find(o => o.key === p.key)?.reason ?? null;
  const fromWallet = (w: WalletT) => paying.filter(p => choices[p.key] === `wallet:${w.id}`).reduce((t, p) => t + amountOf(p), 0);

  // Logging them.
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState('');
  const recent = Date.now() - new Date(`${date}T12:00:00`).getTime() < 4 * 86_400_000;
  const [holdTouched, setHoldTouched] = useState<boolean | null>(null);
  const hold = holdTouched ?? (recent || CHECKS.includes(method));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const usualOf = (p: Payee): string | null => {
    const w = walletOf(choices[p.key]);
    if (w) return w.kind === 'CASH' ? 'CASH' : 'OTHER';
    if (method) return p.kind === 'loan' ? LOAN_METHOD[method] ?? 'OTHER' : method;
    const first = p.items[0];
    if (first.kind === 'bill') return first.autopay ? 'AUTOPAY' : first.usualMethod;
    return first.paymentMethods.includes('AUTOPAY') ? 'AUTOPAY' : first.paymentMethods[0] ?? null;
  };

  async function logAll() {
    if (!paying.length) { setErr('Nothing to log: every amount is empty.'); return; }
    if (!window.confirm(`Log ${paying.length} payment${paying.length === 1 ? '' : 's'} — ${fmtMoney(payTotal)} — as paid on ${fmtDate(date)}?`)) return;
    setSaving(true); setErr('');
    try {
      const bankFor = (p: Payee) => (byWallet(p) || method === 'CARD' ? null : fromOf(p));
      const bills = paying.filter(p => p.kind === 'bill');
      const loans = paying.filter(p => p.kind === 'loan');
      const billItems = bills.map(p => {
        const parts = spreadOver(amountOf(p), p.items.map(i => i.owed));
        return {
          utilityAccountId: p.id, paymentDate: date, paymentMethod: usualOf(p), bankAccountId: bankFor(p),
          parts: p.items.map((i, k) => ({ statementId: (i as any).statementId as string, amount: parts[k] })).filter(x => x.amount > 0.005),
          notes: 'Paid from Bills (picked together).', pendingFrom: hold ? bankFor(p) : null,
        };
      }).filter(x => x.parts.length);
      const loanItems = loans.flatMap(p => {
        const parts = spreadOver(amountOf(p), p.items.map(i => i.owed));
        return p.items.map((i, k) => ({
          loanId: p.id, date, amount: parts[k], billAmount: i.kind === 'loan' ? i.expected || undefined : undefined, status: 'PAID' as const,
          periodMonth: i.month, method: usualOf(p), pendingFrom: hold ? bankFor(p) : null,
        })).filter(x => x.amount > 0.005);
      });
      const rb = billItems.length ? await logBillPaymentsBatch(billItems) : { logged: [], skipped: [] };
      const rl = loanItems.length ? await logLoanPaymentsBatch(loanItems) : { logged: [], skipped: [] };
      // Paid from cash or an app: it comes out of that wallet (Cash, checks & apps), for the ones logged.
      for (const p of paying) {
        const w = walletOf(choices[p.key]);
        if (!w) continue;
        const amount = p.kind === 'bill'
          ? rb.logged.filter(x => x.utilityAccountId === p.id).reduce((t, x) => t + x.amount, 0)
          : rl.logged.filter(x => x.loanId === p.id).reduce((t, x) => t + x.amount, 0);
        if (amount > 0.005) await addWalletMovement(w.id, { date, amount, type: 'SPENT', description: `${p.kind === 'loan' ? 'Loan payment' : 'Bill'} — ${p.label}` }).catch(() => {});
      }
      const n = rb.logged.length + new Set(rl.logged.map(x => x.loanId)).size;
      const total = rb.logged.reduce((t, x) => t + x.amount, 0) + rl.logged.reduce((t, x) => t + x.amount, 0);
      const skipped = [...rb.skipped.map(s => `${s.provider} (${s.why})`), ...rl.skipped.map(s => `${s.lender} (${s.why})`)];
      onLogged([
        `Logged ${n} payment${n === 1 ? '' : 's'}, ${fmtMoney(total)}${hold && n ? ' — pending on the accounts they come from until the bank shows them' : ''}.`,
        skipped.length ? `${skipped.length} left out, already on record: ${skipped.join('; ')}` : '',
      ].filter(Boolean).join(' '));
    } catch (e) { setErr(describeApiError(e, 'Not logged.')); setSaving(false); }
  }

  // A plain list to work through: what to pay, from where, how.
  const [copied, setCopied] = useState(false);
  function copyList() {
    const lines = paying.map(p => {
      const from = fromName(fromOf(p));
      const what = p.items.map(i => monthShort(i.month)).join(', ');
      return `${p.label}${p.propertyName ? ` — ${p.propertyName}` : ''}: ${fmtMoney(amountOf(p))} (${what}; ${p.state === 'overdue' ? 'overdue' : `due ${fmtDate(p.dueDate, 'MMM d')}`})${from ? ` from ${from}` : ''}${p.how ? ` · ${p.how}` : ''}${p.payUrl ? ` · ${p.payUrl}` : ''}`;
    });
    const moves = (plan?.deposits ?? []).filter(d => d.makeUp !== false).map(d => `${d.kind === 'TRANSFER' ? 'Transfer' : 'Deposit'} ${fmtMoney(d.amount)} from ${d.from} into ${d.into}`);
    void navigator.clipboard?.writeText([`Bills to pay — ${fmtMoney(payTotal)}`, ...lines, ...(moves.length ? ['', 'First:', ...moves] : [])].join('\n')).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); });
  }

  const short = plan?.accounts.filter(a => (a.stillShort ?? 0) > 0.005) ?? [];
  const deposits = (plan?.deposits ?? []).filter(d => d.makeUp !== false);
  const properties = new Set(payees.map(p => p.propertyName)).size;
  const fromSelect = (p: Payee, cls: string) => {
    const from = fromOf(p);
    const chosen = choices[p.key];
    return amountOf(p) > 0 && plan ? (
      <select className={cls} value={chosen ?? from ?? ''} onChange={e => setChoices(c => ({ ...c, [p.key]: e.target.value }))}>
        {!from && !chosen && <option value="">—</option>}
        <PayFromOptions plan={plan} wallets={payerWallets} />
      </select>
    ) : <span className="text-gray-600">—</span>;
  };
  const what = (p: Payee) => p.items.map(i => `${monthShort(i.month)} ${fmtMoney(i.owed)}`).join(' · ');

  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)', paddingTop: 'calc(16px + var(--safe-top))', paddingBottom: 'calc(16px + var(--safe-bottom))' }} onClick={onClose}>
      <div className="w-full max-w-5xl max-h-full flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="p-5 pb-3 flex items-start justify-between gap-3 flex-shrink-0">
          <div>
            <p className="text-sm font-semibold text-white">{facts.payments} payment{facts.payments === 1 ? '' : 's'} picked · {facts.items} bill{facts.items === 1 ? '' : 's'} and loan month{facts.items === 1 ? '' : 's'}</p>
            <p className="text-xs text-gray-500 mt-0.5">{properties} propert{properties === 1 ? 'y' : 'ies'} · {fmtMoney(facts.total)} to pay{Math.abs(facts.total - facts.owed) > 0.005 ? ` of ${fmtMoney(facts.owed)} owed` : ''}</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>
        <div className="px-5 pb-5 overflow-y-auto min-h-0 flex-1 space-y-5 text-sm" style={{ overscrollBehavior: 'contain' }}>

          {/* What they add up to */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            <Stat label="To pay" value={fmtMoney(facts.total)} note={`${facts.payments} payment${facts.payments === 1 ? '' : 's'} · ${facts.items} bill${facts.items === 1 ? '' : 's'} and month${facts.items === 1 ? '' : 's'}`} tone="amber" />
            <Stat label="Overdue" value={facts.overdue.n ? fmtMoney(facts.overdue.amount) : 'None'} note={facts.overdue.n ? `${facts.overdue.n} past their due date` : 'nothing past due'} tone={facts.overdue.n ? 'red' : undefined} />
            <Stat label="Due in the next 7 days" value={facts.soon.n ? fmtMoney(facts.soon.amount) : 'None'} note={facts.next ? `next: ${facts.next.label}, ${fmtDate(facts.next.date, 'MMM d')}` : `${facts.soon.n} payment${facts.soon.n === 1 ? '' : 's'}`} />
            <Stat label="Not due yet" value={facts.later.n ? fmtMoney(facts.later.amount) : 'None'} note={facts.autopay.n ? `${fmtMoney(facts.autopay.amount)} of it all on autopay` : 'due after next week'} />
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="rounded-lg p-3" style={tile}>
              <p className="text-[11px] text-gray-500 mb-1">By kind</p>
              {facts.byKind.map(g => <p key={g.label} className="flex justify-between text-xs"><span className="text-gray-300">{g.label} <span className="text-gray-600">· {g.n}</span></span><span className="tabular-nums text-gray-200">{fmtMoney(g.amount)}</span></p>)}
            </div>
            <div className="rounded-lg p-3" style={tile}>
              <p className="text-[11px] text-gray-500 mb-1">By property</p>
              {facts.byProperty.map(g => <p key={g.label} className="flex justify-between text-xs"><span className="text-gray-300 truncate mr-2">{g.label} <span className="text-gray-600">· {g.n}</span></span><span className="tabular-nums text-gray-200">{fmtMoney(g.amount)}</span></p>)}
            </div>
          </div>
          <ul className="text-xs text-gray-400 space-y-1 list-disc pl-4">
            {facts.overdue.n > 0 && <li className="text-red-300">Overdue: {facts.overdue.names.join(', ')} — a late fee may already be on them, and a shut-off notice can follow; pay these first.</li>}
            {facts.next && <li>Next to come due: {facts.next.label}, {fmtMoney(facts.next.amount)} on {fmtDate(facts.next.date, 'MMM d')}.</li>}
            {facts.autopay.n > 0 && <li>On autopay: {facts.autopay.names.join(', ')} — the provider or lender takes it; keep the money in the account it draws on (logging it is only needed if autopay hasn’t recorded it).</li>}
          </ul>

          {/* Where the money is, and where it goes */}
          {paying.length > 0 && (
            <div>
              <p className="text-xs font-semibold text-gray-300 mb-1">Your money, and where to pay them from</p>
              <p className="text-xs text-gray-500 mb-2">Every account&rsquo;s balance less what is pending, and your cash and app balances. Each account&rsquo;s bills (and each loan&rsquo;s months) are one payment from one account; where an account comes up short, cash and checks on hand are deposited first and a transfer covers the rest. Pick an account — or Cash, or an app — in Pay from below and the rest are planned around it.</p>
              {planErr && <p className="text-xs text-red-400">{planErr}</p>}
              {!plan && !planErr && <p className="text-xs text-gray-500">Working it out…</p>}
              {plan && (
                <>
                  <YourMoney plan={plan} wallets={payerWallets} checks={checksOnHand ?? null} fromWallet={fromWallet} deposits={deposits} toPay={payTotal} />
                  {deposits.length > 0 && (
                    <div className="mt-2 space-y-1">
                      <p className="text-xs text-gray-300">First:</p>
                      {deposits.map((d, i) => <p key={i} className="text-xs text-amber-300/90">{d.kind === 'TRANSFER' ? 'Transfer' : 'Deposit'} {fmtMoney(d.amount)} from {d.from} into {d.into}<span className="text-gray-500"> — {d.why}</span></p>)}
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
              {payees.map(p => (
                <div key={p.key} className="rounded-lg p-3 space-y-2" style={tile}>
                  <div className="flex justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <Link to={p.kind === 'loan' ? `/loans/${p.id}` : `/properties/${p.items[0].propertyId}/utilities/${p.id}`} className="text-white">{p.label}</Link>
                      <span className="block text-gray-500">{p.propertyName}</span>
                      <span className="block text-gray-500">{what(p)}</span>
                    </div>
                    <div className="text-right shrink-0">
                      <span className="text-gray-300">{fmtMoney(p.owed)}</span>
                      <span className={`block ${STATE_TONE[p.state]}`}>{p.state === 'overdue' ? 'overdue' : `due ${fmtDate(p.dueDate, 'MMM d')}`}</span>
                      <button onClick={() => onRemove(p.items.map(i => i.key))} className="block text-[11px] text-gray-500 hover:text-red-400 ml-auto">take out</button>
                    </div>
                  </div>
                  <div className="flex gap-2 items-end">
                    <label className="w-28 shrink-0"><span className="block text-[11px] text-gray-500 mb-0.5">Pay</span><input type="number" step="0.01" className="input-dark text-sm w-full" value={amounts[p.key] ?? p.owed.toFixed(2)} onChange={e => setAmounts(a => ({ ...a, [p.key]: e.target.value }))} /></label>
                    <label className="min-w-0 flex-1"><span className="block text-[11px] text-gray-500 mb-0.5">From{choices[p.key] ? ' (your pick)' : ''}</span>{fromSelect(p, 'input-dark text-sm w-full')}</label>
                  </div>
                  {(p.how || p.payUrl) && <p className="text-[11px] text-gray-400">{p.how}{p.payUrl && <ExternalLink href={p.payUrl} className="text-amber-400 ml-1">Pay online ↗</ExternalLink>}</p>}
                </div>
              ))}
              <p className="text-xs text-white font-semibold">{paying.length} to pay · {fmtMoney(payTotal)}</p>
            </div>
            <div className="overflow-x-auto hidden md:block">
              <table className="w-full text-xs">
                <thead><tr className="text-gray-500 uppercase tracking-wider border-b border-white/5">
                  <th className="text-left pb-2">Pay to</th><th className="text-left pb-2">Bills</th><th className="text-left pb-2">Due</th><th className="text-right pb-2">Owed</th><th className="text-right pb-2 pl-2">Pay</th><th className="text-left pb-2 pl-3">Pay from</th><th className="text-left pb-2 pl-3">How</th><th />
                </tr></thead>
                <tbody>
                  {payees.map(p => {
                    const reason = reasonOf(p);
                    return (
                      <tr key={p.key} className="border-b border-white/5 align-top">
                        <td className="py-2 pr-2"><Link to={p.kind === 'loan' ? `/loans/${p.id}` : `/properties/${p.items[0].propertyId}/utilities/${p.id}`} className="text-white hover:text-amber-400">{p.label}</Link><span className="block text-gray-500">{p.propertyName}</span></td>
                        <td className="py-2 pr-2 text-gray-400">{p.items.map(i => <span key={i.key} className="block whitespace-nowrap">{monthShort(i.month)} · {fmtMoney(i.owed)}</span>)}</td>
                        <td className="py-2 whitespace-nowrap text-gray-300">{fmtDate(p.dueDate, 'MMM d')}<span className={`block ${STATE_TONE[p.state]}`}>{STATE_WORD[p.state]}</span></td>
                        <td className="py-2 text-right tabular-nums text-gray-300 whitespace-nowrap">{fmtMoney(p.owed)}</td>
                        <td className="py-2 pl-2 text-right"><input type="number" step="0.01" className="input-dark text-xs w-28 text-right" value={amounts[p.key] ?? p.owed.toFixed(2)} onChange={e => setAmounts(a => ({ ...a, [p.key]: e.target.value }))} /></td>
                        <td className="py-2 pl-3">
                          {fromSelect(p, 'input-dark text-xs max-w-[13rem]')}
                          {choices[p.key] ? <span className="block text-[11px] text-gray-500 mt-0.5">your pick</span> : reason && <span className="block text-[11px] text-gray-500 mt-0.5 max-w-[13rem]">{reason}</span>}
                        </td>
                        <td className="py-2 pl-3 text-gray-400 max-w-[14rem]">
                          {p.how || '—'}
                          {p.payUrl && <ExternalLink href={p.payUrl} className="block text-amber-400 hover:text-amber-300">Pay online ↗</ExternalLink>}
                        </td>
                        <td className="py-2 pl-2"><button onClick={() => onRemove(p.items.map(i => i.key))} className="text-gray-600 hover:text-red-400" title="Take it out of the pick">✕</button></td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot><tr className="text-white font-semibold"><td colSpan={4} className="pt-2">{paying.length} to pay</td><td className="pt-2 text-right tabular-nums">{fmtMoney(payTotal)}</td><td colSpan={3} /></tr></tfoot>
              </table>
            </div>
            <p className="text-[11px] text-gray-500 mt-1.5">An amount typed over what is owed goes on the newest bill (the account&rsquo;s next bill takes it as a credit); under it, the oldest bills are paid first.</p>
          </div>

          {/* Log as paid */}
          <div className="rounded-lg p-3 space-y-2" style={tile}>
            <p className="text-xs font-semibold text-gray-300">Log them as paid</p>
            <div className="flex flex-wrap items-end gap-3">
              <label><span className="block text-[11px] text-gray-500 mb-0.5">Paid on</span><input type="date" className="input-dark text-xs" value={date} max={today} onChange={e => setDate(e.target.value)} /></label>
              <label><span className="block text-[11px] text-gray-500 mb-0.5">How</span>
                <select className="input-dark text-xs" value={method} onChange={e => setMethod(e.target.value)}>
                  <option value="">Each one&rsquo;s usual way</option>
                  {HOW.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
              <span className="text-[11px] text-gray-500 pb-1.5">Each bill and loan month is logged for its own month.</span>
            </div>
            <label className="flex items-start gap-2 text-xs text-gray-300 cursor-pointer">
              <input type="checkbox" className="mt-0.5" checked={hold && method !== 'CARD'} disabled={method === 'CARD'} onChange={e => setHoldTouched(e.target.checked)} />
              <span>They haven&rsquo;t come out of the accounts yet — show each as pending on the account it&rsquo;s paid from<span className="block text-gray-500">{method === 'CARD' ? 'Paid by card: nothing comes out of a bank account now.' : 'Each clears when the bank shows it (a check when it’s cashed), so the balances above stay true meanwhile.'}</span></span>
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
