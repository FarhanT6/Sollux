import { useEffect, useMemo, useState } from 'react';
import { getBankAccounts, setUtilityAutopay, type AutopayLine, type AutopaySkip } from '../../api/client';
import type { BankAccount } from '../../types';
import { describeApiError } from '../../lib/apiError';
import { fmtMoney } from '../../lib/money';
import { billMonthLabel, fmtDate, todayISO } from '../../lib/date';

const day = (v: string | null | undefined) => (v ? String(v).slice(0, 10) : null);

/**
 * The account is on the provider's autopay (services/autopay.ts): each bill due from the one chosen is
 * recorded paid on the day autopay takes it — on the due date or a few days before — from the account
 * it draws on, so the bills stop reading overdue. What it records now is shown before saving, and each
 * bill from the start it leaves says why: one the provider's next bill still carries as past due was not
 * taken (it stays owed); one the owner marked unpaid or whose record they deleted can be recorded with
 * "Autopay paid it".
 */
export default function AutopayDialog({ account, statements, defaultSince, onClose, onSaved }: {
  account: { id: string; providerName: string; autopay?: boolean; autopayBankAccountId?: string | null; autopayDaysBefore?: number | null; autopaySince?: string | null };
  /** The account's bills, newest first. */
  statements: { id: string; statementDate: string; billingPeriodEnd?: string | null; dueDate?: string | null; amountDue?: number | string | null }[];
  /** The bill to start from when autopay is first turned on: the oldest one still open. */
  defaultSince: string | null;
  onClose: () => void;
  onSaved: (recorded: AutopayLine[], on: boolean) => void;
}) {
  const [on, setOn] = useState(account.autopay ?? true);
  const [banks, setBanks] = useState<BankAccount[]>([]);
  const [bankId, setBankId] = useState<string>(account.autopayBankAccountId ?? '');
  const [daysBefore, setDaysBefore] = useState<number>(account.autopayDaysBefore ?? 0);
  const [since, setSince] = useState<string>(day(account.autopaySince) ?? defaultSince ?? todayISO());
  const [preview, setPreview] = useState<AutopayLine[] | null>(null);
  const [skipped, setSkipped] = useState<AutopaySkip[]>([]);
  // Bills the owner says autopay did pay, past their own mark or deletion.
  const [force, setForce] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => { getBankAccounts().then(b => setBanks(b.filter(x => x.isActive !== false))).catch(() => setBanks([])); }, []);

  // The bills to start from: each recent bill's due date, and today for "only bills from now on".
  const starts = useMemo(() => {
    const seen = new Set<string>();
    const out: { value: string; label: string }[] = [];
    for (const s of statements.slice(0, 12)) {
      const due = day(s.dueDate);
      if (!due || seen.has(due)) continue;
      seen.add(due);
      out.push({ value: due, label: `The ${billMonthLabel(s)} bill onward (due ${fmtDate(due, 'MMM d')}${s.amountDue != null ? `, ${fmtMoney(Number(s.amountDue))}` : ''})` });
    }
    const today = todayISO();
    if (!seen.has(today)) out.unshift({ value: today, label: 'Only bills due from today on' });
    if (!out.some(o => o.value === since)) out.push({ value: since, label: `Bills due from ${fmtDate(since, 'MMM d, yyyy')}` });
    return out;
  }, [statements, since]);

  useEffect(() => {
    if (!on) { setPreview([]); return; }
    let live = true;
    setPreview(null);
    setUtilityAutopay(account.id, { autopay: true, bankAccountId: bankId || null, daysBefore, since, preview: true, force })
      .then(r => { if (live) { setPreview(r.recorded); setSkipped(r.skipped ?? []); } })
      .catch(() => { if (live) { setPreview([]); setSkipped([]); } });
    return () => { live = false; };
  }, [account.id, on, bankId, daysBefore, since, force]);

  async function save() {
    setSaving(true); setErr('');
    try {
      const r = await setUtilityAutopay(account.id, { autopay: on, bankAccountId: bankId || null, daysBefore, since, force });
      onSaved(r.recorded, on);
    } catch (e) { setErr(describeApiError(e, 'Could not save autopay.')); setSaving(false); }
  }

  const bank = banks.find(b => b.id === bankId);
  const from = bank ? ` from ${bank.name}${bank.last4 ? ` ··${bank.last4}` : ''}` : '';
  const total = (preview ?? []).reduce((t, l) => t + l.amount, 0);
  const billOf = (id: string) => statements.find(s => s.id === id);
  const billName = (id: string, due: string) => { const s = billOf(id); return s ? `The ${billMonthLabel(s)} bill` : `The bill due ${fmtDate(due, 'MMM d, yyyy')}`; };
  const why = (k: AutopaySkip): string => {
    switch (k.reason) {
      case 'carried': return `${account.providerName}'s bill of ${fmtDate(k.carriedBy!.statementDate, 'MMM d')} still carries it as past due (${fmtMoney(k.carriedBy!.pastDue)}), so autopay did not take it — it stays owed until a payment is logged.`;
      case 'marked-unpaid': return 'You marked it unpaid.';
      case 'marked-paid': return 'You marked it paid.';
      case 'removed': return 'You deleted the payment autopay recorded for it.';
      default: return 'Payments already logged pay it.';
    }
  };
  // The ones worth reading: not those already paid.
  const notes = skipped.filter(k => k.reason !== 'covered' && k.reason !== 'marked-paid');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div className="w-full max-w-lg max-h-[90vh] flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="p-5 pb-3 flex items-start justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-white">Autopay · {account.providerName}</p>
            <p className="text-xs text-gray-500 mt-0.5">When {account.providerName} takes each bill on its own, Sollux records it paid on that day, so its bills stop reading overdue and the pay planner keeps the money in the account it comes from.</p>
          </div>
          <button onClick={onClose} className="text-gray-500 hover:text-white" aria-label="Close">✕</button>
        </div>

        <div className="px-5 pb-5 overflow-y-auto space-y-4 text-sm">
          <div className="flex gap-2">
            <button onClick={() => setOn(true)} className={`flex-1 text-xs px-3 py-2 rounded-lg border ${on ? 'border-amber-500 text-amber-400 bg-amber-900/20' : 'border-white/10 text-gray-400'}`}>On autopay</button>
            <button onClick={() => setOn(false)} className={`flex-1 text-xs px-3 py-2 rounded-lg border ${!on ? 'border-amber-500 text-amber-400 bg-amber-900/20' : 'border-white/10 text-gray-400'}`}>Not on autopay</button>
          </div>

          {on && (
            <>
              <label className="block">
                <span className="block text-xs text-gray-400 mb-1">Taken from</span>
                <select className="input-dark w-full text-sm" value={bankId} onChange={e => setBankId(e.target.value)}>
                  <option value="">A card, or not sure</option>
                  {banks.map(b => <option key={b.id} value={b.id}>{b.name}{b.last4 ? ` ··${b.last4}` : ''}{b.nickname ? ` · ${b.nickname}` : ''}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="block text-xs text-gray-400 mb-1">When it is taken</span>
                <select className="input-dark w-full text-sm" value={daysBefore} onChange={e => setDaysBefore(Number(e.target.value))}>
                  <option value={0}>On the due date</option>
                  {[1, 2, 3, 4, 5, 7].map(n => <option key={n} value={n}>{n} day{n === 1 ? '' : 's'} before the due date</option>)}
                </select>
              </label>
              <label className="block">
                <span className="block text-xs text-gray-400 mb-1">Paid by autopay from</span>
                <select className="input-dark w-full text-sm" value={since} onChange={e => setSince(e.target.value)}>
                  {starts.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <span className="block text-xs text-gray-600 mt-1">Bills due before this stay as they are.</span>
              </label>

              <div className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
                {preview == null ? <p className="text-xs text-gray-500">Working out what autopay has paid…</p>
                  : preview.length === 0 ? <p className="text-xs text-gray-400">{notes.length ? 'Nothing to record now.' : <>Nothing to record now: each bill from here is recorded paid on its autopay day{from}.</>}</p>
                  : <>
                      <p className="text-xs text-gray-300 mb-1.5">Recorded as paid by autopay{from} — {fmtMoney(total)} on {preview.length} bill{preview.length === 1 ? '' : 's'}:</p>
                      <ul className="space-y-0.5">
                        {preview.map(l => (
                          <li key={l.statementId} className="flex justify-between text-xs text-gray-400">
                            <span>Bill due {fmtDate(l.dueDate, 'MMM d, yyyy')} · taken {fmtDate(l.date, 'MMM d')}</span>
                            <span className="tabular-nums text-gray-300">{fmtMoney(l.amount)}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="text-xs text-gray-600 mt-1.5">If one of these did not go through, delete its payment afterwards — it will not be recorded again.</p>
                    </>}
                {preview != null && notes.length > 0 && (
                  <div className="mt-3 pt-2.5 space-y-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
                    <p className="text-xs text-gray-300">Not recorded:</p>
                    {notes.map(k => (
                      <div key={k.statementId} className="text-xs">
                        <div className="flex justify-between gap-3">
                          <span className="text-gray-200">{billName(k.statementId, k.dueDate)} · due {fmtDate(k.dueDate, 'MMM d')}</span>
                          <span className="tabular-nums text-gray-300">{fmtMoney(k.amount)}</span>
                        </div>
                        <p className={k.reason === 'carried' ? 'text-amber-300/90' : 'text-gray-500'}>{why(k)}</p>
                        {(k.reason === 'marked-unpaid' || k.reason === 'removed') && (
                          <button onClick={() => setForce(f => [...f, k.statementId])} className="text-amber-400 hover:text-amber-300 mt-0.5">Autopay paid it — record it</button>
                        )}
                      </div>
                    ))}
                    {notes.some(k => k.reason === 'carried') && <p className="text-xs text-gray-600">Paid another way? Log the payment on the bill. If autopay only started with a later bill, these were never autopay&rsquo;s.</p>}
                  </div>
                )}
              </div>
            </>
          )}
          {!on && account.autopay && <p className="text-xs text-gray-400">Bills from now on are left for you to pay. What autopay already recorded stays.</p>}

          {err && <p className="text-xs text-red-400">{err}</p>}
          <div className="flex justify-end gap-2">
            <button onClick={onClose} className="btn text-xs">Cancel</button>
            <button onClick={() => void save()} disabled={saving || (on && preview == null)} className="btn btn-primary text-xs disabled:opacity-40">{saving ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
