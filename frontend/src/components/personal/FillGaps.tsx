import { useState } from 'react';
import { Link } from 'react-router-dom';
import { updateCreditCard, type PersonalCardT } from '../../api/client';
import { describeApiError } from '../../lib/apiError';
import { gapsOf, nameOf } from '../../lib/personal';
import Overlay from '../ui/Overlay';

/** The cards' missing pieces in one place: a limit typed here, a first statement added on the card's page. */
export default function FillGaps({ cards, onClose }: { cards: PersonalCardT[]; onClose: () => void }) {
  // As it was opened: a card stays on the list while its limit is typed, though the page behind reloads.
  const [{ noLimit, noStatement }] = useState(() => gapsOf(cards));
  const [limits, setLimits] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const typed = noLimit.filter(c => Number(limits[c.id]) > 0);
  async function save() {
    setSaving(true); setErr('');
    try { for (const c of typed) await updateCreditCard(c.id, { creditLimit: Number(limits[c.id]) }); onClose(); }
    catch (e) { setErr(describeApiError(e, 'That did not save.')); setSaving(false); }
  }
  return (
    <Overlay className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Fill in what is missing" className="w-full max-w-md max-h-[90vh] flex flex-col rounded-xl" style={{ background: '#1e1e1e', border: '1px solid rgba(255,255,255,0.08)' }} onClick={e => e.stopPropagation()}>
        <div className="p-5 pb-3 flex items-start justify-between gap-3">
          <p className="text-base font-semibold text-white">Fill in what is missing</p>
          <button onClick={onClose} className="text-gray-500 hover:text-white p-1" aria-label="Close">✕</button>
        </div>
        <div className="px-5 pb-4 overflow-y-auto space-y-5">
          {noLimit.length > 0 && (
            <div>
              <p className="text-sm font-medium text-gray-200">Credit limits</p>
              <p className="text-xs text-gray-500 mb-2">On the card&rsquo;s app or its statement. Leave one blank if the card has no set limit.</p>
              <div className="space-y-2">
                {noLimit.map(c => (
                  <label key={c.id} className="flex items-center justify-between gap-3 text-sm text-gray-200">
                    <span className="min-w-0 truncate">{nameOf(c)}</span>
                    <input type="number" inputMode="decimal" min="0" step="100" placeholder="Limit" value={limits[c.id] ?? ''} onChange={e => setLimits(l => ({ ...l, [c.id]: e.target.value }))} className="input-dark text-sm w-32 shrink-0" />
                  </label>
                ))}
              </div>
            </div>
          )}
          {noStatement.length > 0 && (
            <div>
              <p className="text-sm font-medium text-gray-200">First statements</p>
              <p className="text-xs text-gray-500 mb-2">Without one, Sollux can&rsquo;t tell what is due or when.</p>
              <div className="space-y-2">
                {noStatement.map(c => (
                  <div key={c.id} className="flex items-center justify-between gap-3 text-sm text-gray-200">
                    <span className="min-w-0 truncate">{nameOf(c)}</span>
                    <Link to={`/personal/cards/${c.id}?upload=1`} className="text-amber-400 hover:text-amber-300 text-xs shrink-0">Add a statement</Link>
                  </div>
                ))}
              </div>
            </div>
          )}
          {err && <p className="text-xs text-red-400" role="alert">{err}</p>}
        </div>
        <div className="p-5 pt-3 flex justify-end gap-2" style={{ borderTop: '1px solid rgba(255,255,255,0.06)' }}>
          <button onClick={onClose} className="btn text-sm">Close</button>
          {noLimit.length > 0 && <button onClick={() => void save()} disabled={saving || !typed.length} className="btn btn-primary text-sm disabled:opacity-40">{saving ? 'Saving…' : 'Save limits'}</button>}
        </div>
      </div>
    </Overlay>
  );
}
