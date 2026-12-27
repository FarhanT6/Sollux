import { useEffect, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { getPersonal, type PersonalOverviewT } from '../api/client';
import { usePhone, Row, Screen, Section, Segmented } from '../ios';
import { useDataRefresh } from '../lib/dataChanged';
import { todayISO } from '../lib/date';
import { LoadFailed } from '../components/ui';
import PeopleDialog from '../components/household/PeopleDialog';
import PersonalOverview from '../components/personal/PersonalOverview';
import PayDownDebt from '../components/personal/PayDownDebt';
import { PersonSwitch, usePeople, type People } from '../components/personal/usePeople';
import PersonalExpensesPage from './PersonalExpensesPage';

/**
 * Personal: the household's own money, apart from the rentals. Three pages with one person switch — Overview (what is
 * late and due, and everything by whose it is), Spending, and Pay down debt; the Vault is its fourth tab.
 */
export type PersonalView = 'overview' | 'spending' | 'debt';
const PATH: Record<PersonalView, string> = { overview: '/personal', spending: '/personal/spending', debt: '/personal/debt' };
const TITLE: Record<PersonalView, string> = { overview: 'Personal', spending: 'Spending', debt: 'Pay down debt' };
/** Where the page's old tabs went (?tab=…): links and bookmarks to them still open the right page. */
const MOVED: Record<string, string> = { cards: '/personal/debt', loans: '/personal/debt', expenses: '/personal/spending', bills: '/bills' };

export default function PersonalPage({ view = 'overview' }: { view?: PersonalView }) {
  const phone = usePhone();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const people = usePeople();
  const [editing, setEditing] = useState(false);
  const old = params.get('tab');
  if (old != null) {
    const person = params.get('person');
    return <Navigate to={`${MOVED[old] ?? pathname}${person ? `?person=${person}` : ''}`} replace />;
  }
  const edit = () => setEditing(true);
  const content = view === 'spending' ? <PersonalExpensesPage embedded member={people.person} newFor={people.newFor} />
    : view === 'debt' ? <PayDownDebt people={people} /> : <Overview people={people} onEditPeople={edit} />;
  // Overview's one way in for anything; Spending logs an expense and Pay down debt adds a card, each in its own place.
  const add = view === 'overview' && <Link to={`/import?personal=${people.newFor ?? 'me'}`} className="btn btn-primary text-sm" title="Drop a bill, card statement or receipt: it is filed as personal, for the person shown">Add a bill or statement</Link>;
  const dialog = editing && <PeopleDialog onClose={() => setEditing(false)} onChanged={() => void people.reload()} />;
  const q = people.person ? `?person=${people.person}` : '';

  if (phone) return (
    <Screen title="Personal" back>
      <Segmented<PersonalView> label="Personal" value={view} onChange={v => nav(`${PATH[v]}${q}`, { replace: true })}
        options={[{ value: 'overview', label: 'Overview' }, { value: 'spending', label: 'Spending' }, { value: 'debt', label: 'Debt' }]} />
      <div style={{ margin: '14px 0 16px' }}><PersonSwitch people={people} onEdit={edit} /></div>
      {view === 'spending' ? <div className="ios-embedded">{content}</div> : content}
      {view === 'overview' && (
        <>
          <Section>
            <Row to="/vault" title="Vault" />
          </Section>
          <div style={{ marginBottom: 20 }}>{add}</div>
        </>
      )}
      {dialog}
    </Screen>
  );
  return (
    <div className="px-4 md:px-8 pt-8 pb-10 max-w-[1180px]">
      <div className="flex items-center gap-x-6 gap-y-3 flex-wrap mb-5">
        <h1 className="text-[28px] leading-9 font-semibold text-white tracking-tight">{TITLE[view]}</h1>
        <PersonSwitch people={people} onEdit={edit} />
        <div className="ml-auto">{add}</div>
      </div>
      {content}
      {dialog}
    </div>
  );
}

function Overview({ people, onEditPeople }: { people: People; onEditPeople: () => void }) {
  const [data, setData] = useState<PersonalOverviewT | null>(null);
  const [failed, setFailed] = useState<unknown>(null);
  const load = () => getPersonal(todayISO()).then(d => { setData(d); setFailed(null); }).catch(e => setFailed(e));
  useEffect(() => { void load(); }, []);
  useDataRefresh(() => { void load(); });
  if (failed && !data) return <LoadFailed what="your personal accounts" error={failed} onRetry={() => void load()} />;
  if (!data) return <p className="text-sm text-gray-500">Loading…</p>;
  return <PersonalOverview data={data} people={people} onEditPeople={onEditPeople} />;
}
