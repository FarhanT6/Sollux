import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { getHousehold, type HouseholdT } from '../../api/client';
import { useDataRefresh } from '../../lib/dataChanged';
import { forgetHousehold, whoLabel } from '../household/BelongsTo';

/**
 * Whose money Personal shows, the same on each of its tabs: `?person=` is 'me' (the owner's own) or a household
 * member's id, and nothing is everyone. "Me" is whoever is signed in, so a member with their own login sees the
 * owner by name.
 */
export function usePeople() {
  const [params, setParams] = useSearchParams();
  const [hh, setHh] = useState<HouseholdT | null>(null);
  const load = () => { forgetHousehold(); return getHousehold().then(setHh).catch(() => {}); };
  useEffect(() => { void load(); }, []);
  useDataRefresh(() => { void load(); });
  const members = hh?.members ?? [];
  const label = (memberId: string | null) => whoLabel(hh, memberId);
  // The signed-in person first.
  const people = !members.length ? [] : [
    ...(hh?.viewerMemberId ? [{ id: hh.viewerMemberId, name: 'Me' }, { id: 'me', name: label(null) }] : [{ id: 'me', name: 'Me' }]),
    ...members.filter(m => m.id !== hh?.viewerMemberId).map(m => ({ id: m.id, name: m.name })),
  ];
  const asked = params.get('person');
  // Until the household is read the link is taken at its word, so a person's page never starts on everyone's figures.
  const person = !hh || people.some(p => p.id === asked) ? asked ?? undefined : undefined;
  return {
    ready: !!hh, people, person, label, reload: load,
    /** Whose something is, said only while everyone's is shown together. */
    whose: (memberId?: string | null) => (person || !people.length ? null : label(memberId ?? null)),
    /** Something added while one person is shown is theirs; undefined leaves it as it comes. */
    newFor: person === undefined ? undefined : person === 'me' ? null : person,
    pick: (id: string | null) => setParams(cur => { if (id) cur.set('person', id); else cur.delete('person'); return cur; }, { replace: true }),
  };
}
export type People = ReturnType<typeof usePeople>;

/** Everyone, Me, Rosa…: one switch for the page. */
export function PersonSwitch({ people, onEdit }: { people: People; onEdit: () => void }) {
  // Nothing until it is known who there is: it offered to add family members while they were loading.
  if (!people.ready) return <div className="h-[30px]" />;
  const options = [{ id: null as string | null, name: 'Everyone' }, ...people.people];
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      {people.people.length > 0 && options.map(p => {
        const on = (people.person ?? null) === p.id;
        return (
          <button key={p.id ?? 'all'} onClick={() => people.pick(p.id)} aria-pressed={on}
            className={`text-xs px-3 py-1.5 rounded-full border ${on ? 'border-amber-500 text-amber-400' : 'border-white/10 text-gray-400 hover:text-gray-200'}`}>{p.name}</button>
        );
      })}
      <button onClick={onEdit} className="text-xs text-gray-500 hover:text-gray-300 px-2 py-1.5">{people.people.length ? 'Edit people' : 'Add family members'}</button>
    </div>
  );
}
