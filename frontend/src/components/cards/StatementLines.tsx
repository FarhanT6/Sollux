import { useState } from 'react';
import { getCreditCard, saveCardStatement, type CreditCardT } from '../../api/client';

type Line = { date: string; kind: string; amount: number; description: string };
const cents = (v: unknown) => Math.round(Number(v) * 100);
const validDay = (d: string) => /^\d{4}-\d\d-\d\d$/.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);

// Reconcile each group separately. Repeated identical purchases are valid rows.
export function readLines(text: string, card: CreditCardT) {
  const groups = new Map<string, Line[]>();
  for (const [i, row] of text.trim().split(/\r?\n/).entries()) {
    const [close, date, kind, value, description, ...extra] = row.split('\t');
    // Adjustments can carry the original transaction date across several cycles.
    const adjustment = ['CREDIT','PURCHASE'].includes(kind) && /\b(?:adjustment|account transfer|acct bal transfer)\b/i.test(description);
    const reversal = kind === 'PAYMENT' && /\b(?:returned (?:internet |phone |online )?(?:payment|pmt)|payment reversal)\b/i.test(description);
    if (!validDay(close) || !validDay(date) || date > close || Date.parse(close) - Date.parse(date) > (adjustment ? 180 : 62) * 86400000 ||
        !['PAYMENT','PURCHASE','CREDIT','INTEREST','FEE'].includes(kind) ||
        !/^-?\d{1,9}\.\d{2}$/.test(value) || !Number(value) || !description?.trim() || extra.length ||
        (Number(value) < 0) !== (kind === 'CREDIT' || (kind === 'PAYMENT' && !reversal))) throw new Error('Check row ' + (i + 1));
    const group = groups.get(close) ?? [];
    group.push({ date, kind, amount: Number(value), description: description.trim() });
    groups.set(close, group);
  }
  return Array.from(groups, ([close, transactions]) => {
    const s = card.statements?.find(x => x.closingDate.slice(0, 10) === close);
    if (!s || s.transactionCount !== 0 || s.ownerEdited || s.fromEmail || s.previousBalance == null || transactions.length > 2000)
      throw new Error('Expected an unchanged statement without lines for ' + close);
    if (transactions.reduce((n, t) => n + cents(t.amount), 0) !== cents(s.newBalance) - cents(s.previousBalance))
      throw new Error('Amounts do not reconcile for ' + close);
    return { close, transactions, id: s.id, balance: Number(s.newBalance) };
  });
}

export default function StatementLines({ card, reload }: { card: CreditCardT; reload: () => Promise<void> }) {
  const [text, setText] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  async function run() {
    setBusy(true);
    try {
      const groups = readLines(text, await getCreditCard(card.id));
      const count = groups.reduce((n, g) => n + g.transactions.length, 0);
      if (!ready) {
        setMessage(count + ' lines reconcile across ' + groups.length + ' statements on ' + card.name);
        setReady(true);
        return;
      }
      setReady(false);
      for (const [i, g] of groups.entries()) {
        setMessage('Saving ' + (i + 1) + ' of ' + groups.length + ' · ' + g.close);
        const current = (await getCreditCard(card.id)).statements?.find(s => s.id === g.id);
        if (!current || current.transactionCount !== 0 || current.ownerEdited ||
            current.closingDate.slice(0, 10) !== g.close || Number(current.newBalance) !== g.balance)
          throw new Error('Statement changed. Check ' + g.close);
        // Omit files and optional summary fields to preserve the original documents and figures.
        const saved = await saveCardStatement(card.id, {
          statement: { closingDate: current.closingDate, newBalance: g.balance }, transactions: g.transactions,
        });
        if (saved.statement.id !== g.id || saved.transactionsAdded !== g.transactions.length)
          throw new Error('Check the saved lines for ' + g.close);
        setText(t => t.split('\n').filter(line => !line.startsWith(g.close + '\t')).join('\n'));
      }
      setMessage('Saved ' + count + ' lines across ' + groups.length + ' statements.');
    } catch (e) {
      setReady(false);
      setMessage(e instanceof Error ? e.message : 'Could not complete import.');
    } finally {
      setBusy(false);
      if (ready) await reload();
    }
  }
  return <details className="my-3 text-xs text-gray-400">
    <summary className="cursor-pointer">Add missing statement lines</summary>
    <p className="my-2">Paste tab-separated rows without a header. Use closing date, transaction date (both YYYY-MM-DD), kind (PURCHASE, PAYMENT, CREDIT, INTEREST or FEE), signed amount with two decimals, and description. Payments and credits are negative. Use PAYMENT with a positive amount for a returned payment or payment reversal. Only empty statements can be filled.</p>
    <textarea className="input-dark w-full" aria-label="Statement lines" rows={5} value={text} disabled={busy}
      onChange={e => { setText(e.target.value); setReady(false); setMessage(''); }} />
    <button className="btn my-2" disabled={busy || !text.trim()} onClick={() => void run()}>{ready ? 'Save reconciled lines' : 'Check lines'}</button>
    <p role="status">{message}</p>
  </details>;
}
