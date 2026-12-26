import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getBankTrail, labelBankLine, syncPlaidBalances, type BankTrailT, type BankTrailLine, type BankGroupTotal } from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { WALLET_PAGE } from '../../lib/moneyPicture';
import { useDataRefresh } from '../../lib/dataChanged';

/**
 * The bank check (Where it went → Bank check): every line of the owner's connected checking and savings accounts over
 * the period, each account's balance at the start and end by the bank's own lines, and what went out split into what
 * Sollux has a record of and what it has not — grouped, so the money that "just disappears" is listed, with a
 * "What was it?" on each line (services/bankTrail.ts).
 */

const card = { background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' };
const signed = (n: number) => (n < 0 ? `−${fmtMoney(-n)}` : fmtMoney(n));

export default function BankCheck({ from, to }: { from: string; to: string }) {
  const [data, setData] = useState<BankTrailT | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [find, setFind] = useState('');
  const load = (refresh = false) => getBankTrail(from, to, refresh).then(d => { setData(d); setErr(''); }).catch(e => setErr(describeApiError(e, 'Could not read the bank lines.')));
  useEffect(() => { setData(null); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [from, to]);
  useDataRefresh(() => load());

  async function refresh() {
    setBusy(true);
    try { await syncPlaidBalances().catch(() => null); await load(true); } finally { setBusy(false); }
  }

  const q = find.trim().toLowerCase();
  const shown = useMemo(() => (data?.lines ?? []).filter(l => !q || `${l.name} ${l.merchant ?? ''} ${l.what} ${l.group} ${l.accountName} ${l.amount.toFixed(2)}`.toLowerCase().includes(q)), [data, q]);

  if (err) return <p className="text-sm text-red-400">{err}</p>;
  if (!data) return <p className="text-sm text-gray-500">Reading your bank lines…</p>;
  if (!data.connected) {
    return (
      <div className="rounded-xl p-5 max-w-2xl" style={card}>
        <p className="text-sm font-semibold text-white mb-1">Connect your bank accounts to check them</p>
        <p className="text-sm text-gray-400">Once a bank is connected in <Link to="/settings?tab=banking" className="text-amber-400 hover:text-amber-300">Settings → Banking</Link>, every line it shows comes in here: your balance at the start of the month, everything in and out, and what went out with no record in Sollux.</p>
        {data.notConnected.length > 0 && <p className="text-xs text-gray-500 mt-2">Typed in by hand, not read from a bank: {data.notConnected.join(', ')}.</p>}
      </div>
    );
  }

  const s = data.summary;
  const unrecorded = shown.filter(l => l.out && !l.recorded && l.kind !== 'move');
  const recorded = shown.filter(l => l.out && l.recorded && l.kind !== 'move');
  const cameIn = shown.filter(l => !l.out && l.kind !== 'move');
  const moves = shown.filter(l => l.kind === 'move');
  const endLabel = to >= todayISO() ? 'Now' : `On ${fmtDate(to, 'MMM d')}`;

  return (
    <div className="space-y-4">
      <div className="rounded-xl p-4" style={card}>
        <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
          <div>
            <p className="text-sm font-semibold text-white">Your bank accounts</p>
            <p className="text-xs text-gray-500">{data.accounts.length} account{data.accounts.length === 1 ? '' : 's'} read from the bank · money moved between them left out</p>
          </div>
          <button onClick={() => void refresh()} disabled={busy} className="btn text-xs">{busy ? 'Reading the bank…' : 'Refresh from the bank'}</button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Figure label={`On ${fmtDate(from, 'MMM d')}`} value={s.start} />
          <Figure label="Came in" value={s.in} sign="+" tone="good" />
          <Figure label="Went out" value={s.out} sign="−" />
          <Figure label={endLabel} value={s.end} strong />
        </div>
        {s.start != null && s.end != null && (
          <p className="text-xs text-gray-500 mt-2 tabular-nums">{fmtMoney(s.start)} + {fmtMoney(s.in)} − {fmtMoney(s.out)}{Math.abs(s.betweenNet) > 0.005 ? ` ${s.betweenNet < 0 ? '−' : '+'} ${fmtMoney(Math.abs(s.betweenNet))} marked between accounts` : ''} = {fmtMoney(s.end)}</p>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="rounded-xl px-4 py-3" style={{ ...card, border: '1px solid rgba(245,166,35,0.35)' }}>
          <p className="text-xs text-gray-500">Went out — not in Sollux</p>
          <p className="text-2xl font-semibold tabular-nums text-amber-300 mt-0.5">{fmtMoney(s.outUnrecorded.total)}</p>
          <p className="text-[11px] text-gray-500 mt-0.5">no bill, loan, card, tax or expense record matches it</p>
        </div>
        <div className="rounded-xl px-4 py-3" style={card}>
          <p className="text-xs text-gray-500">Went out — in Sollux</p>
          <p className="text-xl font-semibold tabular-nums text-white mt-0.5">{fmtMoney(s.outRecorded.total)}</p>
          <p className="text-[11px] text-gray-500 mt-0.5">matched to a payment or expense on record</p>
        </div>
        <div className="rounded-xl px-4 py-3" style={card}>
          <p className="text-xs text-gray-500">To your cash &amp; apps</p>
          <p className="text-xl font-semibold tabular-nums text-white mt-0.5">{fmtMoney(s.toCash)}</p>
          <p className="text-[11px] text-gray-500 mt-0.5">cash taken out, Venmo and the apps funded{s.between > 0 ? ` · ${fmtMoney(s.between)} moved between your accounts` : ''}</p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <input className="input-dark text-sm w-full max-w-sm" placeholder="Find a line — a name or an amount" value={find} onChange={e => setFind(e.target.value)} />
        {q && <span className="text-xs text-gray-500">{shown.length} line{shown.length === 1 ? '' : 's'}</span>}
      </div>

      <Section title="Went out — not in Sollux" total={sumOf(unrecorded)} lines={unrecorded} open={unrecorded.length <= 40} choices={data.choices.out} labels
        hint="Each line the bank shows that no record in Sollux accounts for. Say what one was and it is counted as that — and so is every other line from the same payee." />
      <Section title="Went out — in Sollux" total={sumOf(recorded)} lines={recorded} />
      <Section title="Came in" total={sumOf(cameIn)} lines={cameIn} choices={data.choices.in} labels incoming />
      {moves.length > 0 && <Section title="Moved — between your accounts, and to or from cash & apps" total={sumOf(moves.filter(l => l.out))} lines={moves} choices={data.choices.out} labels />}

      <div className="rounded-xl p-4" style={card}>
        <p className="text-sm font-semibold text-white mb-2">By account</p>
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[520px]">
            <thead><tr className="text-xs text-gray-500 text-left"><th className="py-1 font-normal">Account</th><th className="py-1 font-normal text-right">Start</th><th className="py-1 font-normal text-right">In</th><th className="py-1 font-normal text-right">Out</th><th className="py-1 font-normal text-right">End</th></tr></thead>
            <tbody>
              {data.accounts.map(a => (
                <tr key={a.id} style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
                  <td className="py-1.5 text-gray-300">{a.name}{a.balanceOn && <span className="block text-[11px] text-gray-600">bank balance {fmtMoney(a.balance ?? 0)} on {fmtDate(a.balanceOn, 'MMM d')}</span>}</td>
                  <td className="py-1.5 text-right tabular-nums text-gray-300">{a.start == null ? '—' : signed(a.start)}</td>
                  <td className="py-1.5 text-right tabular-nums text-emerald-400">{fmtMoney(a.in)}</td>
                  <td className="py-1.5 text-right tabular-nums text-gray-300">{fmtMoney(a.out)}</td>
                  <td className="py-1.5 text-right tabular-nums text-white">{a.end == null ? '—' : signed(a.end)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="text-xs text-gray-500 space-y-1 max-w-3xl">
        {data.feed.filter(f => !f.ok).map(f => <p key={f.bank} className="text-red-400">{f.bank}: {f.message}</p>)}
        {data.notes.map(n => <p key={n}>{n}</p>)}
        {data.pending > 0 && <p>{data.pending} line{data.pending === 1 ? ' is' : 's are'} still pending at the bank and left out until {data.pending === 1 ? 'it posts' : 'they post'}.</p>}
        {data.notConnected.length > 0 && <p>Not read from a bank (typed in by hand): {data.notConnected.join(', ')}. Cash and app balances are on <Link to={WALLET_PAGE} className="text-amber-400 hover:text-amber-300">Cash, checks &amp; apps</Link>.</p>}
        <p>Card purchases are not listed one by one: what you paid the card from the bank is. The bank usually keeps about 90 days of lines.</p>
      </div>
    </div>
  );
}

const sumOf = (ls: BankTrailLine[]) => Math.round(ls.reduce((t, l) => t + l.amount, 0) * 100) / 100;

function Figure({ label, value, sign, tone, strong }: { label: string; value: number | null; sign?: string; tone?: 'good'; strong?: boolean }) {
  return (
    <div>
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`tabular-nums mt-0.5 ${strong ? 'text-xl font-semibold text-white' : `text-lg ${tone === 'good' ? 'text-emerald-400' : 'text-gray-200'}`}`}>
        {value == null ? '—' : `${sign ?? ''}${sign ? ' ' : ''}${value < 0 && !sign ? '−' : ''}${fmtMoney(Math.abs(value))}`}
      </p>
    </div>
  );
}

function groupsOf(lines: BankTrailLine[]): (BankGroupTotal & { lines: BankTrailLine[] })[] {
  const by = new Map<string, BankGroupTotal & { lines: BankTrailLine[] }>();
  for (const l of lines) {
    const g = by.get(l.group) ?? { group: l.group, total: 0, count: 0, lines: [] };
    // Money moved between the owner's accounts shows both sides; it is counted once, as it left.
    const counts = l.group !== 'Between your accounts' || l.out;
    if (counts) g.total = Math.round((g.total + l.amount) * 100) / 100;
    g.count++; g.lines.push(l);
    by.set(l.group, g);
  }
  return [...by.values()].sort((a, b) => b.total - a.total);
}

function Section({ title, total, lines, open: startOpen, choices, labels, incoming, hint }: {
  title: string; total: number; lines: BankTrailLine[]; open?: boolean; choices?: string[]; labels?: boolean; incoming?: boolean; hint?: string;
}) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const groups = groupsOf(lines);
  return (
    <div className="rounded-xl p-4" style={card}>
      <p className="text-sm font-semibold text-white">{title} · <span className={incoming ? 'text-emerald-400' : ''}>{fmtMoney(total)}</span></p>
      {hint && <p className="text-xs text-gray-500 mt-0.5">{hint}</p>}
      {groups.length === 0 && <p className="text-xs text-gray-500 mt-2">Nothing here in these dates.</p>}
      <div className="mt-2">
        {groups.map(g => {
          const isOpen = open[g.group] ?? !!startOpen;
          return (
            <div key={g.group} className="py-1" style={{ borderTop: '1px solid rgba(255,255,255,0.05)' }}>
              <button onClick={() => setOpen(o => ({ ...o, [g.group]: !isOpen }))} className="w-full flex justify-between gap-2 text-sm text-left py-0.5">
                <span className="text-gray-200">{isOpen ? '▾' : '▸'} {g.group} <span className="text-gray-600 text-xs">{g.count}</span></span>
                <span className={`tabular-nums ${incoming ? 'text-emerald-400' : 'text-gray-100'}`}>{fmtMoney(g.total)}</span>
              </button>
              {isOpen && <div className="pl-4 mt-1 mb-1 divide-y divide-white/5">{g.lines.map(l => <LineRow key={l.id} l={l} choices={choices} labels={labels} />)}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function LineRow({ l, choices, labels }: { l: BankTrailLine; choices?: string[]; labels?: boolean }) {
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState(l.ownerKind ?? '');
  const [note, setNote] = useState(l.ownerNote ?? '');
  const [err, setErr] = useState('');
  async function save(clear = false) {
    setErr('');
    try { await labelBankLine(l.id, clear ? { kind: null, note: null } : { kind: kind || null, note: note || null }); setEditing(false); }
    catch (e) { setErr(describeApiError(e, 'Could not save it.')); }
  }
  const bankWords = l.merchant && l.merchant !== l.name ? `${l.merchant} · ${l.name}` : l.name;
  const how = l.how === 'record' || l.how === 'linked' ? 'on record' : l.how === 'pair' ? 'paired' : l.how === 'you' ? 'you said' : l.how === 'learned' ? 'as you said for this payee before' : null;
  return (
    <div className="py-1.5 text-xs">
      <div className="flex items-start gap-2">
        <span className="text-gray-500 w-12 shrink-0">{fmtDate(l.date, 'MMM d')}</span>
        <span className="flex-1 min-w-0">
          <span className="text-gray-200 break-words">{l.how === 'words' ? bankWords : l.what}</span>
          <span className="block text-gray-500 truncate">{[l.how !== 'words' ? bankWords : null, l.accountName, how].filter(Boolean).join(' · ')}</span>
        </span>
        <span className={`tabular-nums shrink-0 ${l.out ? 'text-gray-200' : 'text-emerald-400'}`}>{l.out ? '' : '+'}{fmtMoney(l.amount)}</span>
        {labels && choices && !l.recorded && <button onClick={() => setEditing(e => !e)} className="text-amber-400 hover:text-amber-300 shrink-0">{l.ownerKind ? 'Edit' : 'What was it?'}</button>}
      </div>
      {editing && choices && (
        <div className="flex flex-wrap items-center gap-2 mt-1.5 pl-14">
          <select className="input-dark text-xs" value={kind} onChange={e => setKind(e.target.value)}>
            <option value="">Let Sollux guess</option>
            {choices.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <input className="input-dark text-xs flex-1 min-w-[160px]" placeholder="What it was for (optional)" value={note} onChange={e => setNote(e.target.value)} />
          <button onClick={() => void save()} className="btn btn-primary text-xs">Save</button>
          {l.ownerKind && <button onClick={() => void save(true)} className="text-gray-500 hover:text-white">Clear</button>}
          {err && <span className="text-red-400">{err}</span>}
        </div>
      )}
    </div>
  );
}
