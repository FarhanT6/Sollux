import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { assignToMember, createCardFromBankAccount, getCreditCards, getCreditHealth, getLoans, updateCreditCard, type CreditCardT, type CreditHealthT } from '../../api/client';
import type { Loan } from '../../types';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';
import { fmtDate } from '../../lib/date';
import { fmtMoney } from '../../lib/money';
import { utilTone } from '../../lib/cardStatus';
import { clearsMonthly, loanKind, nameOf, plural } from '../../lib/personal';
import { simulatePayoff } from '../../lib/payoff';
import { EmptyState, LoadFailed } from '../ui';
import CardEditor from '../cards/CardEditor';
import StatementImport from '../cards/StatementImport';
import DuplicateCards from '../cards/DuplicateCards';
import { CardInsightList, CreditSnapshot } from '../cards/CreditHealth';
import { Row, Section, usePhone } from '../../ios';
import type { People } from './usePeople';

const monthsUntil = (iso?: string | null) => (iso ? Math.max(0, Math.round((+new Date(iso) - Date.now()) / (30.44 * 86400000))) : null);
const span = (m: number | null) => (m == null ? 'Never paid off' : [m >= 12 ? plural(Math.floor(m / 12), 'year') : '', m % 12 || m < 12 ? plural(m % 12, 'month') : ''].filter(Boolean).join(' '));

/** One thing owed: a card or a loan, by what it costs. */
interface Debt { key: string; to: string; name: string; memberId: string | null; kind: string; balance: number; rate: number | null; promo: string | null; interest: number; monthly: number | null; card: CreditCardT | null }

/**
 * Pay down debt: what is owed on cards and personal loans at what rate, how long a monthly amount takes to clear the
 * cards, and what would make it cheaper. Cards are added here, and closed ones kept here.
 */
