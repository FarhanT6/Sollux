import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { getCardDuplicates, mergeCardGroup, type CardDuplicateGroup, type PersonalCardT, type PersonalDueT, type PersonalOverviewT } from '../../api/client';
import { describeApiError } from '../../lib/apiError';
import { useDataRefresh } from '../../lib/dataChanged';
import { fmtDate } from '../../lib/date';
import { fmtMoney } from '../../lib/money';
import { utilTone } from '../../lib/cardStatus';
import { costliest, countWord, gapsOf, groupDue, headline, isTheirs, loanKind, nameOf, noteOf, owedBy, partOf, plural, whatFor, whenWords } from '../../lib/personal';
import { CATEGORY_LABELS } from '../../types';
import { Row, Section, usePhone } from '../../ios';
import LogPayments from './LogPayments';
import FillGaps from './FillGaps';
import type { People } from './usePeople';

/**
 * Personal's Overview: what is late, what may be, what is due next, the few things worth doing, and everything once,
 * under whose it is. Each payment is logged from its row; each name opens its page.
 */
export default function PersonalOverview({ data, people, onEditPeople }: { data: PersonalOverviewT; people: People; onEditPeople: () => void }) {
  const phone = usePhone();
  const o = partOf(data, people.person);
  const [paying, setPaying] = useState<PersonalDueT[] | null>(null);
  const [gaps, setGaps] = useState(false);
  const { late, check, next } = groupDue(o.due);
  const accountName = (id: string | null) => { const a = id ? data.accounts.find(x => x.id === id) : null; return a ? nameOf(a) : null; };
  const sub = (d: PersonalDueT) => {
    const from = accountName(d.fromBankAccountId);
    return `${[people.whose(d.memberId), whatFor(d)].filter(Boolean).join(' · ')}${from && d.state !== 'late' ? `, from ${from}` : ''}`;
  };
  const doing = useWorthDoing(data, o, people, () => setGaps(true), onEditPeople);
  const dialogs = <>
    {paying && <LogPayments items={paying} accounts={data.accounts} onClose={() => setPaying(null)} />}
    {gaps && <FillGaps cards={o.cards} onClose={() => setGaps(false)} />}
  </>;
  const together = late.length > 1 && <button onClick={() => setPaying(late)} className="btn text-sm">Log these together</button>;
  const nothing = !o.cards.length && !o.loans.length && !o.bills.length;

  if (phone) {
    const row = (d: PersonalDueT) => {
      const note = noteOf(d, data.today);
      return (
        <Row key={d.key} wrap title={nameOf(d)} onClick={() => setPaying([d])}
          subtitle={<><span className={d.state === 'late' && !d.unsure ? 'ios-red' : ''}>{whenWords(d)}</span> · {sub(d)}{note && <span style={{ display: 'block' }}>{note}</span>}</>}
          value={<><span className="strong">{fmtMoney(d.amount)}</span>{d.state === 'autopay' && <span className="small">Autopay</span>}</>} />
      );
    };
    return (
      <>
        <p className="text-base text-gray-200" style={{ margin: '0 0 18px' }}>{nothing ? 'No cards, personal loans or bills here yet.' : headline(o.due, data.through)}</p>
        {late.length > 0 && <Section header="Late">{late.map(row)}</Section>}
        {together && <div style={{ margin: '-8px 0 20px' }}>{together}</div>}
        {check.length > 0 && <Section header="May already be paid">{check.map(row)}</Section>}
        {next.length > 0 && <Section header="Next 30 days">{next.map(row)}</Section>}
        {doing.length > 0 && <Section header="Worth doing">{doing.map(t => <Row key={t.key} wrap title={t.title} subtitle={t.body} to={t.to} onClick={t.onClick} />)}</Section>}
        <Everything data={data} people={people} phone />
        {dialogs}
      </>
    );
  }

  const list = (title: string, items: PersonalDueT[], tone: string, action?: ReactNode) => items.length > 0 && (
    <section className="mb-7">
      <div className="flex items-center justify-between gap-3 mb-1">
        <h2 className={`text-sm font-semibold ${tone}`}>{title}</h2>
        {action}
      </div>
      <div className="divide-y divide-white/5">
        {items.map(d => {
          const note = noteOf(d, data.today);
          return (
            <div key={d.key} className="grid grid-cols-[96px_minmax(0,1fr)_auto_116px] gap-x-4 items-baseline py-3">
              <span className={`text-sm ${d.state === 'late' && !d.unsure ? 'text-red-400' : 'text-gray-400'}`}>{whenWords(d)}</span>
              <span className="min-w-0">
                <Link to={d.href} className="text-sm font-medium text-white hover:underline">{nameOf(d)}</Link>
                <span className="block text-xs text-gray-400 mt-0.5">{sub(d)}{note && `. ${note}`}</span>
              </span>
              <span className="text-sm font-medium text-white tabular-nums text-right">{fmtMoney(d.amount)}</span>
              <span className="text-right">
                {d.state === 'autopay' ? <span className="text-xs text-gray-500">Autopay</span>
                  : <button onClick={() => setPaying([d])} className="btn text-xs whitespace-nowrap">Log payment</button>}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
  return (
    <div>
      <p className="text-lg text-gray-200 max-w-3xl mb-7">{nothing ? 'No cards, personal loans or bills here yet.' : headline(o.due, data.through)}</p>
      <div className={doing.length ? 'grid lg:grid-cols-[minmax(0,1fr)_280px] gap-x-12' : ''}>
        <div>
          {list('Late', late, 'text-red-400', together)}
          {list('May already be paid', check, 'text-amber-400')}
          {list('Next 30 days', next, 'text-gray-200')}
        </div>
        {doing.length > 0 && (
          <section className="mb-7">
            <h2 className="text-sm font-semibold text-gray-200 mb-1">Worth doing</h2>
            <div className="divide-y divide-white/5">
              {doing.map(t => (
                <div key={t.key} className="py-3">
                  <p className="text-sm font-medium text-white">{t.title}</p>
                  <p className="text-xs text-gray-400 mt-0.5">{t.body}</p>
                  {t.to ? <Link to={t.to} className="text-xs text-amber-400 hover:text-amber-300 inline-block mt-1.5">{t.action}</Link>
                    : <button onClick={t.onClick} className="text-xs text-amber-400 hover:text-amber-300 mt-1.5">{t.action}</button>}
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      <Everything data={data} people={people} />
      {dialogs}
    </div>
  );
}

interface Todo { key: string; title: string; body: string; action: string; to?: string; onClick?: () => void }

/** The few things that make the page truer or the debt cheaper, each with its one action. */
function useWorthDoing(all: PersonalOverviewT, o: PersonalOverviewT, people: People, fillGaps: () => void, editPeople: () => void): Todo[] {
  const [groups, setGroups] = useState<CardDuplicateGroup[]>([]);
  const load = () => { void getCardDuplicates().then(setGroups).catch(() => {}); };
  useEffect(load, []);
  useDataRefresh(load);
  const out: Todo[] = [];
  const promo = o.cards.filter(c => c.balance > 0 && c.promoEndsInDays != null && c.promoEndsInDays <= 60).sort((a, b) => a.promoEndsInDays! - b.promoEndsInDays!)[0];
  if (promo) out.push({ key: 'promo', title: `Pay down ${nameOf(promo)}`, body: `Its promotional rate ends in ${plural(promo.promoEndsInDays!, 'day')} with ${fmtMoney(promo.balance)} on it.`, action: 'Open the card', to: `/personal/cards/${promo.id}` });
  const g = gapsOf(o.cards);
  if (g.count) out.push({
    key: 'gaps', title: g.count === 1 ? 'Fill in one gap' : `Fill in ${countWord(g.count).toLowerCase()} gaps`,
    body: `${[g.noLimit.length ? `${plural(g.noLimit.length, 'card has', 'cards have')} no limit` : '', g.noStatement.length ? `${plural(g.noStatement.length, 'card has', 'cards have')} no statement` : ''].filter(Boolean).join(', and ')}, so Sollux can’t say ${[g.noLimit.length ? 'how much of it is used' : '', g.noStatement.length ? 'what is due' : ''].filter(Boolean).join(' or ')}.`,
    action: g.count === 1 ? 'Fill it in' : 'Fill them in', onClick: fillGaps,
  });
  const top = costliest(o.cards, o.loans);
  if (top) out.push({
    key: 'extra', title: `Put extra toward ${top.name}`,
    body: `At ${top.rate}% it costs about ${fmtMoney(top.monthly)} a month in interest${top.ofSeveral ? ', the highest rate you owe' : ''}.`,
    action: 'See the payoff plan', to: `/personal/debt${people.person ? `?person=${people.person}` : ''}`,
  });
  for (const dup of groups.filter(x => x.cardIds.some(id => o.cards.some(c => c.id === id)))) {
    const names = [...new Set(dup.names)];
    out.push({
      key: `dup:${dup.keepId}`, title: `${countWord(dup.cardIds.length)} cards look like the same one`, body: `${names.join(' and ')} have ${dup.reason}.`, action: 'Merge them',
      onClick: () => {
        if (!window.confirm(`Merge into “${dup.names[0]}”? Every statement, transaction and payment moves onto it, and a statement on both is kept once.${dup.differentOwners ? ' They are set to different people, so check whose the card is afterwards.' : ''}`)) return;
        void mergeCardGroup(dup.keepId, dup.cardIds).then(() => setGroups(gs => gs.filter(x => x.keepId !== dup.keepId))).catch(e => window.alert(describeApiError(e, 'Could not merge them.')));
      },
    });
  }
  // Until the first one is chosen: after that the list is under each person, and Edit people has the rest.
  if (!all.banks.length && all.banksNotMarked > 0) out.push({ key: 'banks', title: 'Say which bank accounts are personal', body: 'They then show here under whose they are.', action: 'Choose accounts', onClick: editPeople });
  return out;
}

const bar = (u: number) => (u >= 50 ? 'bg-red-500' : u >= 30 ? 'bg-amber-500' : 'bg-emerald-500');

/** Each card, loan, bill and account once, under the person it belongs to. */
function Everything({ data, people, phone }: { data: PersonalOverviewT; people: People; phone?: boolean }) {
  const shown = people.person ? people.people.filter(p => p.id === people.person) : people.people.length ? people.people : [{ id: 'me', name: 'Me' }];
  const [open, setOpen] = useState<Set<string>>(new Set());
  const alone = shown.length === 1;
  const parts = shown.map(p => ({ p, o: partOf(data, p.id) })).filter(({ o }) => alone || o.cards.length + o.loans.length + o.bills.length + o.banks.length > 0);
  if (!parts.some(({ o }) => o.cards.length + o.loans.length + o.bills.length + o.banks.length + o.homes.length)) return null;
  const summary = (o: PersonalOverviewT) => [o.cards.length ? plural(o.cards.length, 'card') : '', o.loans.length ? plural(o.loans.length, 'loan') : '', o.bills.length ? plural(o.bills.length, 'bill') : '', o.banks.length ? plural(o.banks.length, 'bank account') : ''].filter(Boolean).join(', ');
  const lateOf = (id: string) => groupDue(data.due.filter(d => isTheirs(d, id))).late.length;
  const toggle = (id: string) => setOpen(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  if (phone) return (
    <Section header={alone ? 'Everything' : 'Everything, by person'}>
      {parts.map(({ p, o }) => {
        const isOpen = alone || open.has(p.id), late = lateOf(p.id);
        return (
          <Fragment key={p.id}>
            {!alone && <Row wrap title={p.name} onClick={() => toggle(p.id)} chevron={false} subtitle={<>{summary(o)}{late > 0 && <span className="ios-red"> · {late} late</span>}</>}
              value={<><span className="strong">{fmtMoney(owedBy(o))}</span><span className="small">{isOpen ? 'Hide' : 'Show'}</span></>} />}
            {isOpen && o.cards.map(c => <Row wrap key={c.id} to={`/personal/cards/${c.id}`} title={nameOf(c)} subtitle={cardUse(c)} value={<span className="strong">{fmtMoney(c.balance)}</span>} />)}
            {isOpen && o.loans.map(l => <Row wrap key={l.id} to={l.href} title={l.lender} subtitle={loanWords(l)} value={<span className="strong">{l.balance != null ? fmtMoney(l.balance) : 'No balance yet'}</span>} />)}
            {isOpen && o.bills.map(b => <Row wrap key={b.id} to={b.href} title={b.provider} subtitle={billWords(b)} value={b.amount ? <span className="strong">{fmtMoney(b.amount)}</span> : 'Nothing owed'} />)}
            {isOpen && o.banks.map(b => <Row wrap key={b.id} to="/settings?tab=banking" title={nameOf(b)} subtitle={b.bank ?? 'Bank account'} value={<span className="strong">{b.balance != null ? fmtMoney(b.balance) : 'No balance yet'}</span>} />)}
            {isOpen && o.homes.map(h => <Row key={h.id} wrap to={`/portfolio/${h.id}`} title={h.name} subtitle={homeWords(h)} />)}
          </Fragment>
        );
      })}
    </Section>
  );

  return (
    <section>
      <h2 className="text-sm font-semibold text-gray-200 mb-1">{alone ? 'Everything' : 'Everything, by person'}</h2>
      <div className="divide-y divide-white/5">
        {parts.map(({ p, o }) => {
          const isOpen = alone || open.has(p.id), late = lateOf(p.id);
          return (
            <div key={p.id} className="py-3">
              {!alone && (
                <button onClick={() => toggle(p.id)} aria-expanded={isOpen} className="w-full flex items-baseline gap-4 text-left">
                  <span className="text-sm font-medium text-white w-32 truncate">{p.name}</span>
                  <span className="text-xs text-gray-400 flex-1">{summary(o)}{late > 0 && <span className="text-red-400"> · {late} late</span>}</span>
                  <span className="text-sm text-white tabular-nums">{fmtMoney(owedBy(o))} owed</span>
                  <span className="text-xs text-gray-400 w-10 text-right">{isOpen ? 'Hide' : 'Show'}</span>
                </button>
              )}
              {isOpen && (
                <div className={`grid md:grid-cols-2 gap-x-12 ${alone ? '' : 'mt-3'}`}>
                  <Kind title="Cards" show={o.cards.length > 0}>
                    {o.cards.map(c => (
                      <Item key={c.id} to={`/personal/cards/${c.id}`} name={nameOf(c)} amount={fmtMoney(c.balance)} words={cardUse(c)}>
                        {c.utilization != null && <span className="block h-1 rounded-full overflow-hidden bg-white/10 mt-1.5"><span className={`block h-full ${bar(c.utilization)}`} style={{ width: `${Math.min(100, c.utilization)}%` }} /></span>}
                      </Item>
                    ))}
                  </Kind>
                  <div>
                    <Kind title="Loans" show={o.loans.length > 0}>{o.loans.map(l => <Item key={l.id} to={l.href} name={l.lender} amount={l.balance != null ? fmtMoney(l.balance) : 'No balance yet'} words={loanWords(l)} />)}</Kind>
                    <Kind title="Bills" show={o.bills.length > 0}>{o.bills.map(b => <Item key={b.id} to={b.href} name={b.provider} amount={b.amount ? fmtMoney(b.amount) : 'Nothing owed'} words={billWords(b)} />)}</Kind>
                    <Kind title="Bank accounts" show={o.banks.length > 0}>{o.banks.map(b => <Item key={b.id} to="/settings?tab=banking" name={nameOf(b)} amount={b.balance != null ? fmtMoney(b.balance) : 'No balance yet'} words={[b.bank, b.asOf ? `as of ${fmtDate(b.asOf, 'MMM d')}` : null].filter(Boolean).join(', ')} />)}</Kind>
                    <Kind title="Where you live" show={o.homes.length > 0}>{o.homes.map(h => <Item key={h.id} to={`/portfolio/${h.id}`} name={h.name} amount="" words={homeWords(h)} />)}</Kind>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

const homeWords = (h: PersonalOverviewT['homes'][number]) => `${h.address && h.address !== h.name ? `${h.address}. ` : ''}Its mortgage and bills are on its page`;
const cardUse = (c: PersonalCardT) => !c.hasStatement && !(c.balance > 0) ? 'No statement yet'
  : c.utilization != null ? <span className={utilTone(c.utilization)}>{Math.round(c.utilization)}% of {fmtMoney(c.limit)}</span> : 'No limit on file';
const loanWords = (l: PersonalOverviewT['loans'][number]) => [loanKind(l.loanType), l.rate ? `${l.rate}%` : null, l.monthly ? `${fmtMoney(l.monthly)} a month` : null].filter(Boolean).join(', ');
const billWords = (b: PersonalOverviewT['bills'][number]) => [b.label || (CATEGORY_LABELS as Record<string, string>)[b.category], b.autopay ? 'autopay' : null, b.amount && b.due ? `due ${fmtDate(b.due, 'MMM d')}` : null].filter(Boolean).join(', ');

function Kind({ title, show, children }: { title: string; show: boolean; children: ReactNode }) {
  return show ? <div className="mb-4"><p className="text-xs text-gray-500 mb-0.5">{title}</p>{children}</div> : null;
}
function Item({ to, name, amount, words, children }: { to: string; name: string; amount: string; words: ReactNode; children?: ReactNode }) {
  return (
    <Link to={to} className="block py-2 group">
      <span className="flex items-baseline justify-between gap-3"><span className="text-sm text-gray-200 group-hover:underline min-w-0 truncate">{name}</span><span className="text-sm text-white tabular-nums shrink-0">{amount}</span></span>
      <span className="block text-xs text-gray-400">{words}</span>
      {children}
    </Link>
  );
}
