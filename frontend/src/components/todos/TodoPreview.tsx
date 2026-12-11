/**
 * The Overview's to-dos: how many wait on the owner's word, are overdue and open, and the first few by
 * priority and date, each opening its row on the To do page.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getTodos, type Todo, type TodoCounts } from '../../api/client';
import { useDataRefresh } from '../../lib/dataChanged';
import { fmtDate } from '../../lib/date';

export default function TodoPreview({ className = '' }: { className?: string }) {
  const [data, setData] = useState<{ todos: Todo[]; counts: TodoCounts } | null>(null);
  const load = () => getTodos({ status: 'open' }).then(setData).catch(() => setData(null));
  useEffect(() => { void load(); }, []);
  useDataRefresh(load);
  if (!data || !data.todos.length) return null;
  const { counts } = data;
  return (
    <div className={`card p-4 ${className}`}>
      <div className="flex items-baseline justify-between mb-2">
        <p className="text-sm font-semibold text-white">To do
          <span className="ml-2 text-xs font-normal text-gray-500">{counts.open + counts.review} open{counts.review ? ` · ${counts.review} waiting on you` : ''}{counts.overdue ? ` · ${counts.overdue} overdue` : ''}</span>
        </p>
        <Link to="/todos" className="text-xs text-amber-400 hover:underline">See all →</Link>
      </div>
      <ul className="divide-y divide-white/5">
        {data.todos.slice(0, 5).map(t => (
          <li key={t.id}>
            <Link to={`/todos?focus=${t.id}`} className="flex items-baseline gap-3 py-2 text-sm hover:bg-white/5 rounded px-1">
              <span className={`text-[10px] font-semibold rounded px-1.5 py-0.5 ${t.status === 'REVIEW' ? 'text-amber-300 bg-amber-500/10' : t.priority === 'HIGH' || t.overdue ? 'text-red-300 bg-red-500/10' : 'text-gray-400 bg-white/5'}`}>
                {t.status === 'REVIEW' ? 'Confirm' : t.overdue ? 'Late' : t.priority === 'HIGH' ? 'High' : 'To do'}
              </span>
              <span className="flex-1 text-gray-200 truncate">{t.title}</span>
              <span className="text-xs text-gray-500 whitespace-nowrap">{[t.propertyName, t.dueDate ? fmtDate(t.dueDate.slice(0, 10), 'MMM d') : null].filter(Boolean).join(' · ')}</span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