export default function PayDownDebt({ people }: { people: People }) {
  const phone = usePhone();
  const nav = useNavigate();
  const { person: member, whose, newFor } = people;
  const [data, setData] = useState<Awaited<ReturnType<typeof getCreditCards>> | null>(null);
  const [loans, setLoans] = useState<Loan[]>([]);
  const [health, setHealth] = useState<CreditHealthT | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const [adding, setAdding] = useState<'statement' | 'hand' | null>(null);
  const [budget, setBudget] = useState('');
  const [showRest, setShowRest] = useState(false);
  const load = async () => {
    try {
      const [c, l] = await Promise.all([getCreditCards(member), getLoans({ isPersonal: true, member })]);
      setData(c); setLoans(l.filter(x => x.isActive !== false)); setFailed(null);
      void getCreditHealth(member).then(setHealth).catch(() => {});
    } catch (e) { setFailed(e); }
  };
  useEffect(() => { setData(null); setHealth(null); void load(); }, [member]);
  useDataRefresh(() => { void load(); });

  const open = useMemo(() => (data?.cards ?? []).filter(c => c.status !== 'CLOSED'), [data]);
  const carried = useMemo(() => open.filter(c => c.position.balance > 0 && !clearsMonthly(c.autopay)), [open]);
  const plan = useMemo(() => {
    const cards = carried.map(c => ({
      id: c.id, name: nameOf({ name: c.name, last4: c.last4 ?? null }), balance: c.position.balance, apr: Number(c.purchaseApr ?? c.position.apr ?? 0),
      promoApr: c.position.introActive ? Number(c.introApr ?? 0) : null, promoEndsInMonths: c.position.introActive ? monthsUntil(c.introAprEndDate) : null,
      minimum: c.position.minimumPayment,
    }));
    if (!cards.length) return null;
    const minimums = Math.round(cards.reduce((t, c) => t + c.minimum, 0) * 100) / 100;
    const amount = Number(budget) || Math.ceil(minimums * 1.5);
    return { amount, minimums, noRate: cards.filter(c => !c.apr).length, highest: simulatePayoff(cards, amount, 'avalanche'), smallest: simulatePayoff(cards, amount, 'snowball'), least: simulatePayoff(cards, minimums, 'avalanche') };
  }, [carried, budget]);

  if (failed && !data) return <LoadFailed what="your cards and loans" error={failed} onRetry={() => void load()} />;
  if (!data) return <p className="text-sm text-gray-500">Loading…</p>;

  const debts: Debt[] = [
    ...open.filter(c => c.position.balance > 0).map(c => ({
      key: c.id, to: `/personal/cards/${c.id}`, name: nameOf({ name: c.name, last4: c.last4 ?? null }), memberId: c.memberId ?? null, kind: clearsMonthly(c.autopay) ? 'Card, cleared by autopay' : 'Card',
      balance: c.position.balance, rate: c.position.apr, promo: c.position.introActive ? `promotional${c.position.promoEndsInDays != null ? `, ${plural(c.position.promoEndsInDays, 'day')} left` : ''}` : null,
      interest: clearsMonthly(c.autopay) ? 0 : c.position.monthlyInterest, monthly: c.position.minimumPayment || null, card: c,
    })),
    ...loans.filter(l => Number(l.currentBalance ?? 0) > 0).map(l => {
      const balance = Number(l.currentBalance), rate = l.interestRate != null ? Number(l.interestRate) : null;
      return { key: l.id, to: `/loans/${l.id}`, name: l.lender, memberId: (l as { memberId?: string | null }).memberId ?? null, kind: loanKind(String(l.loanType)), balance, rate, promo: null, interest: rate ? Math.round(balance * rate / 12) / 100 : 0, monthly: l.monthlyPayment != null ? Number(l.monthlyPayment) : null, card: null };
    }),
  ].sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.balance - a.balance);
  const onCards = debts.filter(d => d.card), onLoans = debts.filter(d => !d.card);
  const total = (xs: Debt[]) => xs.reduce((t, d) => t + d.balance, 0);
  const interest = debts.reduce((t, d) => t + d.interest, 0);
  const s = data.summary;
  // Cards with nothing on them, and closed ones: a click away.
  const rest = data.cards.filter(c => c.status === 'CLOSED' || !(c.position.balance > 0));
  const said = [
    debts.length ? `${[onCards.length ? `${fmtMoney(total(onCards))} on ${plural(onCards.length, 'card')}` : '', onLoans.length ? `${fmtMoney(total(onLoans))} on ${plural(onLoans.length, 'loan')}` : ''].filter(Boolean).join(' and ')}.` : 'Nothing is owed on cards or personal loans.',
    interest > 0 ? `Interest runs about ${fmtMoney(interest)} a month.` : '',
    s.utilization != null ? `The cards use ${Math.round(s.utilization)}% of their limits${s.withoutLimit ? `, leaving out ${plural(s.withoutLimit, 'card')} with no limit on file` : ''}.` : '',
  ].filter(Boolean).join(' ');

  const done = async (id: string | null) => {
    setAdding(null);
    // One added while one person is shown is theirs.
    if (id && newFor !== undefined) await assignToMember('card', id, newFor).catch(() => {});
    await load();
    if (id) nav(`/personal/cards/${id}`);
  };
  const restRow = (c: CreditCardT) => (c.status === 'CLOSED' ? 'Closed' : c.position.latestClosingDate ? 'Nothing owed' : 'No statement yet');

  return (
    <div>
      <p className={`${phone ? 'text-base' : 'text-lg'} text-gray-200 max-w-3xl mb-5`}>{said}</p>
      <div className="flex gap-2 mb-6 flex-wrap items-center">
        <button onClick={() => setAdding('statement')} className="btn text-sm">Add a card statement</button>
        <button onClick={() => setAdding('hand')} className="btn text-sm">Add a card by hand</button>
        {data.paymentSourceCards.map(c => <button key={c.id} onClick={async () => { await createCardFromBankAccount(c.id); await load(); }} className="btn text-sm" title="Saved as a way you pay; add it as a card to track its balance">Add {nameOf({ name: c.name, last4: c.last4 ?? null })}</button>)}
      </div>
      {adding === 'statement' && <StatementImport cards={data.cards} onDone={id => void done(id)} />}
      {adding === 'hand' && <CardEditor onDone={c => void done(c?.id ?? null)} />}
      <DuplicateCards cardIds={data.cards.map(c => c.id)} onMerged={() => void load()} />

      {plan && (
        <section className="card p-5 mb-8">
          <div className="flex items-end justify-between flex-wrap gap-3 mb-4">
            <div>
              <h2 className="text-sm font-semibold text-gray-200">Payoff plan for the cards</h2>
              <p className="text-xs text-gray-400 mt-0.5">The minimums come to {fmtMoney(plan.minimums)} a month.</p>
            </div>
            <label className="text-xs text-gray-400">Pay each month
              <input type="number" inputMode="decimal" min="0" step="10" className="input-dark text-sm w-32 block mt-1" value={budget} placeholder={String(plan.amount || '')} onChange={e => setBudget(e.target.value)} />
            </label>
          </div>
          {!plan.amount ? <p className="text-sm text-gray-300">Type what you can pay each month to see how long it takes.</p>
            : plan.highest.shortfall > 0 ? <p className="text-sm text-red-400">That is {fmtMoney(plan.highest.shortfall)} less than the minimums.</p> : (
              <div className="grid grid-cols-1 md:grid-cols-3 gap-x-8 gap-y-5">
                {([['Highest rate first', 'Least interest', plan.highest, true], ['Smallest balance first', 'First card gone soonest', plan.smallest, true], ['Minimums only', 'What happens with nothing extra', plan.least, false]] as const).map(([title, why, r, order]) => (
                  <div key={title}>
                    <p className="text-sm font-medium text-white">{title}</p>
                    <p className="text-xs text-gray-400">{why}</p>
                    <p className="text-base font-semibold text-white mt-1.5">{span(r.months)}</p>
                    <p className="text-xs text-gray-400">{r.months != null ? `${fmtMoney(r.totalInterest)} interest` : 'The interest is more than it pays off'}</p>
                    {order && r.months != null && carried.length > 1 && (
                      <ol className="mt-2 space-y-0.5">{[...r.perCard].sort((a, b) => (a.paidOffMonth ?? 999) - (b.paidOffMonth ?? 999)).map(c => <li key={c.id} className="text-xs text-gray-400 flex justify-between gap-3"><span className="truncate">{c.name}</span><span className="shrink-0">month {c.paidOffMonth}</span></li>)}</ol>
                    )}
                  </div>
                ))}
              </div>
            )}
          <p className="text-xs text-gray-500 mt-4">Counts no new charges, and each card&rsquo;s minimum from its latest statement.{carried.length < onCards.length ? ' Cards autopay clears each month are left out.' : ''}{plan.noRate ? ` ${plural(plan.noRate, 'card has', 'cards have')} no rate on file and ${plan.noRate === 1 ? 'is' : 'are'} counted at 0%, so the interest reads low.` : ''}</p>
        </section>
      )}

      {phone ? (
        <>
          {debts.length > 0 && <Section header="Owed, highest rate first">
            {debts.map(d => <Row key={d.key} wrap to={d.to} title={d.name} subtitle={[whose(d.memberId), d.rate != null ? `${d.rate}%` : 'no rate on file', d.card?.position.utilization != null ? `${Math.round(d.card.position.utilization)}% used` : null].filter(Boolean).join(' · ')}
              value={<><span className="strong">{fmtMoney(d.balance)}</span>{d.interest > 0 && <span className="small">{fmtMoney(d.interest)}/mo interest</span>}</>} />)}
          </Section>}
          {rest.length > 0 && <Section action={{ label: showRest ? 'Hide' : 'Show', onClick: () => setShowRest(v => !v) }} header="Cards with nothing owed">
            {showRest && rest.map(c => <Row key={c.id} to={`/personal/cards/${c.id}`} title={nameOf({ name: c.name, last4: c.last4 ?? null })} subtitle={[whose(c.memberId), restRow(c)].filter(Boolean).join(' · ')} />)}
          </Section>}
        </>
      ) : (
        <section className="mb-8">
          {debts.length > 0 ? <>
            <h2 className="text-sm font-semibold text-gray-200 mb-2">Owed, highest rate first</h2>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-xs text-gray-500">{['', 'Owed', 'Rate', 'Interest a month', 'Of its limit', 'Payment'].map((h, i) => <th key={h || 'name'} className={`font-normal pb-2 ${i ? 'text-right pl-4' : 'text-left'}`}>{h}</th>)}</tr></thead>
                <tbody className="divide-y divide-white/5">
                  {debts.map(d => (
                    <tr key={d.key}>
                      <td className="py-2.5"><Link to={d.to} className="text-white font-medium hover:underline">{d.name}</Link><span className="block text-xs text-gray-400">{[whose(d.memberId), d.kind].filter(Boolean).join(' · ')}</span></td>
                      <td className="text-right text-white tabular-nums pl-4">{fmtMoney(d.balance)}</td>
                      <td className="text-right text-gray-300 tabular-nums pl-4">{d.rate != null ? `${d.rate}%` : <span className="text-gray-500">Not on file</span>}{d.promo && <span className="block text-xs text-emerald-400">{d.promo}</span>}</td>
                      <td className="text-right text-gray-300 tabular-nums pl-4">{d.interest > 0 ? fmtMoney(d.interest) : <span className="text-gray-500">None</span>}</td>
                      <td className="text-right tabular-nums pl-4">{d.card ? <Limit card={d.card} /> : ''}</td>
                      <td className="text-right text-gray-300 tabular-nums pl-4">{d.monthly ? fmtMoney(d.monthly) : ''}{d.card && d.monthly ? <span className="block text-xs text-gray-500">minimum{d.card.position.nextDueDate && d.card.position.minimumRemaining > 0 ? `, due ${fmtDate(d.card.position.nextDueDate, 'MMM d')}` : ''}</span> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </> : !data.cards.length && !loans.length && <EmptyState title="No cards or personal loans yet" body="Add a card statement and the card sets itself up, with its limit, rates and every transaction. Loans marked Personal under Finances show here too." />}
          {rest.length > 0 && <>
            <button onClick={() => setShowRest(v => !v)} aria-expanded={showRest} className="text-xs text-gray-400 hover:text-gray-200 mt-3">{showRest ? 'Hide' : 'Show'} {plural(rest.length, 'card')} with nothing owed</button>
            {showRest && <ul className="mt-2 space-y-1">{rest.map(c => <li key={c.id} className="text-sm"><Link to={`/personal/cards/${c.id}`} className="text-gray-200 hover:underline">{nameOf({ name: c.name, last4: c.last4 ?? null })}</Link> <span className="text-xs text-gray-500">{[whose(c.memberId), restRow(c)].filter(Boolean).join(' · ')}</span></li>)}</ul>}
          </>}
        </section>
      )}

      {(s.rewardsValue > 0 || s.annualFees > 0) && <p className="text-sm text-gray-300 mb-6">{[s.rewardsValue > 0 ? `Rewards on the cards are worth ${fmtMoney(s.rewardsValue)}.` : '', s.annualFees > 0 ? `Annual fees come to ${fmtMoney(s.annualFees)} a year.` : ''].filter(Boolean).join(' ')}</p>}
      {health && (health.insights.length > 0 || health.snapshot.onTime12 + health.snapshot.late12 > 0) && (
        <div className="space-y-4">
          <CreditSnapshot s={health.snapshot} />
          <CardInsightList items={health.insights} title="Save money and protect your credit" collapsible storageKey="sollux:personal-ideas" />
        </div>
      )}
    </div>
  );
}

/** How much of its limit a card uses; one with no limit on file takes it here. */
function Limit({ card }: { card: CreditCardT }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const p = card.position;
  if (p.utilization != null) return <span className={utilTone(p.utilization)}>{Math.round(p.utilization)}%<span className="block text-xs text-gray-500">of {fmtMoney(p.limit)}</span></span>;
  if (typed == null) return <button onClick={() => setTyped('')} className="text-xs text-amber-400 hover:text-amber-300">Add its limit</button>;
  return (
    <form className="inline-flex gap-1.5" onSubmit={async e => {
      e.preventDefault();
      if (!(Number(typed) > 0)) { setTyped(null); return; }
      try { await updateCreditCard(card.id, { creditLimit: Number(typed) }); } catch (x) { setErr(describeApiError(x, 'Not saved.')); }
    }}>
      <input autoFocus type="number" inputMode="decimal" min="0" step="100" aria-label={`${card.name} limit`} value={typed} onChange={e => setTyped(e.target.value)} className="input-dark text-xs w-24" />
      <button className="btn text-xs">Save</button>
      {err && <span className="text-xs text-red-400">{err}</span>}
    </form>
  );
}
