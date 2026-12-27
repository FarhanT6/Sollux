import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getUtilityPayback, type UtilityPayback } from '../../api/client';
import { useDataRefresh } from '../../lib/dataChanged';
import { fmtMoney } from '../../lib/money';
import { monthName, newestWithBill, paybackLink } from '../../lib/utilityPayback';

/** Kinds of account a tenant pays back (backend lib/utilityPayback.ts PAYBACK_CATEGORIES). */
const KINDS = ['ELECTRIC', 'WATER', 'GAS', 'SEWER', 'TRASH', 'INTERNET', 'OTHER'];

/** On a utility account's page: what tenants paid back of its newest month, with the way to who paid (/reimbursements). Nothing where no tenant does. */
export default function PaidBackLine({ accountId, propertyId, category, className = '' }: { accountId: string; propertyId: string; category: string; className?: string }) {
  const [data, setData] = useState<UtilityPayback | null>(null);
  const shown = KINDS.includes(category);
  const load = () => { if (shown) getUtilityPayback({ propertyId, count: 4 }).then(setData).catch(() => {}); };
  useEffect(() => { setData(null); load(); }, [accountId, propertyId, shown]);   // eslint-disable-line react-hooks/exhaustive-deps
  useDataRefresh(load);
  const p = data?.property;
  if (!p || !data.properties.find(x => x.id === p.id)?.paysBack || !p.accounts.some(a => a.id === accountId && a.compared)) return null;
  const at = newestWithBill(p.months);
  const m = p.months.find(x => x.month === at);
  if (!m || m.billed == null) return null;
  return (
    <p className={`text-sm text-gray-300 ${className}`}>
      Tenants paid back {fmtMoney(m.paid)} of {monthName(m.month)}&rsquo;s {fmtMoney(m.billed)}{m.bills.length > 1 ? ` in ${m.bills.length} bills` : ''}.{' '}
      <Link to={paybackLink(p.id, m.month)} className="text-amber-300 hover:underline whitespace-nowrap">See who paid</Link>
    </p>
  );
}
