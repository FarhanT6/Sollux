import MonthlyPayments from '../components/cards/MonthlyPayments';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { getCreditCards, getCreditHealth, type CreditHealthT, createCardFromBankAccount, getLoans, getExpenses, getHousehold, assignToMember, type CreditCardT, type CardsSummary, type HouseholdT } from '../api/client';
import PeopleDialog from '../components/household/PeopleDialog';
import { forgetHousehold, whoLabel } from '../components/household/BelongsTo';
import type { Loan } from '../types';
import { PageHeader, EmptyState } from '../components/ui';
import PersonalExpensesPage from './PersonalExpensesPage';
import CardEditor from '../components/cards/CardEditor';
import StatementImport from '../components/cards/StatementImport';
import { CreditSnapshot, CardInsightList } from '../components/cards/CreditHealth';
import DuplicateCards from '../components/cards/DuplicateCards';
import { fmtMoney } from '../lib/money';
import { fmtDate } from '../lib/date';
import { simulatePayoff, type Strategy } from '../lib/payoff';
import { usePhone, Screen, Section, Row, Segmented } from '../ios';
import { useDataRefresh } from '../lib/dataChanged';

/**
 * Personal finance, apart from the rental portfolio: credit cards, personal
 * expenses and personal loans, and an overview across them.
 */

const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'cards', label: 'Credit cards' },
  { key: 'payments', label: 'Payments' },
  { key: 'expenses', label: 'Expenses' },
  { key: 'loans', label: 'Loans' },
] as const;
type TabKey = typeof TABS[number]['key'];

export const STATUS_PILL: Record<string, { label: string; pill: string }> = {
  PAID_IN_FULL: { label: 'Paid in full', pill: 'pill-green' }, NO_BALANCE: { label: 'No balance', pill: 'pill-green' },
  MINIMUM_MET: { label: 'Minimum paid', pill: 'pill-amber' }, DUE: { label: 'Due', pill: 'pill-gray' }, PAST_DUE: { label: 'Past due', pill: 'pill-red' },
};
export const utilTone = (u: number | null) => (u == null ? 'text-gray-400' : u >= 50 ? 'text-red-400' : u >= 30 ? 'text-amber-400' : 'text-emerald-400');
/** A card just added while one person is shown is theirs. */
const assignCard = (id: string, memberId: string | null) => assignToMember('card', id, memberId).catch(() => {});
const monthsUntil = (iso?: string | null) => (iso ? Math.max(0, Math.round((+new Date(iso) - Date.now()) / (30.44 * 86400000))) : null);

function UtilBar({ pct }: { pct: number | null }) {
  if (pct == null) return null;
  const color = pct >= 50 ? '#ef4444' : pct >= 30 ? '#f59e0b' : '#10b981';
  return (
    <div className="h-1.5 rounded-full overflow-hidden" style={{ background: 'rgba(255,255,255,0.06)' }}>
      <div className="h-full" style={{ width: `${Math.min(100, pct)}%`, background: color }} />
    </div>
  );
}

