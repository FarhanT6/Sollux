import { useState } from 'react';
import { Link } from 'react-router-dom';
import { deleteCardPayment, deleteCardTransaction, refreshCard, updateCreditCard, type CardNowLineT, type CreditCardT } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate, fmtMoment } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';

/**
 * A card between statements: the last statement's balance, what was charged, credited and paid since, and what that
 * comes to now — with each of those lines, to edit or take off. A connected card keeps itself current; one that is
 * not says so and how to.
 */
const SHOWN = 6;
/** An estimate, to the nearest ten dollars. */
const about = (n: number) => `$${(Math.round(n / 10) * 10).toLocaleString('en-US')}`;

function Sum({ label, value, tone = 'text-gray-200', strong }: { label: React.ReactNode; value: string; tone?: string; strong?: boolean }) {
  return (
    <div className={`flex justify-between gap-3 py-1.5 text-sm ${strong ? 'font-semibold' : ''}`} style={{ borderTop: strong ? '1px solid rgba(255,255,255,0.12)' : undefined }}>
      <span className={strong ? 'text-white' : 'text-gray-400'}>{label}</span><span className={`tabular-nums whitespace-nowrap ${tone}`}>{value}</span>
    </div>
  );
}

export default function CardSince({ card, onAdd, onBalance, onEdit, onChanged }: {
  card: CreditCardT; onAdd: () => void; onBalance: () => void; onEdit: (l: CardNowLineT) => void; onChanged: () => void;
}) {
  const now = card.position.now;
  const [all, setAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const lines = all ? now.lines : now.lines.slice(0, SHOWN);
  const conn = card.connection;
  const count = (n: number) => (n > 1 ? ` (${n})` : '');
  const since = now.statement ? fmtDate(now.statement.day, 'MMM d') : null;

  async function run(go: () => Promise<unknown>, failed: string) {
    setBusy(true); setNote(null);
    try { await go(); onChanged(); } catch (e) { setNote(describeApiError(e, failed)); }
    finally { setBusy(false); }
  }
  const refresh = () => run(async () => { const r = await refreshCard(card.id); if (r.message) setNote(r.message); }, 'The bank did not answer.');
  const remove = (l: CardNowLineT) => {
    if (!confirm(l.type === 'PAYMENT' ? 'Delete this payment?' : 'Delete this transaction?')) return;
    void run(() => (l.type === 'PAYMENT' ? deleteCardPayment(l.id) : deleteCardTransaction(l.id)), 'Could not delete it.');
  };

  return (
    <div className="card p-4 mb-4">
      <div className="flex items-center gap-2 flex-wrap mb-2">
        <p className="text-sm font-semibold text-white mr-auto">{since ? `Since the ${since} statement` : 'On the card now'}</p>
        <button onClick={onAdd} className="btn text-xs">+ Purchase or credit</button>
        <button onClick={onBalance} className="btn text-xs">Set balance</button>
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-8 gap-y-3">
        <div>
          {now.statement && <Sum label={`${since} statement balance`} value={fmtMoney(now.statement.balance)} />}
          {now.charges.count > 0 && <Sum label={`Purchases and fees${count(now.charges.count)}`} value={`+ ${fmtMoney(now.charges.amount)}`} />}
          {now.credits.count > 0 && <Sum label={`Refunds and credits${count(now.credits.count)}`} value={`− ${fmtMoney(now.credits.amount)}`} tone="text-emerald-400" />}
          {(now.payments.count > 0 || now.payments.amount !== 0) && <Sum label={`Payments${count(now.payments.count)}`} value={`− ${fmtMoney(now.payments.amount)}`} tone="text-emerald-400" />}
          {Math.abs(now.notItemized) >= 0.01 && <Sum label={now.statement ? 'Other activity, not listed here' : 'Balance before these'} value={`${now.notItemized < 0 ? '−' : '+'} ${fmtMoney(Math.abs(now.notItemized))}`} />}
          <Sum strong label="Balance now" value={fmtMoney(now.balance)} tone="text-white" />
          {now.pending.count > 0 && <p className="text-xs text-gray-500">{now.pending.inBalance ? 'Includes' : 'Not counting'} {fmtMoney(Math.abs(now.pending.amount))} still pending.</p>}

          <div className="mt-2 text-xs text-gray-500 space-y-1">
            {now.source === 'BANK' && <p>{now.bankName ?? 'The bank'}’s own balance{now.at ? `, updated ${fmtMoment(new Date(now.at).toISOString())}` : ''}.</p>}
            {now.source === 'ENTERED' && <p>You set {fmtMoney(now.from)} on {fmtDate(now.asOf, 'MMM d')}. What came after counts on top. <button disabled={busy} onClick={() => void run(() => updateCreditCard(card.id, { currentBalance: null }), 'Could not clear it.')} className="text-amber-400 hover:text-amber-300">Clear it</button></p>}
            {conn?.bank
              ? <p>Connected to {conn.bank}: purchases, credits and payments come in on their own. <button onClick={() => void refresh()} disabled={busy} className="text-amber-400 hover:text-amber-300 disabled:opacity-50">{busy ? 'Checking…' : 'Check now'}</button></p>
              : card.status !== 'CLOSED' && (
                <>
                  {now.usual && <p>You usually put about {about(now.usual.aMonth)} a month on it, so around {about(now.usual.more)} more may be on it by now.</p>}
                  {conn && conn.options.length > 0 ? (
                    <p>Is this one of your connected cards?{' '}
                      <select className="input-dark text-xs" value="" disabled={busy} onChange={e => { const id = e.target.value; if (id) void run(() => updateCreditCard(card.id, { bankAccountId: id }), 'Could not link it.'); }}>
                        <option value="">Choose…</option>{conn.options.map(o => <option key={o.id} value={o.id}>{o.bank && !o.name.includes(o.bank) ? `${o.bank} ` : ''}{o.name}</option>)}
                      </select></p>
                  ) : (
                    <p>Not connected: only what is listed here counts. <Link to="/settings?tab=banking" className="text-amber-400 hover:text-amber-300">Connect this card</Link> and its balance and purchases come in on their own.</p>
                  )}
                </>
              )}
            {now.purchasesMissing && <p className="text-amber-400">More was paid than the purchases listed here, so some are missing. Set the balance from the card’s app to put it right.</p>}
            {now.statementLate && <p className="text-amber-400">This statement closed over a month ago. Upload the newer one to bring the card up to date.</p>}
            {note && <p className="text-amber-400">{note}</p>}
          </div>
        </div>

        <div>
          {now.lines.length === 0 && <p className="text-sm text-gray-500">Nothing on the card since{since ? ` ${since}` : ''}.</p>}
          {lines.map(l => (
            <div key={`${l.type}-${l.id}`} className="flex items-center gap-3 py-1.5 text-sm" style={{ borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
              <span className="text-xs text-gray-500 w-12 flex-shrink-0">{fmtDate(l.day, 'MMM d')}</span>
              <button onClick={() => onEdit(l)} className="flex-1 min-w-0 text-left text-gray-200 hover:text-white">
                <span className="block truncate">{l.what}</span>
                {(l.pending || l.seen !== 'yes' || !['PURCHASE', 'PAYMENT'].includes(l.kind)) && (
                  <span className="block text-xs text-gray-500">
                    {[!['PURCHASE', 'PAYMENT'].includes(l.kind) ? l.kind.replace('_', ' ').toLowerCase() : null, l.pending ? 'pending' : null, l.seen === 'coming' ? 'not on the card yet' : null, l.seen === 'no' ? 'not on the card, so not counted' : null].filter(Boolean).join(' · ')}
                  </span>
                )}
              </button>
              <span className={`tabular-nums whitespace-nowrap ${!l.counted ? 'text-gray-600' : l.amount < 0 ? 'text-emerald-400' : 'text-white'}`}>{l.amount < 0 ? '−' : ''}{fmtMoney(Math.abs(l.amount))}</span>
              <button onClick={() => onEdit(l)} className="text-xs text-amber-400 hover:text-amber-300">Edit</button>
              <button onClick={() => remove(l)} disabled={busy} aria-label="Delete" className="text-xs text-gray-600 hover:text-red-400">✕</button>
            </div>
          ))}
          {now.lines.length > SHOWN && <button onClick={() => setAll(v => !v)} className="text-xs text-amber-400 hover:text-amber-300 mt-2">{all ? 'Show fewer' : `Show all ${now.lines.length}`}</button>}
        </div>
      </div>
    </div>
  );
}
