import { useState } from 'react';
import { setCodeFrom, type CodeFrom } from '../../api/client';
import { toast } from '../../lib/toast';

/**
 * Who gives this login's verification code. Sollux learns it from each run that asked (the code found in
 * the inbox, or only the owner could give it), and the owner can set it: "you type it" keeps the account out
 * of the night's fetches (it would stop at the code) and lists it in Needs you when its bill is due.
 */
export default function CodeFromSelect({ accountId, codeFrom, setBy, onChanged, className = '' }: {
  accountId: string; codeFrom: CodeFrom | null | undefined; setBy: string | null | undefined; onChanged?: (v: CodeFrom | null) => void; className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const value = setBy === 'owner' && codeFrom ? codeFrom : 'auto';
  const learned = setBy === 'learned' ? codeFrom : null;
  const owner = (value === 'auto' ? learned : value) === 'OWNER';
  const autoLabel = learned === 'OWNER' ? 'Code: you type it (learned)' : learned === 'EMAIL' ? 'Code: from your email (learned)' : 'Code: none asked yet';
  async function change(v: string) {
    const next = v === 'auto' ? null : (v as CodeFrom);
    setBusy(true);
    try { await setCodeFrom(accountId, next); onChanged?.(next); }
    catch { toast('Could not save that.', 'error'); }
    finally { setBusy(false); }
  }
  return (
    <select value={value} disabled={busy} onChange={e => void change(e.target.value)}
      title={owner ? 'Its website sends a code only you can give (by text, or to an inbox Sollux doesn’t read): it is not fetched at night, and when its bill is due it shows in Needs you — press Fetch now and type the code.' : 'Who gives the sign-in code the website asks for. Sollux learns it from each fetch; set it here if it is wrong.'}
      className={`bg-transparent border-0 p-0 pr-1 text-xs cursor-pointer focus:ring-0 ${owner ? 'text-amber-400' : 'text-gray-500'} ${className}`}>
      <option value="auto">{autoLabel}</option>
      <option value="OWNER">Code: you type it (not fetched at night)</option>
      <option value="EMAIL">Code: from your email</option>
    </select>
  );
}
