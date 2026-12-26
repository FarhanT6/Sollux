import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { CATEGORY_LABELS, type UtilityCategory } from '../../types';
import { accountRows, likelyAccounts, propertyInFile, searchAccounts, type AccountRow, type FileHints, type PickProperty } from '../../lib/accountSearch';

/**
 * Choosing an account by typing: the property, the company, the kind or the number, in any order (lib/accountSearch.ts).
 * The accounts the file is likely for come first, with a new account at the property it names when it has none. It
 * replaced one long menu of every account at every property, which could only be scrolled.
 */
export default function AccountPicker({ properties, value, onChange, hints, extra = [], onAddAt }: {
  properties: PickProperty[];
  value: string;
  onChange: (accountId: string) => void;
  /** What the file says, for the accounts offered first. */
  hints?: FileHints;
  /** Other choices, offered under a heading of their own (accounts being created in this batch). */
  extra?: { value: string; label: string }[];
  /** Offers "New account at …" for the property the file names. */
  onAddAt?: (propertyId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => accountRows(properties), [properties]);
  const named = useMemo(() => (hints ? propertyInFile(properties, hints) : null), [properties, hints]);
  const likely = useMemo(() => (hints ? likelyAccounts(rows, named, hints) : []), [rows, named, hints]);
  const typed = q.trim();
  const found = useMemo(() => searchAccounts(rows, typed), [rows, typed]);
  const foundExtra = extra.filter(e => typed.toLowerCase().split(/\s+/).every(w => e.label.toLowerCase().includes(w)));

  type Item = { key: string; heading: string; value: string; row?: AccountRow; label?: string; add?: string };
  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    if (!typed) {
      for (const r of likely) out.push({ key: `l:${r.account.id}`, heading: 'Likely for this file', value: r.account.id, row: r });
      if (named && onAddAt) out.push({ key: 'add', heading: 'Likely for this file', value: '', add: named.id, label: `+ New account at ${named.nickname || named.address}` });
    }
    // The property the file names first, then the rest as they come.
    const ordered = typed || !named ? found : [...found.filter(r => r.property.id === named.id), ...found.filter(r => r.property.id !== named.id)];
    const byProperty = new Map<string, AccountRow[]>();
    for (const r of ordered) byProperty.set(r.property.id, [...(byProperty.get(r.property.id) ?? []), r]);
    for (const rs of byProperty.values()) for (const r of rs) out.push({ key: r.account.id, heading: r.property.nickname || r.property.address, value: r.account.id, row: r });
    for (const e of foundExtra) out.push({ key: e.value, heading: 'Being created in this batch', value: e.value, label: e.label });
    return out;
  }, [typed, likely, named, onAddAt, found, foundExtra]);

  useEffect(() => { setActive(0); }, [typed, open]);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) { setOpen(false); setQ(''); } };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);
  // Only the list scrolls (scrollIntoView would move the page too).
  useEffect(() => {
    const el = list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`);
    if (!el || !list.current) return;
    const top = el.offsetTop, bottom = top + el.offsetHeight;
    if (top < list.current.scrollTop + 24) list.current.scrollTop = Math.max(0, top - 24);
    else if (bottom > list.current.scrollTop + list.current.clientHeight) list.current.scrollTop = bottom - list.current.clientHeight;
  }, [active]);

  const describe = (r: AccountRow) => `${r.account.providerName}${r.label ? ` · ${r.label}` : ''}`;
  const chosen = rows.find(r => r.account.id === value);
  const chosenLabel = chosen ? `${describe(chosen)} — ${chosen.property.nickname || chosen.property.address}` : extra.find(e => e.value === value)?.label ?? '';
  function pick(i: Item) {
    if (i.add) onAddAt?.(i.add); else onChange(i.value);
    setOpen(false); setQ('');
  }
  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive(i => Math.min(items.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { if (open && items[active]) { e.preventDefault(); pick(items[active]); } }
    else if (e.key === 'Escape') { setOpen(false); setQ(''); }
  }

  return (
    <div ref={box} className="relative">
      <input className="field-input text-xs w-full" role="combobox" aria-expanded={open} aria-label="Account" value={open ? q : chosenLabel}
        placeholder={open && chosenLabel ? chosenLabel : 'Find the account — property, company, kind or number'}
        onFocus={() => { setOpen(true); setQ(''); }} onClick={() => setOpen(true)} onChange={e => { setQ(e.target.value); setOpen(true); }} onKeyDown={onKey} />
      {value && !open && <button type="button" onClick={() => onChange('')} className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-500 hover:text-white text-xs" aria-label="Clear the account">✕</button>}
      {open && (
        <div ref={list} role="listbox" className="absolute z-[60] left-0 right-0 mt-1 rounded-lg overflow-y-auto max-h-80 shadow-xl py-1" style={{ background: '#262626', border: '1px solid rgba(255,255,255,0.12)' }}>
          {items.length === 0 && <p className="px-3 py-2 text-xs text-gray-500">Nothing matches “{typed}”. Try part of the address, the company, “insurance” or the last 4 digits.</p>}
          {items.map((it, i) => (
            <Fragment key={it.key}>
              {it.heading !== items[i - 1]?.heading && <p className={`px-3 pt-2 pb-1 text-[11px] font-semibold ${it.heading === 'Likely for this file' ? 'text-amber-300' : 'text-gray-500'}`}>{it.heading}</p>}
              <div data-i={i} role="option" aria-selected={!!it.value && it.value === value} onMouseDown={e => { e.preventDefault(); pick(it); }} onMouseEnter={() => setActive(i)}
                className={`px-3 py-1.5 text-xs cursor-pointer flex items-baseline justify-between gap-3 ${i === active ? 'bg-white/10 text-white' : it.add ? 'text-amber-400' : 'text-gray-300'}`}>
                {it.row ? (
                  <>
                    <span className="min-w-0">
                      {it.value === value && <span className="text-amber-400 mr-1">✓</span>}{describe(it.row)}
                      {it.heading === 'Likely for this file' && <span className="block text-[11px] text-gray-500">{it.row.property.nickname || it.row.property.address}</span>}
                    </span>
                    <span className="text-[11px] text-gray-500 shrink-0">{CATEGORY_LABELS[it.row.account.category as UtilityCategory] ?? it.row.account.category}{it.row.account.isPersonal ? ' · personal' : ''}</span>
                  </>
                ) : it.label}
              </div>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
