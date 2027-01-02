import { useEffect, useState } from 'react';
import { addPayablePreset, deletePayablePreset, getPayablePresets, updatePayablePreset, type PayableDetails, type PayablePresetT } from '../../api/client';
import { describeApiError } from '../../lib/apiError';

/**
 * Saved sets of who signs a notice and who its rent is paid to, where and when: tap one to fill the form in. Details
 * typed in can be kept as a new one, or put on the one they were changed from; ones on earlier notices are offered
 * until they are saved. Sollux starts a property's next notice with the one its last notice used.
 */
const KEYS = ['name', 'phone', 'address', 'email', 'hours'] as const;
const tidy = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();
const digits = (s: string) => s.replace(/\D/g, '');
const same = (a: PayableDetails, b: PayableDetails) => tidy(a.signer) === tidy(b.signer) && KEYS.every(k => (k === 'phone' ? digits(a.payable[k]) === digits(b.payable[k]) : tidy(a.payable[k]) === tidy(b.payable[k])));
const street = (d: PayableDetails) => d.payable.address.split(',')[0].trim();
const tip = (d: PayableDetails) => [`Signed by ${d.signer || '(no one)'}`, d.payable.name, d.payable.phone, d.payable.address, d.payable.email, d.payable.hours].filter(Boolean).join('\n');

export default function PayablePresets({ value, onPick }: { value: PayableDetails; onPick: (d: PayableDetails) => void }) {
  const [presets, setPresets] = useState<PayablePresetT[]>([]);
  const [used, setUsed] = useState<PayableDetails[]>([]);
  /** The preset the form was last the same as: where changes typed since can be saved. */
  const [from, setFrom] = useState<string | null>(null);
  const [naming, setNaming] = useState<{ id: string | null; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = () => getPayablePresets().then(r => { setPresets(r.presets); setUsed(r.used); });
  useEffect(() => { load().catch(() => {}); }, []);

  const active = presets.find(p => same(p, value)) ?? null;
  useEffect(() => { if (active) setFrom(active.id); }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const base = active ? null : presets.find(p => p.id === from) ?? null;

  async function run(go: () => Promise<unknown>) {
    setBusy(true); setErr(null);
    try { await go(); await load(); setNaming(null); } catch (e) { setErr(describeApiError(e, 'Could not save the preset.')); }
    finally { setBusy(false); }
  }
  const suggested = () => { const n = value.payable.name.trim(); return presets.some(p => tidy(p.label) === tidy(n)) && street(value) ? `${n}, ${street(value)}` : n; };
  const saveName = () => {
    const label = naming?.text.trim();
    if (!label) { setErr('Give it a name.'); return; }
    void run(() => (naming!.id ? updatePayablePreset(naming!.id, { label }) : addPayablePreset(label, value)));
  };
  const chip = (on: boolean) => `text-xs px-2.5 py-1.5 rounded-lg max-w-full truncate ${on ? 'text-white font-medium' : 'text-gray-400 hover:text-white'}`;
  const look = (on: boolean, dashed = false) => ({ background: on ? 'rgba(245,166,35,0.14)' : 'rgba(255,255,255,0.04)', border: `1px ${dashed ? 'dashed' : 'solid'} ${on ? '#F5A623' : 'rgba(255,255,255,0.14)'}` });
  const link = 'text-xs text-amber-400 hover:text-amber-300 disabled:opacity-50';
  const offered = used.filter(u => !same(u, value));

  return (
    <div className="space-y-2">
      {presets.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {presets.map(p => <button key={p.id} type="button" title={tip(p)} aria-pressed={active?.id === p.id} onClick={() => { setFrom(p.id); setErr(null); onPick({ signer: p.signer, payable: p.payable }); }} className={chip(active?.id === p.id)} style={look(active?.id === p.id)}>{p.label}</button>)}
        </div>
      )}
      {offered.length > 0 && (
        <div className="flex flex-wrap gap-1.5 items-center">
          <span className="text-xs text-gray-500">On earlier notices:</span>
          {offered.map((u, i) => <button key={i} type="button" title={tip(u)} onClick={() => { setErr(null); onPick(u); }} className={chip(false)} style={look(false, true)}>{u.payable.name}{street(u) ? `, ${street(u)}` : ''}</button>)}
        </div>
      )}
      {naming ? (
        <div className="flex items-center gap-2 flex-wrap">
          <input autoFocus className="input-dark text-sm w-56 max-w-full" aria-label="Preset name" value={naming.text} maxLength={60} onChange={e => setNaming({ ...naming, text: e.target.value })}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); saveName(); } if (e.key === 'Escape') setNaming(null); }} />
          <button type="button" onClick={saveName} disabled={busy} className="btn btn-primary text-xs disabled:opacity-50">{busy ? 'Saving…' : naming.id ? 'Rename' : 'Save preset'}</button>
          <button type="button" onClick={() => { setNaming(null); setErr(null); }} className="text-xs text-gray-500 hover:text-gray-300">Cancel</button>
        </div>
      ) : (
        <div className="flex items-center gap-x-4 gap-y-1 flex-wrap">
          {active && <>
            <button type="button" className="text-xs text-gray-500 hover:text-gray-300" onClick={() => setNaming({ id: active.id, text: active.label })}>Rename preset</button>
            <button type="button" className="text-xs text-gray-500 hover:text-red-400" disabled={busy} onClick={() => { if (confirm(`Delete the preset “${active.label}”? Notices already saved stay as they are.`)) void run(() => deletePayablePreset(active.id)); }}>Delete preset</button>
          </>}
          {base && <button type="button" className={link} disabled={busy} onClick={() => void run(() => updatePayablePreset(base.id, { details: value }))}>Save changes to “{base.label}”</button>}
          {!active && value.payable.name.trim() && <button type="button" className={link} disabled={busy} onClick={() => setNaming({ id: null, text: suggested() })}>{base ? 'Save as a new preset' : '+ Save these details as a preset'}</button>}
        </div>
      )}
      {err && <p className="text-xs text-red-400">{err}</p>}
    </div>
  );
}