function CardsTab({ cards, summary, sources, reload, whose, newFor, member }: { cards: CreditCardT[]; summary: CardsSummary; sources: { id: string; name: string; last4?: string | null }[]; reload: () => Promise<void>; whose?: (memberId?: string | null) => string | null; newFor?: string | null; member?: string }) {
  const [health, setHealth] = useState<CreditHealthT | null>(null);
  useEffect(() => { void getCreditHealth(member).then(setHealth).catch(() => {}); }, [member, cards]);
  useDataRefresh(() => { void getCreditHealth(member).then(setHealth).catch(() => {}); });
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [budget, setBudget] = useState('');
  const [showClosed, setShowClosed] = useState(false);
  const nav = useNavigate();
  const phone = usePhone();
  const open = cards.filter(c => c.status !== 'CLOSED');

  const payoff = useMemo(() => {
    const debtCards = open.filter(c => c.position.balance > 0).map(c => ({
      id: c.id, name: c.name, balance: c.position.balance, apr: Number(c.purchaseApr ?? c.position.apr ?? 0),
      promoApr: c.position.introActive ? Number(c.introApr ?? 0) : null, promoEndsInMonths: c.position.introActive ? monthsUntil(c.introAprEndDate) : null,
      minimum: c.position.minimumPayment,
    }));
    const minTotal = debtCards.reduce((t, c) => t + c.minimum, 0);
    const b = Number(budget) || Math.ceil(minTotal * 1.5);
    if (!debtCards.length) return null;
    return { b, minTotal, avalanche: simulatePayoff(debtCards, b, 'avalanche'), snowball: simulatePayoff(debtCards, b, 'snowball'), minimumsOnly: simulatePayoff(debtCards, minTotal, 'avalanche') };
  }, [open, budget]);

  return (
    <div>
      <div className="flex gap-2 mb-4 flex-wrap">
        <button onClick={() => { setImporting(true); setAdding(false); }} className="btn btn-primary text-xs">Upload a statement</button>
        <button onClick={() => { setAdding(true); setImporting(false); }} className="btn text-xs">+ Add card by hand</button>
      </div>
      {importing && <StatementImport cards={cards} onDone={async id => { setImporting(false); if (id && newFor !== undefined) await assignCard(id, newFor); await reload(); if (id) nav(`/personal/cards/${id}`); }} />}
      {adding && <CardEditor onDone={async c => { setAdding(false); if (c && newFor !== undefined) await assignCard(c.id, newFor); await reload(); if (c) nav(`/personal/cards/${c.id}`); }} />}

      {sources.length > 0 && (
        <div className="card p-3 mb-4 text-xs text-gray-400 flex items-center gap-2 flex-wrap">
          <span>Cards already saved as payment sources:</span>
          {sources.map(s => <button key={s.id} onClick={async () => { await createCardFromBankAccount(s.id); await reload(); }} className="btn text-xs">+ {s.name}{s.last4 ? ` ••${s.last4}` : ''}</button>)}
        </div>
      )}

      <DuplicateCards cardIds={cards.map(c => c.id)} onMerged={() => void reload()} />
      {phone && (
        <div className="ios-chips" style={{ marginBottom: 20 }}>
          <div className="ios-chip"><div className="k">Card debt</div><div className="v">{fmtMoney(summary.debt)}</div><div className="k">{summary.cards} open</div></div>
          <div className="ios-chip"><div className="k">Utilization</div><div className={`v ${utilTone(summary.utilization)}`}>{summary.utilization != null ? `${summary.utilization}%` : '—'}</div></div>
          <div className="ios-chip"><div className="k">Interest / mo</div><div className={`v ${summary.monthlyInterest > 0 ? 'ios-red' : ''}`}>{fmtMoney(summary.monthlyInterest)}</div></div>
          <div className="ios-chip"><div className="k">Due in 30 days</div><div className="v">{fmtMoney(summary.minimumsDue30d)}</div></div>
          <div className="ios-chip"><div className="k">Rewards</div><div className="v ios-green">{fmtMoney(summary.rewardsValue)}</div></div>
        </div>
      )}
      <div className="hidden md:grid grid-cols-2 lg:grid-cols-6 gap-3 mb-5">
        <div className="stat-card"><p className="text-xs text-gray-500">Card debt</p><p className="text-lg font-semibold text-white">{fmtMoney(summary.debt)}</p><p className="text-xs text-gray-500">{summary.cards} open cards</p></div>
        <div className="stat-card"><p className="text-xs text-gray-500">Utilization</p><p className={`text-lg font-semibold ${utilTone(summary.utilization)}`}>{summary.utilization != null ? `${summary.utilization}%` : '—'}</p><p className="text-xs text-gray-500">of {fmtMoney(summary.limits)}</p></div>
        <div className="stat-card"><p className="text-xs text-gray-500">Interest / month</p><p className={`text-lg font-semibold ${summary.monthlyInterest > 0 ? 'text-red-400' : 'text-white'}`}>{fmtMoney(summary.monthlyInterest)}</p><p className="text-xs text-gray-500">{fmtMoney(summary.interestYtd)} this year</p></div>
        <div className="stat-card"><p className="text-xs text-gray-500">Minimums due in 30 days</p><p className="text-lg font-semibold text-white">{fmtMoney(summary.minimumsDue30d)}</p>{summary.pastDue > 0 && <p className="text-xs text-red-400">{summary.pastDue} past due</p>}</div>
        <div className="stat-card"><p className="text-xs text-gray-500">Rewards value</p><p className="text-lg font-semibold text-emerald-400">{fmtMoney(summary.rewardsValue)}</p></div>
        <div className="stat-card"><p className="text-xs text-gray-500">Annual fees</p><p className="text-lg font-semibold text-white">{fmtMoney(summary.annualFees)}</p>{summary.promosEnding60d > 0 && <p className="text-xs text-amber-400">{summary.promosEnding60d} promo rate ending soon</p>}</div>
      </div>
      {health && (health.insights.length > 0 || health.snapshot.onTime12 + health.snapshot.late12 > 0) && (
        <div className="space-y-4 mb-5">
          <CreditSnapshot s={health.snapshot} />
          <CardInsightList items={health.insights} title="Save money and protect your credit" />
        </div>
      )}

      {phone && cards.length > 0 ? (
        <Section action={cards.some(c => c.status === 'CLOSED') ? { label: showClosed ? 'Hide closed' : 'Show closed', onClick: () => setShowClosed(v => !v) } : undefined}>
          {cards.filter(c => showClosed || c.status !== 'CLOSED').map(c => {
            const p = c.position;
            const st = p.statementStatus ? STATUS_PILL[p.statementStatus] : null;
            return (
              <Row key={c.id} to={`/personal/cards/${c.id}`} title={`${c.name}${c.last4 ? ` ••${c.last4}` : ''}`}
                subtitle={<>{p.nextDueDate ? <span className={p.statementStatus === 'PAST_DUE' ? 'ios-red' : ''}>Due {fmtDate(p.nextDueDate, 'MMM d')}{p.minimumRemaining > 0 ? ` · min ${fmtMoney(p.minimumRemaining)}` : ''}</span> : (st?.label ?? (c.status !== 'ACTIVE' ? c.status.toLowerCase() : ''))}</>}
                value={<><span className="strong">{fmtMoney(p.balance)}</span>{p.utilization != null && <span className={`small ${utilTone(p.utilization)}`}>{p.utilization}% used</span>}</>} />
            );
          })}
        </Section>
      ) : cards.length === 0 ? <EmptyState title="No cards yet" body="Upload a statement and the card sets itself up, with its limit, rates, cycle, rewards and every transaction." />
        : (
          <div className="space-y-2 mb-6">
            {cards.filter(c => showClosed || c.status !== 'CLOSED').map(c => {
              const p = c.position;
              const st = p.statementStatus ? STATUS_PILL[p.statementStatus] : null;
              return (
                <Link key={c.id} to={`/personal/cards/${c.id}`} className="rounded-xl px-5 py-4 flex items-center gap-4 flex-wrap hover:opacity-90" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.06)' }}>
                  <div className="w-56">
                    <p className="text-sm font-semibold text-white">{c.name}{whose?.(c.memberId) && <span className="ml-2 text-xs font-normal px-1.5 py-0.5 rounded bg-white/5 text-gray-400">{whose(c.memberId)}</span>}</p>
                    <p className="text-xs text-gray-500">{[c.network, c.last4 ? `••${c.last4}` : null].filter(Boolean).join(' ')}{c.isBusiness ? ' · business' : ''}{c.status !== 'ACTIVE' ? ` · ${c.status.toLowerCase()}` : ''}</p>
                  </div>
                  <div className="w-44">
                    <p className="text-base font-semibold text-white">{fmtMoney(p.balance)}</p>
                    <p className={`text-xs ${utilTone(p.utilization)}`}>{p.utilization != null ? `${p.utilization}% of ${fmtMoney(p.limit)}` : 'No limit on file'}</p>
                    <UtilBar pct={p.utilization} />
                  </div>
                  <div className="w-40 text-xs">
                    <p className="text-gray-400">{p.apr != null ? `${p.apr}% APR` : 'APR —'}{p.introActive ? <span className="text-emerald-400"> promo</span> : null}</p>
                    {p.promoEndsInDays != null && <p className={p.promoEndsInDays <= 60 ? 'text-amber-400' : 'text-gray-500'}>promo ends in {p.promoEndsInDays}d</p>}
                    {p.monthlyInterest > 0 && <p className="text-red-400">~{fmtMoney(p.monthlyInterest)}/mo interest</p>}
                  </div>
                  <div className="flex-1 text-xs">
                    {p.nextDueDate && <p className="text-gray-300">Due {fmtDate(p.nextDueDate, 'MMM d')}{p.minimumRemaining > 0 ? ` · min ${fmtMoney(p.minimumRemaining)}` : ''}{p.statementRemaining > 0 ? ` · statement ${fmtMoney(p.statementRemaining)}` : ''}</p>}
                    <p className="text-gray-500">{c.autopay !== 'NONE' ? `Autopay: ${c.autopay.replace('_', ' ').toLowerCase()}` : 'No autopay'}</p>
                  </div>
                  <div className="text-right">
                    {st && <span className={`pill ${st.pill}`}>{st.label}</span>}
                    {p.rewardsValue != null && <p className="text-xs text-emerald-500 mt-1">{fmtMoney(p.rewardsValue)} rewards</p>}
                  </div>
                </Link>
              );
            })}
            {cards.some(c => c.status === 'CLOSED') && <button onClick={() => setShowClosed(s => !s)} className="text-xs text-gray-500 hover:text-gray-300">{showClosed ? 'Hide' : 'Show'} closed cards</button>}
          </div>
        )}

      {payoff && (
        <div className="card p-4">
          <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
            <p className="section-label mb-0">Payoff planner</p>
            <label className="text-xs text-gray-400 flex items-center gap-2">Pay toward cards each month
              <input type="number" step="10" className="input-dark text-sm w-32" value={budget} placeholder={String(payoff.b)} onChange={e => setBudget(e.target.value)} />
            </label>
          </div>
          {payoff.avalanche.shortfall > 0 ? (
            <p className="text-xs text-red-400">That is {fmtMoney(payoff.avalanche.shortfall)} less than the minimums ({fmtMoney(payoff.minTotal)}).</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {([['avalanche', 'Highest rate first', payoff.avalanche], ['snowball', 'Smallest balance first', payoff.snowball], ['min', 'Minimums only', payoff.minimumsOnly]] as [Strategy | 'min', string, ReturnType<typeof simulatePayoff>][]).map(([k, title, r]) => (
                <div key={k} className="rounded-lg p-3" style={{ background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
                  <p className="text-xs text-gray-400">{title}{k === 'avalanche' ? ' (least interest)' : ''}</p>
                  <p className="text-base font-semibold text-white mt-1">{r.months == null ? 'Never paid off' : `${Math.floor(r.months / 12) ? `${Math.floor(r.months / 12)}y ` : ''}${r.months % 12}m`}</p>
                  <p className="text-xs text-red-400">{fmtMoney(r.totalInterest)} interest</p>
                  {k !== 'min' && r.months != null && (
                    <ul className="mt-2 space-y-0.5">{[...r.perCard].sort((a, b) => (a.paidOffMonth ?? 999) - (b.paidOffMonth ?? 999)).map(pc => <li key={pc.id} className="text-xs text-gray-500 flex justify-between"><span className="truncate">{pc.name}</span><span>month {pc.paidOffMonth}</span></li>)}</ul>
                  )}
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-gray-600 mt-2">Assumes no new charges, each card's minimum from its latest statement, and a promotional rate until it ends.</p>
        </div>
      )}
    </div>
  );
}

function LoansTab({ member, whose }: { member?: string; whose?: (memberId?: string | null) => string | null }) {
  const phone = usePhone();
  const [loans, setLoans] = useState<Loan[] | null>(null);
  useEffect(() => { void getLoans({ isPersonal: true, member }).then(l => setLoans(l as any)); }, [member]);
  useDataRefresh(() => { void getLoans({ isPersonal: true, member }).then(l => setLoans(l as any)).catch(() => {}); });
  if (loans == null) return <p className="text-sm text-gray-500">Loading…</p>;
  if (!loans.length) return <EmptyState title="No personal loans" body="Auto loans, student loans and personal loans marked Personal on the Loans tab appear here." />;
  const total = loans.filter(l=>l.isActive).reduce((t, l: any) => t + Number(l.currentBalance ?? 0), 0);
  const monthly = loans.filter(l=>l.isActive).reduce((t, l: any) => t + Number(l.monthlyPayment ?? 0), 0);
  if (phone) return (
    <Section header={`${fmtMoney(total)} owed · ${fmtMoney(monthly)} a month`}>
      {loans.map((l: any) => (
        <Row key={l.id} to={`/loans/${l.id}`} title={l.lender+(l.isActive?'':' · Closed')}
          subtitle={[String(l.loanType).replace('_', ' ').toLowerCase(), l.interestRate != null ? `${Number(l.interestRate)}%` : null, l.monthlyPayment != null ? `${fmtMoney(l.monthlyPayment)}/mo` : null].filter(Boolean).join(' · ')}
          value={<span className="strong">{l.currentBalance != null ? fmtMoney(l.currentBalance) : '—'}</span>} />
      ))}
    </Section>
  );
  return (
    <div>
      <div className="grid grid-cols-2 gap-3 mb-4 max-w-md">
        <div className="stat-card"><p className="text-xs text-gray-500">Owed on active loans</p><p className="text-lg font-semibold text-white">{fmtMoney(total)}</p></div>
        <div className="stat-card"><p className="text-xs text-gray-500">Active monthly payments</p><p className="text-lg font-semibold text-white">{fmtMoney(monthly)}</p></div>
      </div>
      <div className="card overflow-x-auto">
        <table className="table-base">
          <thead><tr><th className="pl-4">Lender</th><th>Type</th><th className="text-right">Balance</th><th className="text-right">Rate</th><th className="text-right">Monthly</th><th className="pr-4"></th></tr></thead>
          <tbody>{loans.map((l: any) => (
            <tr key={l.id}><td className="pl-4 text-white">{l.lender}{!l.isActive && " · Closed"}{whose?.(l.memberId) && <span className="ml-2 text-xs px-1.5 py-0.5 rounded bg-white/5 text-gray-400">{whose(l.memberId)}</span>}</td><td className="text-gray-400">{String(l.loanType).replace('_', ' ').toLowerCase()}</td>
              <td className="text-right">{l.currentBalance != null ? fmtMoney(l.currentBalance) : '—'}</td><td className="text-right text-gray-400">{l.interestRate != null ? `${Number(l.interestRate)}%` : '—'}</td>
              <td className="text-right">{l.monthlyPayment != null ? fmtMoney(l.monthlyPayment) : '—'}</td><td className="pr-4 text-right"><Link to={`/loans/${l.id}`} className="text-xs text-gray-500 hover:text-gray-300">Open</Link></td></tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
}

function OverviewTab({ cards, summary, go, member, people, ownerLabel, pick, reload }: {
  cards: CreditCardT[]; summary: CardsSummary; go: (t: TabKey) => void;
  /** After cards are merged. */
  reload?: () => void;
  /** One person's ('me' or a member id), or undefined for everyone. */
  member?: string;
  /** The household, when there is one: Everyone shows a row per person. */
  people?: { id: string; name: string }[];
  /** What the owner's own things are called: Me, or the owner's name to someone else signed in. */
  ownerLabel?: string;
  pick?: (person: string) => void;
}) {
  const phone = usePhone();
  const [loans, setLoans] = useState<any[]>([]);
  const [spent, setSpent] = useState<{ month: number; last: number } | null>(null);
  useEffect(() => {
    void getLoans({ isPersonal: true, member }).then(l => setLoans(l.filter(x=>x.isActive)));
    void getExpenses({ isPersonal: true, member } as any).then((ex: any[]) => {
      const now = new Date(); const ym = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;
      const last = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const sum = (k: string) => ex.filter(e => ym(new Date(e.date)) === k).reduce((t, e) => t + Number(e.amount), 0);
      setSpent({ month: sum(ym(now)), last: sum(ym(last)) });
    }).catch(() => {});
  }, [member]);
  // Everyone, with a household: each person's own totals, side by side.
  const byPerson = !member && people?.length ? [{ id: 'me', name: ownerLabel ?? 'Me' }, ...people].map(p => {
    const mine = (x: { memberId?: string | null }) => (p.id === 'me' ? !x.memberId : x.memberId === p.id);
    const pc = cards.filter(c => c.status !== 'CLOSED' && mine(c));
    const debt = pc.reduce((t, c) => t + c.position.balance, 0);
    const limit = pc.reduce((t, c) => t + Number(c.position.limit ?? 0), 0);
    const pl = loans.filter(mine);
    const loanDebt = pl.reduce((t, l) => t + Number(l.currentBalance ?? 0), 0);
    return {
      ...p, cards: pc.length, debt, util: limit > 0 ? Math.round((debt / limit) * 10000) / 100 : null, loans: pl.length, loanDebt,
      due: pc.reduce((t, c) => t + (c.position.minimumRemaining ?? 0), 0), pastDue: pc.filter(c => c.position.statementStatus === 'PAST_DUE').length,
    };
  }) : null;
  const loanDebt = loans.reduce((t, l) => t + Number(l.currentBalance ?? 0), 0);
  const upcoming = cards.filter(c => c.status !== 'CLOSED' && c.position.nextDueDate && (c.position.minimumRemaining > 0 || c.position.statementRemaining > 0))
    .sort((a, b) => +new Date(a.position.nextDueDate!) - +new Date(b.position.nextDueDate!));
  // Every other open card, so none goes missing from the overview: paid, nothing due, or no statement yet.
  const others = cards.filter(c => c.status !== 'CLOSED' && !upcoming.includes(c));
  const otherNote = (c: CreditCardT) => !c.position.latestClosingDate
    ? 'No statement yet — upload one to see what is due'
    : c.position.statementStatus === 'PAID_IN_FULL' ? 'Statement paid' : c.position.statementStatus === 'MINIMUM_MET' ? 'Minimum paid' : c.position.statementStatus === 'NO_BALANCE' ? 'No balance' : 'Nothing due';
  // Everyone, with a household: each card named with whose it is.
  const tag = (c: { memberId?: string | null }) => (!member && people?.length ? ` (${c.memberId ? people.find(p => p.id === c.memberId)?.name ?? '?' : ownerLabel ?? 'Me'})` : '');
  const alerts = [
    ...cards.filter(c => c.position.statementStatus === 'PAST_DUE').map(c => ({ tone: 'text-red-400', text: `${c.name}${tag(c)} is past due — ${fmtMoney(c.position.minimumRemaining)} minimum`, id: c.id })),
    ...cards.filter(c => c.position.promoEndsInDays != null && c.position.promoEndsInDays <= 60).map(c => ({ tone: 'text-amber-400', text: `${c.name}${tag(c)}: promotional rate ends in ${c.position.promoEndsInDays} days; ${fmtMoney(c.position.balance)} will start accruing at ${c.purchaseApr ?? '?'}%`, id: c.id })),
    ...cards.filter(c => (c.position.utilization ?? 0) >= 30).map(c => ({ tone: 'text-amber-400', text: `${c.name}${tag(c)} is at ${c.position.utilization}% utilization. Below 30% is better for your credit score`, id: c.id })),
    ...cards.filter(c => c.position.nextAnnualFee && (+new Date(c.position.nextAnnualFee) - Date.now()) < 45 * 86400000).map(c => ({ tone: 'text-gray-300', text: `${c.name}${tag(c)}: ${fmtMoney(c.annualFee)} annual fee posts ${fmtDate(c.position.nextAnnualFee!, 'MMMM yyyy')}`, id: c.id })),
  ];
  if (phone) return (
    <>
      <div className="ios-card" style={{ marginBottom: 12 }}>
        <div className="ios-hero-label">Personal debt</div>
        <div className="ios-hero-value">{fmtMoney(summary.debt + loanDebt)}</div>
        <div className="ios-hero-sub">{fmtMoney(summary.debt)} on cards · {fmtMoney(loanDebt)} in {loans.length} loan{loans.length === 1 ? '' : 's'}</div>
      </div>
      <div className="ios-chips" style={{ marginBottom: 20 }}>
        <button className="ios-chip" style={{ textAlign: 'left', border: 0 }} onClick={() => go('cards')}><div className="k">Utilization</div><div className={`v ${utilTone(summary.utilization)}`}>{summary.utilization != null ? `${summary.utilization}%` : '—'}</div></button>
        <button className="ios-chip" style={{ textAlign: 'left', border: 0 }} onClick={() => go('expenses')}><div className="k">Spent this month</div><div className="v">{spent ? fmtMoney(spent.month) : '—'}</div>{spent && <div className="k">{fmtMoney(spent.last)} last month</div>}</button>
      </div>
      <DuplicateCards cardIds={cards.map(c => c.id)} onMerged={() => reload?.()} />
      {alerts.length > 0 && (
        <Section header="Needs attention">
          {alerts.map((a, i) => <Row key={i} to={`/personal/cards/${a.id}`} wrap title={<span className={a.tone}>{a.text}</span>} />)}
        </Section>
      )}
      <Section header="Card payments coming up">
        {upcoming.length === 0 && <Row title="Nothing due" chevron={false} />}
        {upcoming.map(c => (
          <Row key={c.id} to={`/personal/cards/${c.id}`} title={`${c.name}${tag(c)}`}
            subtitle={<><span className={c.position.statementStatus === 'PAST_DUE' ? 'ios-red' : ''}>{fmtDate(c.position.nextDueDate!, 'MMM d')}</span> · {c.autopay !== 'NONE' ? 'autopay' : 'pay manually'}</>}
            value={<><span className="strong">{fmtMoney(c.position.minimumRemaining)}</span><span className="small">{fmtMoney(c.position.statementRemaining)} statement</span></>} />
        ))}
      </Section>
      {others.length > 0 && (
        <Section header="Other cards">
          {others.map(c => <Row key={c.id} to={`/personal/cards/${c.id}`} title={`${c.name}${tag(c)}`} subtitle={otherNote(c)} value={<span className="strong">{fmtMoney(c.position.balance)}</span>} />)}
        </Section>
      )}
    </>
  );
  return (
    <div>
      <DuplicateCards cardIds={cards.map(c => c.id)} onMerged={() => reload?.()} />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <button onClick={() => go('cards')} className="stat-card text-left"><p className="text-xs text-gray-500">Credit card debt</p><p className="text-lg font-semibold text-white">{fmtMoney(summary.debt)}</p><p className={`text-xs ${utilTone(summary.utilization)}`}>{summary.utilization != null ? `${summary.utilization}% utilization` : ''}</p></button>
        <button onClick={() => go('loans')} className="stat-card text-left"><p className="text-xs text-gray-500">Personal loans</p><p className="text-lg font-semibold text-white">{fmtMoney(loanDebt)}</p><p className="text-xs text-gray-500">{loans.length} loans</p></button>
        <div className="stat-card"><p className="text-xs text-gray-500">Total personal debt</p><p className="text-lg font-semibold text-white">{fmtMoney(summary.debt + loanDebt)}</p></div>
        <button onClick={() => go('expenses')} className="stat-card text-left"><p className="text-xs text-gray-500">Personal expenses this month</p><p className="text-lg font-semibold text-white">{spent ? fmtMoney(spent.month) : '—'}</p><p className="text-xs text-gray-500">{spent ? `${fmtMoney(spent.last)} last month` : ''}</p></button>
      </div>
      {byPerson && (
        <div className="card p-4 mb-5 overflow-x-auto">
          <p className="section-label">By person</p>
          <table className="w-full text-sm">
            <thead><tr className="text-xs text-gray-500"><th className="text-left font-normal pb-1">Person</th><th className="text-right font-normal">Card debt</th><th className="text-right font-normal">Utilization</th><th className="text-right font-normal">Loans</th><th className="text-right font-normal">Total debt</th><th className="text-right font-normal">Minimums due</th><th /></tr></thead>
            <tbody>{byPerson.map(p => (
              <tr key={p.id} className="border-t border-white/5">
                <td className="py-1.5"><button onClick={() => pick?.(p.id)} className="text-white hover:text-amber-400">{p.name}</button> <span className="text-xs text-gray-600">{p.cards} card{p.cards === 1 ? '' : 's'}{p.loans ? ` · ${p.loans} loan${p.loans === 1 ? '' : 's'}` : ''}</span></td>
                <td className="text-right text-gray-200">{fmtMoney(p.debt)}</td>
                <td className={`text-right ${utilTone(p.util)}`}>{p.util != null ? `${p.util}%` : '—'}</td>
                <td className="text-right text-gray-300">{fmtMoney(p.loanDebt)}</td>
                <td className="text-right text-white font-medium">{fmtMoney(p.debt + p.loanDebt)}</td>
                <td className="text-right text-gray-300">{fmtMoney(p.due)}</td>
                <td className="text-right text-xs">{p.pastDue > 0 && <span className="text-red-400">{p.pastDue} past due</span>}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {alerts.length > 0 && (
        <div className="card p-4 mb-5 space-y-1.5">
          <p className="section-label">Needs attention</p>
          {alerts.map((a, i) => <Link key={i} to={`/personal/cards/${a.id}`} className={`block text-sm ${a.tone} hover:underline`}>{a.text}</Link>)}
        </div>
      )}
      <div className="card p-4">
        <p className="section-label">Card payments coming up</p>
        {upcoming.length === 0 ? <p className="text-sm text-gray-500">Nothing due.</p> : upcoming.map(c => (
          <Link key={c.id} to={`/personal/cards/${c.id}`} className="flex items-center gap-3 text-sm py-1">
            <span className={`w-24 text-xs ${c.position.statementStatus === 'PAST_DUE' ? 'text-red-400' : 'text-gray-300'}`}>{fmtDate(c.position.nextDueDate!, 'MMM d')}</span>
            <span className="flex-1 text-gray-200">{c.name}{tag(c) && <span className="text-xs text-gray-500">{tag(c)}</span>}</span>
            <span className="text-xs text-gray-500 w-40 text-right">{c.autopay !== 'NONE' ? 'autopay on' : 'pay manually'}</span>
            <span className="w-32 text-right text-white">{fmtMoney(c.position.minimumRemaining)} min</span>
            <span className="w-36 text-right text-gray-400">{fmtMoney(c.position.statementRemaining)} statement</span>
          </Link>
        ))}
        {others.length > 0 && <>
          <p className="section-label mt-4">Other cards</p>
          {others.map(c => (
            <Link key={c.id} to={`/personal/cards/${c.id}`} className="flex items-center gap-3 text-sm py-1">
              <span className="w-24 text-xs text-gray-500">—</span>
              <span className="flex-1 text-gray-200">{c.name}{tag(c) && <span className="text-xs text-gray-500">{tag(c)}</span>}</span>
              <span className={`text-xs w-72 text-right ${c.position.latestClosingDate ? 'text-gray-500' : 'text-amber-400/90'}`}>{otherNote(c)}</span>
              <span className="w-36 text-right text-gray-400">{fmtMoney(c.position.balance)} balance</span>
            </Link>
          ))}
        </>}
      </div>
    </div>
  );
}

export default function PersonalPage() {
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as TabKey) || 'overview';
  const phone = usePhone();
  // The household: with nobody added this is the owner's page alone, as it always was.
  const [hh, setHh] = useState<HouseholdT | null>(null);
  const people = hh?.members ?? [];
  const [managing, setManaging] = useState(false);
  const [peopleError, setPeopleError] = useState(false);
  const loadPeople = () => {
    forgetHousehold();
    return getHousehold().then(h => { setHh(h); setPeopleError(false); })
      .catch(() => setPeopleError(true));
  };
  // "Me" is whoever is signed in; the owner shows by name to a person with their own login.
  const label = (memberId: string | null) => whoLabel(hh, memberId);
  const ownerLabel = label(null);
  useEffect(() => { void loadPeople(); }, []);
  useDataRefresh(() => { void loadPeople(); });
  const rawPerson = params.get('person') ?? 'all';
  // Never widen a saved filter to Everyone during a slow or failed load.
  const person = rawPerson || 'all';
  const missingPerson = !!hh && person !== 'all' && person !== 'me' && !people.some(p=>p.id===person);
  const member = person === 'all' ? undefined : person;
  const whose = (memberId?: string | null) => (person !== 'all' || !people.length ? null : label(memberId ?? null));
  // New records made while one person is shown are theirs.
  const newFor = person === 'all' ? undefined : person === 'me' ? null : person;
  const [loaded, setLoaded] = useState<{scope:string; data:Awaited<ReturnType<typeof getCreditCards>>} | null>(null);
  const data = loaded?.scope===person ? loaded.data : null;
  const request = useRef(0);
  const [cardError,setCardError] = useState(false);
  const reload = async () => {
    const id = ++request.current;
    try {
      const next = await getCreditCards(member);
      if (request.current===id) { setLoaded({scope:person,data:next}); setCardError(false); }
    } catch { if (request.current===id) setCardError(true); }
  };
  useEffect(() => { setCardError(false); void reload(); }, [member]);
  useDataRefresh(() => { void reload().catch(() => {}); });
  const go = (t: TabKey) => setParams(p => { p.set('tab', t); return p; }, { replace: true });
  const pick = (p: string) => setParams(cur => { if (p === 'all') cur.delete('person'); else cur.set('person', p); return cur; }, { replace: true });
  const bar = (
    <div className="flex items-center gap-1 flex-wrap">
      {peopleError && <button className="text-xs text-amber-500" onClick={()=>void loadPeople()}>Household unavailable · Retry</button>}
      {!hh && !peopleError && <span className="text-xs">Loading household…</span>}
      {(!hh || missingPerson) && member && <button className="text-xs underline" onClick={()=>pick('all')}>Show everyone</button>}
      {people.length > 0 && [
        { id: 'all', name: 'Everyone' },
        // The signed-in person first, as Me.
        ...(hh?.viewerMemberId ? [{ id: hh.viewerMemberId, name: 'Me' }, { id: 'me', name: ownerLabel }] : [{ id: 'me', name: 'Me' }]),
        ...people.filter(p => p.id !== hh?.viewerMemberId),
      ].map(p => (
        <button key={p.id} onClick={() => pick(p.id)}
          className={`text-xs px-3 py-1 rounded-full border ${person === p.id ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>{p.name}</button>
      ))}
      <button onClick={() => setManaging(true)} className="text-xs text-gray-500 hover:text-amber-400 ml-1">{people.length ? 'People…' : '+ Add household members'}</button>
    </div>
  );
  const dialog = managing && <PeopleDialog onClose={() => setManaging(false)} onChanged={() => { void loadPeople(); void reload(); }} />;
  // Personal bills moved to the Bills page's Personal section.
  const content = missingPerson ? <p>That household member is unavailable. Select another person.</p>
    : member && !hh ? <p>Waiting for household details…</p>
    : (tab as string) === 'bills' ? <Navigate to="/bills" replace />
    : tab === 'payments' ? <>
      <p className="text-xs text-gray-400 mb-2" role="status">Showing payments for {member ? label(member === 'me' ? null : member) : 'everyone'}</p>
      <MonthlyPayments positions={data?.cards ?? []} key={person} member={member} whose={whose} />
    </>
    : tab === 'expenses' ? <PersonalExpensesPage embedded member={member} newFor={newFor} />
    : tab === 'loans' ? <LoansTab member={member} whose={whose} />
    : data == null && cardError ? <button onClick={()=>void reload()}>Cards unavailable · Retry</button>
    : data == null ? <p className="text-sm text-gray-500">Loading…</p>
    : tab === 'cards' ? <CardsTab cards={data.cards} summary={data.summary} sources={data.paymentSourceCards} reload={reload} whose={whose} newFor={newFor} member={member} />
    : <OverviewTab cards={data.cards} summary={data.summary} go={go} member={member} people={people.map(p => ({ id: p.id, name: label(p.id) }))} ownerLabel={ownerLabel} pick={pick} reload={() => void reload()} />;
  if (phone) return (
    <Screen title="Personal" back onRefresh={reload}>
      <Link to={`/import?personal=${newFor ?? 'me'}`} className="btn btn-primary text-xs" style={{ display: 'inline-block', marginBottom: 12 }}>Add a bill or statement</Link>
      <Segmented<TabKey> label="Section" value={tab} onChange={go}
        options={TABS.map(t => ({ value: t.key, label: t.key === 'cards' ? 'Cards' : t.label }))} />
      <div style={{ margin: '0 0 14px' }}>{bar}</div>
      {(tab === 'expenses' || tab === 'payments') ? <div className="ios-embedded">{content}</div> : content}
      {dialog}
    </Screen>
  );
  return (
    <div>
      <PageHeader title="Personal" subtitle="Your own money, apart from the rental portfolio: credit cards, expenses and loans (your own bills are under Personal on Bills)"
        action={<Link to={`/import?personal=${newFor ?? 'me'}`} className="btn btn-primary text-xs" title="Drop a bill, card statement or receipt: it is filed as personal, for the person shown">Add a bill or statement</Link>} />
      <div className="px-6 pt-4 flex gap-1 flex-wrap">
        {TABS.map(t => (
          <button key={t.key} onClick={() => go(t.key)} className={`text-xs px-3 py-1.5 rounded-lg font-medium ${tab === t.key ? 'bg-gold-500 text-white' : 'text-gray-400 hover:text-gray-200'}`}
            style={tab === t.key ? undefined : { background: 'rgba(255,255,255,0.05)' }}>{t.label}</button>
        ))}
      </div>
      <div className="px-6 pt-3">{bar}</div>
      <div className="px-6 py-5">
        {content}
      </div>
      {dialog}
    </div>
  );
}
