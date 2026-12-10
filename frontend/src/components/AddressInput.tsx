import { useEffect, useRef, useState } from 'react';
import { suggestAddresses, getAddressDetails, type AddressParts, type AddressSuggestion } from '../api/client';
import { searchText, withTypedNumbers, labelWithTypedNumbers, type Near } from '../lib/addressQuery';

export type { AddressParts };

const newSession = () => (crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);

/**
 * An address field that suggests real addresses as you type. Picking one
 * hands its parts (street, city, state, ZIP, county) to `onPick` so the form
 * can fill the other fields; typing on without picking works as a plain
 * input. Arrow keys and Enter pick from the list; Escape closes it.
 *
 * `near` is the city, state and ZIP the form already has: the search looks
 * there first (lib/addressQuery.ts). A building over several house numbers
 * ("1200-1210 Elm Grove Ln") is searched at its first and keeps its range.
 */
export default function AddressInput({ value, onChange, onPick, near, className, style, placeholder, id, autoFocus }: {
  value: string;
  onChange: (v: string) => void;
  onPick: (a: AddressParts) => void;
  near?: Near;
  className?: string;
  style?: React.CSSProperties;
  placeholder?: string;
  id?: string;
  autoFocus?: boolean;
}) {
  const [items, setItems] = useState<AddressSuggestion[]>([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [loading, setLoading] = useState(false);
  const typed = useRef(false);        // only search what the owner typed, not what a pick filled in
  const searched = useRef('');        // the text the suggestions were found for: its house numbers go on the pick
  const session = useRef(newSession());
  const box = useRef<HTMLDivElement>(null);

  const nearKey = [near?.city, near?.state, near?.zip].map(x => (x ?? '').trim()).join('|');
  useEffect(() => {
    if (!typed.current) return;
    const q = value.trim();
    if (q.length < 3) { setItems([]); setOpen(false); return; }
    const ctl = new AbortController();
    const t = setTimeout(() => {
      setLoading(true);
      suggestAddresses(searchText(q, near), session.current, ctl.signal)
        .then(list => {
          searched.current = q;
          // Each shown as it would be filled in: a range kept, the typed number on a street known only by name.
          const shown = list.map(s => {
            if (!s.parts) return { ...s, label: labelWithTypedNumbers(s.label, q) };
            const parts = withStreet(s.parts, withTypedNumbers(s.parts.line1, q));
            return { ...s, parts, label: parts.label };
          });
          setItems(shown); setActive(-1); setOpen(shown.length > 0);
        })
        .catch(() => { /* a failed search leaves the field as a plain input */ })
        .finally(() => setLoading(false));
    }, 250);
    return () => { clearTimeout(t); ctl.abort(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, nearKey]);

  useEffect(() => {
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  async function pick(s: AddressSuggestion) {
    setOpen(false);
    typed.current = false;
    try {
      // A suggestion with its parts was rewritten when shown; one looked up now is rewritten here.
      const looked = !s.parts && s.placeId ? await getAddressDetails(s.placeId, session.current) : null;
      const parts = s.parts ?? (looked && withStreet(looked, withTypedNumbers(looked.line1, searched.current)));
      if (parts) onPick(parts); else onChange(s.label);
    } catch {
      onChange(s.label);
    } finally {
      session.current = newSession();
    }
  }

  function onKey(e: React.KeyboardEvent) {
    if (!open || !items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => (i + 1) % items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => (i <= 0 ? items.length - 1 : i - 1)); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); void pick(items[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); setOpen(false); }
  }

  return (
    <div ref={box} className="relative">
      <input
        id={id}
        value={value}
        autoFocus={autoFocus}
        autoComplete="off"
        placeholder={placeholder}
        className={className}
        style={style}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        onChange={e => { typed.current = true; onChange(e.target.value); }}
        onFocus={() => { if (items.length) setOpen(true); }}
        onKeyDown={onKey}
      />
      {loading && <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-gray-500 pointer-events-none">…</span>}
      {open && (
        <ul role="listbox" className="absolute z-[60] left-0 right-0 mt-1 rounded-lg overflow-hidden shadow-xl max-h-64 overflow-y-auto"
          style={{ background: '#262626', border: '1px solid rgba(255,255,255,0.12)' }}>
          {items.map((s, i) => (
            <li key={`${s.placeId ?? ''}${s.label}`} role="option" aria-selected={i === active}
              onMouseDown={e => { e.preventDefault(); void pick(s); }}
              onMouseEnter={() => setActive(i)}
              className={`px-3 py-2 text-sm cursor-pointer flex items-start gap-2 ${i === active ? 'bg-white/10 text-white' : 'text-gray-300'}`}>
              <span className="text-amber-400 text-xs mt-0.5">⌖</span>
              <span className="truncate">{s.label}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The parts as one line, for single-line address fields: "1200 Elm Grove Ln, Oceanside, CA 92056". */
export const oneLine = (a: AddressParts) => a.label;

/** The parts with another street line, and the label made again from them; unchanged when the line is. */
function withStreet(a: AddressParts, line1: string): AddressParts {
  if (line1 === a.line1) return a;
  const b = { ...a, line1 };
  return { ...b, label: [b.line1, b.city, [b.state, b.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ') };
}
