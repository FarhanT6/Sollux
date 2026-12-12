import { useEffect, useRef, useState } from 'react';
import { suggestProviders, type ProviderSuggestion } from '../../api/client';
import { CATEGORY_LABELS } from '../../types';

const SOURCE_WORDS: Record<ProviderSuggestion['source'], string> = {
  yours: 'On your accounts',
  catalog: 'Known provider',
  county: 'Property tax for this property',
  nearby: 'Found near this property',
};

const fold = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * The provider's name, with companies suggested as it is typed — the way the address field suggests
 * addresses (services/providerSuggest.ts on the server: the owner's own providers, the companies Sollux
 * knows with the property's state first, the county's tax collector, organizations near the property).
 * `local` are shown at once while the server is asked. Picking one hands it to `onPick` (its category,
 * its sign-in page when known); a name not found is kept as typed. Arrow keys and Enter pick; Escape closes.
 */
export default function ProviderInput({ value, onChange, onPick, propertyId, local = [], id, autoFocus }: {
  value: string;
  onChange: (v: string) => void;
  onPick: (s: ProviderSuggestion) => void;
  propertyId?: string;
  local?: ProviderSuggestion[];
  id?: string;
  autoFocus?: boolean;
}) {
  const [items, setItems] = useState<ProviderSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [loading, setLoading] = useState(false);
  const typed = useRef(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!typed.current) return;
    const q = value.trim();
    if (!q) { setItems([]); setOpen(false); return; }
    // What is on hand at once; the server's fuller answer replaces it.
    const words = fold(q).split(' ');
    const quick = local.filter(s => { const n = ` ${fold(s.name)}`; return words.every(w => n.includes(` ${w}`)); }).slice(0, 6);
    setItems(quick); setActive(-1); setOpen(true);
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setLoading(true);
      suggestProviders(q, propertyId, ctl.signal)
        .then(list => { setItems(list.length ? list : quick); setActive(-1); setOpen(true); })
        .catch(() => { /* a failed search leaves what is on hand */ })
        .finally(() => setLoading(false));
    }, 200);
    return () => { clearTimeout(t); ctl.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, propertyId]);

  useEffect(() => {
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const q = value.trim();
  const exact = items.some(s => fold(s.name) === fold(q));
  // The list as shown: the suggestions, then the name as typed when none is it.
  const rows: (ProviderSuggestion | null)[] = [...items, ...(q && !exact ? [null] : [])];

  function pick(s: ProviderSuggestion | null) {
    setOpen(false);
    typed.current = false;
    if (s) onPick(s); else onChange(q);
  }

  function onKey(e: React.KeyboardEvent) {
    if (!open || !rows.length) { if (e.key === 'Enter') e.preventDefault(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => (i + 1) % rows.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => (i <= 0 ? rows.length - 1 : i - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(rows[active >= 0 ? active : 0]); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
  }

  return (
    <div ref={box} className="relative">
      <input
        id={id}
        value={value}
        autoFocus={autoFocus}
        autoComplete="off"
        placeholder="Start typing — e.g. SDG&E, Mohela, Cox, State Farm"
        className="w-full rounded-lg px-3 py-2 text-sm text-gray-100 placeholder:text-gray-500 focus:outline-none focus:ring-2 focus:ring-gold-500 focus:border-transparent"
        style={{ background: 'rgba(255,255,255,0.07)', border: '1px solid rgba(255,255,255,0.1)' }}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        onChange={e => { typed.current = true; onChange(e.target.value); }}
        onFocus={() => { if (rows.length && q) setOpen(true); }}
        onKeyDown={onKey}
      />
      {loading && <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-gray-500 pointer-events-none">…</span>}
      {open && rows.length > 0 && (
        <ul role="listbox" className="absolute z-[60] left-0 right-0 mt-1 rounded-lg shadow-xl max-h-72 overflow-y-auto"
          style={{ background: '#262626', border: '1px solid rgba(255,255,255,0.12)', overscrollBehavior: 'contain' }}>
          {rows.map((s, i) => (
            <li key={s ? `${s.source}:${s.name}` : '__typed'} role="option" aria-selected={i === active}
              onMouseDown={e => { e.preventDefault(); pick(s); }}
              onMouseEnter={() => setActive(i)}
              className={`px-3 py-2 cursor-pointer ${i === active ? 'bg-white/10' : ''}`}>
              {s ? (
                <>
                  <div className="flex items-baseline justify-between gap-3">
                    <span className={`text-sm truncate ${i === active ? 'text-white' : 'text-gray-200'}`}>{s.name}</span>
                    <span className="text-xs text-gray-500 flex-shrink-0">{CATEGORY_LABELS[s.category] ?? s.category}</span>
                  </div>
                  <p className="text-[11px] text-gray-500 truncate">{SOURCE_WORDS[s.source]}{s.detail ? ` · ${s.detail}` : ''}</p>
                </>
              ) : (
                <span className="text-sm text-amber-400">Not listed — use &ldquo;{q}&rdquo;</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
