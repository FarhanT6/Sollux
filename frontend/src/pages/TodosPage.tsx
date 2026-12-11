/**
 * To do (Home → To do; on a phone, More → To do): every property's to-dos in one list — from your emails,
 * from Sollux's records and your own — with the ones waiting on your word first. Each property's own list is
 * on its page (To do tab), an account's on the account page.
 */
import TodoList from '../components/todos/TodoList';
import { usePhone } from '../ios';

export default function TodosPage() {
  const phone = usePhone();
  return (
    <div className={phone ? 'px-4 py-4' : 'px-4 md:px-8 py-6 max-w-4xl'}>
      {!phone && <p className="text-xs text-gray-500 mb-4">Sollux adds to-dos from your emails and from its records, checks each against what it can see, and asks you about the ones it can't confirm.</p>}
      <TodoList showProperty title="To do" />
    </div>
  );
}
