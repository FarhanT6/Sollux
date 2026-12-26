import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  getBankTrail, labelBankLines, notThisRecord, setBankAccountLeftOut, syncPlaidBalances, type BankCategoryT, type BankTrailT, type BankTrailLine,
} from '../../api/client';
import { fmtMoney } from '../../lib/money';
import { fmtDate, todayISO } from '../../lib/date';
import { describeApiError } from '../../lib/apiError';
import { WALLET_PAGE } from '../../lib/moneyPicture';
import { useDataRefresh } from '../../lib/dataChanged';
import { categorize, nameOf, sumOf, type CategorySum, type PayeeSum, type SubSum } from '../../lib/bankCategories';

/**
 * The bank check (Where it went → Bank check): every line of the owner's connected checking and savings accounts over
 * the period, in one list of main categories — the property's costs first, everyday spending as Living costs — each
 * with its subcategories, a summary at every level and what of it Sollux has a record of. Each line without one asks
 * What was it?, one at a time or several ticked together; accounts can be left out (services/bankTrail.ts).
 */

const card = { background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' };
const rule = { borderTop: '1px solid rgba(255,255,255,0.05)' };
const signed = (n: number) => (n < 0 ? `−${fmtMoney(-n)}` : fmtMoney(n));
const pct = (n: number) => (n > 0 && n < 0.01 ? '<1%' : `${Math.round(n * 100)}%`);
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
type Show = 'all' | 'not' | 'in';

export default function BankCheck({ from, to }: { from: string; to: string }) {
  const [data, setData] = useState<BankTrailT | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [find, setFind] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const load = (refresh = false) => getBankTrail(from, to, refresh).then(d => { setData(d); setErr(''); }).catch(e => setErr(describeApiError(e, 'Could not read the bank lines.')));
  useEffect(() => { setData(null); setPicked(new Set()); void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [from, to]);
  useDataRefresh(() => load());

  async function refresh() {
    setBusy(true);
    try { await syncPlaidBalances().catch(() => null); await load(true); } finally { setBusy(false); }
  }

  const q = find.trim().toLowerCase();
  const lines = useMemo(() => (data?.lines ?? []).filter(l => !q || `${l.name} ${l.merchant ?? ''} ${l.payee} ${l.what} ${l.main} ${l.group} ${l.accountName} ${l.amount.toFixed(2)}`.toLowerCase().includes(q)), [data, q]);
  const spent = useMemo(() => lines.filter(l => l.out && l.kind !== 'move'), [lines]);
  const shown = useMemo(() => spent.filter(l => show === 'all' || (show === 'in') === !!l.recorded), [spent, show]);
  const cats = useMemo(() => categorize(shown, data?.categories.out ?? []), [shown, data]);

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
  const cameIn = lines.filter(l => !l.out && l.kind !== 'move');
  const moves = lines.filter(l => l.kind === 'move');
  const checks = data.lines.filter(l => l.out && /^Check [#(]/.test(l.payee));
  const wrong = data.lines.filter(l => l.wrong);
  const inCheck = data.accounts.filter(a => !a.leftOut);
  const moved = [
    s.toCash > 0 ? `${fmtMoney(s.toCash)} to your cash & apps` : null, s.toLeftOut > 0 ? `${fmtMoney(s.toLeftOut)} to accounts you left out` : null,
    s.between > 0 ? `${fmtMoney(s.between)} between these accounts (in neither figure)` : null,
  ].filter(Boolean);
  const endLabel = to >= todayISO() ? 'Now' : `On ${fmtDate(to, 'MMM d')}`;
  const toggle = (k: string, was: boolean) => setOpen(o => ({ ...o, [k]: !was }));
  const pick = (ids: string[], on: boolean) => setPicked(p => { const n = new Set(p); ids.forEach(i => (on ? n.add(i) : n.delete(i))); return n; });
  const picks = data.lines.filter(l => picked.has(l.id));
  const row = (l: BankTrailLine) => <LineRow key={l.id} l={l} data={data} picked={picked.has(l.id)} onPick={on => pick([l.id], on)} />;
  const list = (xs: CategorySum[], incoming = false) => xs.map(c => (
    <Category key={c.name} c={c} incoming={incoming} isOpen={open[`${incoming}:${c.name}`] ?? !!q} onToggle={was => toggle(`${incoming}:${c.name}`, was)}
      subOpen={(sub, only) => open[`${incoming}:${c.name}:${sub}`] ?? (!!q || only)} onSub={(sub, was) => toggle(`${incoming}:${c.name}:${sub}`, was)}
      picked={picked} onPick={pick} row={row} />
  ));

  return (
    <div className="space-y-4">
      <div className="rounded-xl p-4" style={card}>
        <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
          <div>
            <p className="text-sm font-semibold text-white">Your bank accounts</p>
            <p className="text-xs text-gray-500">
              {plural(inCheck.length, 'account')} read from the bank · money moved between them left out
              {inCheck.length < data.accounts.length && <> · {data.accounts.length - inCheck.length} left out</>}
            </p>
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
        {moved.length > 0 && <p className="text-xs text-gray-500 mt-1">Only moved, not spent: {moved.join(' · ')}.</p>}
      </div>

      {wrong.length > 0 && (
        <div className="rounded-xl p-4" style={{ ...card, border: '1px solid rgba(245,166,35,0.35)' }}>
          <p className="text-sm font-semibold text-white">{wrong.length === 1 ? 'A loan payment' : `${wrong.length} loan payments`} to check</p>
          <p className="text-xs text-gray-500 mb-1">Sollux logged {wrong.length === 1 ? 'it' : 'them'} because the amount matched the loan’s payment, but the bank’s words say {wrong.length === 1 ? 'it was' : 'they were'} something else. Taking one off makes that loan’s month owed again if nothing else paid it.</p>
          <div className="divide-y divide-white/5">{wrong.map(row)}</div>
        </div>
      )}

      <div className="rounded-xl p-4" style={card}>
        <div className="flex items-end justify-between gap-3 flex-wrap mb-3">
          <div>
            <p className="text-sm font-semibold text-white">What it was spent on</p>
            <p className="text-2xl font-semibold tabular-nums text-white">{fmtMoney(sumOf(shown))}</p>
          </div>
          <div className="flex rounded-lg overflow-hidden border border-white/10 text-xs">
            {([['all', 'All', s.spent], ['not', 'Not in Sollux', s.outUnrecorded], ['in', 'In Sollux', s.outRecorded]] as const).map(([v, label, n]) => (
              <button key={v} onClick={() => setShow(v)} className={`px-3 py-1.5 text-left ${show === v ? 'bg-amber-500/20 text-amber-300' : 'text-gray-400 hover:text-white'}`}>
                {label}<span className="block tabular-nums text-[11px] opacity-80">{fmtMoney(n)}</span>
              </button>
            ))}
          </div>
        </div>
        <input className="input-dark text-sm w-full max-w-sm mb-2" placeholder="Find a line — a name, a category or an amount" value={find} onChange={e => setFind(e.target.value)} />
        {q && <span className="text-xs text-gray-500 ml-2">{plural(lines.length, 'line')}</span>}
        {cats.length === 0 && <p className="text-xs text-gray-500 py-2">Nothing here in these dates.</p>}
        {list(cats)}
        <p className="text-xs text-gray-500 mt-3"><span className="text-amber-400">●</span> Not in Sollux: no bill, loan, card, tax or expense on record matches it. Say what a line was and it is counted as that — and, when you leave the box ticked, so is every other line from the same payee.</p>
      </div>

      {(checks.length > 0 || data.uncashed.length > 0) && <Checks checks={checks} uncashed={data.uncashed} />}

      <div className="rounded-xl p-4" style={card}>
        <p className="text-sm font-semibold text-white">Came in · <span className="text-emerald-400">{fmtMoney(sumOf(cameIn))}</span></p>
        {cameIn.length === 0 && <p className="text-xs text-gray-500 mt-2">Nothing here in these dates.</p>}
        {list(categorize(cameIn, data.categories.in), true)}
      </div>

      {moves.length > 0 && (
        <div className="rounded-xl p-4" style={card}>
          <button onClick={() => toggle('moves', !!open.moves)} className="w-full text-left">
            <p className="text-sm font-semibold text-white">{open.moves ? '▾' : '▸'} Only moved · {fmtMoney(sumOf(moves.filter(l => l.out)))}</p>
            <p className="text-xs text-gray-500">Between your accounts, and to or from cash, the apps and accounts you left out — not spending or income.</p>
          </button>
          {open.moves && <div className="divide-y divide-white/5 mt-1">{moves.map(row)}</div>}
        </div>
      )}

      <Accounts data={data} />

      <div className="text-xs text-gray-500 space-y-1 max-w-3xl">
        {data.feed.filter(f => !f.ok).map(f => <p key={f.bank} className="text-red-400">{f.bank}: {f.message}</p>)}
        {data.notes.map(n => <p key={n}>{n}</p>)}
        {data.pending > 0 && <p>{data.pending} line{data.pending === 1 ? ' is' : 's are'} still pending at the bank and left out until {data.pending === 1 ? 'it posts' : 'they post'}.</p>}
        {data.notConnected.length > 0 && <p>Not read from a bank (typed in by hand): {data.notConnected.join(', ')}. Cash and app balances are on <Link to={WALLET_PAGE} className="text-amber-400 hover:text-amber-300">Cash, checks &amp; apps</Link>.</p>}
        <p>Purchases on a credit card are not listed one by one: what you paid the card from the bank is, under Credit card payments. Debit card purchases are under what they were for. The bank usually keeps about 90 days of lines.</p>
      </div>

      {picks.length > 0 && (
        <div className="sticky bottom-3 z-20 rounded-xl p-3 shadow-lg" style={{ background: '#1e1e1e', border: '1px solid rgba(245,166,35,0.45)' }}>
          <LabelForm lines={picks} data={data} onDone={() => setPicked(new Set())} onCancel={() => setPicked(new Set())} />
        </div>
      )}
    </div>
  );
}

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

/** Who most of it went to: "City Water $320 · Gas Co $80 · 4 more". */
function Payees({ list, max = 3 }: { list: PayeeSum[]; max?: number }) {
  if (!list.length) return null;
  return <>{list.slice(0, max).map(p => `${p.name} ${fmtMoney(p.total)}${p.count > 1 ? ` (${p.count})` : ''}`).join(' · ')}{list.length > max ? ` · ${list.length - max} more` : ''}</>;
}

function Category({ c, incoming, isOpen, onToggle, subOpen, onSub, picked, onPick, row }: {
  c: CategorySum; incoming: boolean; isOpen: boolean; onToggle: (was: boolean) => void; subOpen: (sub: string, only: boolean) => boolean; onSub: (sub: string, was: boolean) => void;
  picked: Set<string>; onPick: (ids: string[], on: boolean) => void; row: (l: BankTrailLine) => ReactNode;
}) {
  return (
    <div className="py-2" style={rule}>
      <button onClick={() => onToggle(isOpen)} className="w-full text-left">
        <span className="flex justify-between gap-3 text-sm">
          <span className="text-white font-medium min-w-0">{isOpen ? '▾' : '▸'} {c.name} <span className="text-gray-500 text-xs font-normal">{plural(c.count, 'line')}{incoming ? '' : ` · ${pct(c.share)}`}</span></span>
          <span className={`tabular-nums shrink-0 ${incoming ? 'text-emerald-400' : 'text-white'}`}>{fmtMoney(c.total)}</span>
        </span>
        {!incoming && (
          <span className="block h-1.5 rounded-full bg-white/5 mt-1.5 overflow-hidden" aria-hidden>
            <span className="block h-full rounded-full bg-amber-500/70" style={{ width: `${Math.max(1, c.share * 100)}%` }} />
          </span>
        )}
        <span className="block text-xs text-gray-500 mt-1">
          {c.notIn > 0 && <span className="text-amber-400">● {c.notIn === c.total ? 'none of it' : `${fmtMoney(c.notIn)} of it`} {c.notIn === c.total ? 'in Sollux' : 'not in Sollux'}</span>}
          {c.notIn > 0 && ' · '}{isOpen ? c.subs.map(x => `${x.name} ${fmtMoney(x.total)}`).join(' · ') : <Payees list={c.payees} />}
        </span>
      </button>
      {isOpen && (
        <div className="mt-2 pl-3 sm:pl-5 space-y-1">
          {c.subs.map(x => <Sub key={x.name} x={x} incoming={incoming} isOpen={subOpen(x.name, c.subs.length === 1)} onToggle={was => onSub(x.name, was)} picked={picked} onPick={onPick} row={row} />)}
        </div>
      )}
    </div>
  );
}

function Sub({ x, incoming, isOpen, onToggle, picked, onPick, row }: {
  x: SubSum; incoming: boolean; isOpen: boolean; onToggle: (was: boolean) => void; picked: Set<string>; onPick: (ids: string[], on: boolean) => void; row: (l: BankTrailLine) => ReactNode;
}) {
  const open = x.lines.filter(l => !l.recorded).map(l => l.id);
  const all = open.length > 0 && open.every(id => picked.has(id));
  return (
    <div>
      <button onClick={() => onToggle(isOpen)} className="w-full text-left py-1">
        <span className="flex justify-between gap-3 text-sm">
          <span className="text-gray-200 min-w-0">{isOpen ? '▾' : '▸'} {x.name} <span className="text-gray-600 text-xs">{x.count}</span></span>
          <span className={`tabular-nums shrink-0 ${incoming ? 'text-emerald-400' : 'text-gray-100'}`}>{fmtMoney(x.total)}</span>
        </span>
        <span className="block text-xs text-gray-500 pl-4">{x.notIn > 0 && x.notIn !== x.total && <span className="text-amber-400">● {fmtMoney(x.notIn)} not in Sollux · </span>}<Payees list={x.payees} max={isOpen ? 6 : 3} /></span>
      </button>
      {isOpen && (
        <div className="pl-3 sm:pl-4 mb-2">
          {open.length > 1 && <button onClick={() => onPick(open, !all)} className="text-[11px] text-gray-500 hover:text-amber-300">{all ? 'Untick them all' : `Tick all ${open.length} not in Sollux`}</button>}
          <div className="divide-y divide-white/5">{x.lines.map(row)}</div>
        </div>
      )}
    </div>
  );
}

const HOW: Record<BankTrailLine['how'], string | null> = { record: 'in Sollux', linked: 'in Sollux', pair: null, you: 'you said', learned: 'as you said for this payee', words: null };

function LineRow({ l, data, picked, onPick }: { l: BankTrailLine; data: BankTrailT; picked: boolean; onPick: (on: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState('');
  const undoRecord = async (ref: string, how: { takeOff?: boolean; keep?: boolean } = {}) => {
    setErr('');
    try { await notThisRecord(l.id, ref, how); } catch (e) { setErr(describeApiError(e, 'Could not change it.')); }
  };
  const name = nameOf(l);
  const sub = [l.ownerNote && l.ownerNote !== name ? `“${l.ownerNote}”` : null, l.recorded && l.payee !== name ? l.payee : null, l.accountName, HOW[l.how]].filter(Boolean).join(' · ');
  return (
    <div className="py-1.5 text-xs">
      <div className="flex items-start gap-2">
        {!l.recorded && <input type="checkbox" className="mt-0.5 shrink-0" checked={picked} onChange={e => onPick(e.target.checked)} aria-label={`Tick ${name}`} />}
        <span className="text-gray-500 w-12 shrink-0">{fmtDate(l.date, 'MMM d')}</span>
        <span className="flex-1 min-w-0">
          <span className="text-gray-200 break-words">{!l.recorded && l.out && l.kind !== 'move' && <span className="text-amber-400" title="Not in Sollux">● </span>}{name}</span>
          <span className="block text-gray-500">{sub}</span>
          <span className="block text-gray-600 text-[11px] truncate" title={l.name}>{l.name}</span>
          {l.note && <span className="block text-gray-400">{l.note}{l.link && <> · <Link to={l.link} className="text-amber-400 hover:text-amber-300">Open</Link></>}</span>}
          {l.wrong && (
            <span className="block text-amber-300">Logged as a payment on {l.wrong.what}.{' '}
              <button onClick={() => void undoRecord(l.wrong!.ref, { takeOff: true })} className="underline hover:text-amber-200">Take that payment off</button>{' · '}
              <button onClick={() => void undoRecord(l.wrong!.ref, { keep: true })} className="underline hover:text-amber-200">Keep it, it’s right</button>
            </span>
          )}
          {err && <span className="block text-red-400">{err}</span>}
        </span>
        <span className="text-right shrink-0">
          <span className={`block tabular-nums ${l.out ? 'text-gray-200' : 'text-emerald-400'}`}>{l.out ? '' : '+'}{fmtMoney(l.amount)}</span>
          {!l.recorded
            ? <button onClick={() => setEditing(e => !e)} className="text-amber-400 hover:text-amber-300">{l.ownerKind ? 'Edit' : 'What was it?'}</button>
            : l.how === 'record' && l.recorded ? <button onClick={() => void undoRecord(l.recorded!)} className="text-gray-600 hover:text-gray-300" title={`It is not ${l.what}: list it on its own`}>Not this one</button>
            : l.how === 'you' ? <button onClick={() => setEditing(e => !e)} className="text-amber-400 hover:text-amber-300">Edit</button> : null}
        </span>
      </div>
      {editing && <div className="mt-1.5 sm:pl-14"><LabelForm lines={[l]} data={data} onDone={() => setEditing(false)} /></div>}
    </div>
  );
}

/** What was it? — for one line, or several ticked together. */
function LabelForm({ lines, data, onDone, onCancel }: { lines: BankTrailLine[]; data: BankTrailT; onDone: () => void; onCancel?: () => void }) {
  const one = lines.length === 1 ? lines[0] : null;
  const out = lines.every(l => l.out);
  const mixedWays = !out && lines.some(l => l.out);
  const choices: BankCategoryT[] = out ? data.choices.out : data.choices.in;
  const [kind, setKind] = useState(one?.ownerKind ?? '');
  const [note, setNote] = useState(one?.ownerNote ?? '');
  const [projectId, setProjectId] = useState('');
  // Ticked unless one of them is paid for different things (Amazon, a check) — until the owner says otherwise.
  const [allSaid, setAll] = useState<boolean | null>(null);
  const all = allSaid ?? !lines.some(l => l.mixed);
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  async function save(clear = false) {
    setErr(''); setSaving(true);
    try {
      await labelBankLines(lines.map(l => l.id), clear ? { kind: null, note: null, all: null }
        : { kind: kind || null, ...(one || note ? { note: note || null } : {}), all, ...(kind === 'Projects' && projectId ? { projectId } : {}) });
      onDone();
    } catch (e) { setErr(describeApiError(e, 'Could not save it.')); } finally { setSaving(false); }
  }
  if (mixedWays) return <p className="text-xs text-gray-400">Tick lines that went out or lines that came in, not both. {onCancel && <button onClick={onCancel} className="text-amber-400">Untick all</button>}</p>;
  const payees = [...new Set(lines.map(l => l.payee))];
  return (
    <div className="space-y-2 text-xs">
      {!one && <p className="text-gray-200">{lines.length} lines · {fmtMoney(sumOf(lines))} — what were they?</p>}
      <div className="flex flex-wrap items-center gap-2">
        <select className="input-dark text-xs max-w-full" value={kind} onChange={e => setKind(e.target.value)} aria-label="What it was">
          <option value="">{one ? 'Let Sollux say' : 'Pick what they were…'}</option>
          {choices.map(c => <optgroup key={c.name} label={c.name}>{c.subs.map(x => <option key={x} value={x}>{x}</option>)}</optgroup>)}
        </select>
        <input className="input-dark text-xs flex-1 min-w-[150px]" placeholder="What it was for (optional)" value={note} onChange={e => setNote(e.target.value)} />
        <button onClick={() => void save()} disabled={saving || (!one && !kind)} className="btn btn-primary text-xs">{saving ? 'Saving…' : 'Save'}</button>
        {one?.ownerKind && <button onClick={() => void save(true)} className="text-gray-500 hover:text-white">Clear</button>}
        {onCancel && <button onClick={onCancel} className="text-gray-500 hover:text-white">Cancel</button>}
      </div>
      {kind === 'Projects' && data.projects.length > 0 && (
        <label className="flex flex-wrap items-center gap-2 text-gray-400">Log it as money sent to
          <select className="input-dark text-xs" value={projectId} onChange={e => setProjectId(e.target.value)}>
            <option value="">no project’s record — only count it here</option>
            {data.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
      )}
      <label className="flex items-start gap-2 text-gray-400 cursor-pointer">
        <input type="checkbox" className="mt-0.5" checked={all} onChange={e => setAll(e.target.checked)} />
        <span>Every line from {payees.length > 2 ? `these ${payees.length} payees` : payees.join(' and ')}, and the next ones{!all && lines.some(l => l.mixed) ? ' (off: they are paid for different things)' : ''}</span>
      </label>
      {err && <p className="text-red-400">{err}</p>}
    </div>
  );
}

/** Every check the bank cashed and what it paid, and the ones written it has not shown yet. */
function Checks({ checks, uncashed }: { checks: BankTrailLine[]; uncashed: BankTrailT['uncashed'] }) {
  const [open, setOpen] = useState(false);
  const onRecord = checks.filter(l => l.recorded);
  return (
    <div className="rounded-xl p-4" style={card}>
      <button onClick={() => setOpen(o => !o)} className="w-full text-left">
        <span className="flex justify-between gap-3 text-sm"><span className="font-semibold text-white">{open ? '▾' : '▸'} Checks you wrote</span><span className="tabular-nums text-white">{fmtMoney(sumOf(checks))}</span></span>
        <span className="block text-xs text-gray-500">{plural(checks.length, 'check')} cashed · {onRecord.length} matched to what {onRecord.length === 1 ? 'it' : 'they'} paid{uncashed.length > 0 ? ` · ${uncashed.length} not cashed yet (${fmtMoney(sumOf(uncashed))})` : ''} — each is also in its category above</span>
      </button>
      {open && (
        <div className="divide-y divide-white/5 mt-1 text-xs">
          {uncashed.map(c => (
            <div key={c.id} className="flex items-start gap-2 py-1.5">
              <span className="text-gray-500 w-12 shrink-0">{fmtDate(c.date, 'MMM d')}</span>
              <span className="flex-1 min-w-0"><span className="text-gray-200">{c.what}</span><span className="block text-gray-500">{c.account} · written, not cashed yet</span></span>
              <span className="tabular-nums text-gray-400">{fmtMoney(c.amount)}</span>
            </div>
          ))}
          {checks.map(l => (
            <div key={l.id} className="flex items-start gap-2 py-1.5">
              <span className="text-gray-500 w-12 shrink-0">{fmtDate(l.date, 'MMM d')}</span>
              <span className="flex-1 min-w-0">
                <span className="text-gray-200">{l.payee}{l.recorded || l.ownerKind ? ` — ${l.what}` : ''}</span>
                <span className="block text-gray-500">{l.main === l.group ? l.main : `${l.main} · ${l.group}`} · {l.accountName}{!l.recorded && <span className="text-amber-400"> · not in Sollux</span>}</span>
                {l.note && <span className="block text-gray-400">{l.note}</span>}
              </span>
              <span className="tabular-nums text-gray-200">{fmtMoney(l.amount)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Each account's balances, and whether it is in the check. */
function Accounts({ data }: { data: BankTrailT }) {
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  async function set(id: string, leftOut: boolean) {
    setBusy(id); setErr('');
    try { await setBankAccountLeftOut(id, leftOut); } catch (e) { setErr(describeApiError(e, 'Could not change it.')); } finally { setBusy(''); }
  }
  return (
    <div className="rounded-xl p-4" style={card}>
      <p className="text-sm font-semibold text-white">By account</p>
      <p className="text-xs text-gray-500 mb-2">Untick an account to leave it out of the check and the months: its lines are not listed, and money to and from it only moved.</p>
      {err && <p className="text-xs text-red-400">{err}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm min-w-[540px]">
          <thead><tr className="text-xs text-gray-500 text-left"><th className="py-1 font-normal">Account</th><th className="py-1 font-normal text-right">Start</th><th className="py-1 font-normal text-right">In</th><th className="py-1 font-normal text-right">Out</th><th className="py-1 font-normal text-right">End</th></tr></thead>
          <tbody>
            {data.accounts.map(a => (
              <tr key={a.id} style={rule} className={a.leftOut ? 'opacity-50' : ''}>
                <td className="py-1.5 text-gray-300">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" className="mt-1" checked={!a.leftOut} disabled={busy === a.id} onChange={e => void set(a.id, !e.target.checked)} />
                    <span>{a.name}{a.leftOut ? <span className="block text-[11px] text-gray-500">left out</span> : a.balanceOn && <span className="block text-[11px] text-gray-600">bank balance {fmtMoney(a.balance ?? 0)} on {fmtDate(a.balanceOn, 'MMM d')}</span>}</span>
                  </label>
                </td>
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
  );
}
