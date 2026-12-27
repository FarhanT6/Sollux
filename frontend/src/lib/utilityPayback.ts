import type { PaybackMonth, UtilityPayback } from '../api/client';
import { fmtMoney } from './money';

/** Words for the Utility reimbursements page (pages/UtilityReimbursementsPage.tsx) and the lines that link to it. */

export const monthName = (ym: string, short = false) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-US', { month: short ? 'short' : 'long', year: 'numeric', timeZone: 'UTC' });
};

/** The address of the page for a property, and a month of it. */
export const paybackLink = (propertyId: string, month?: string) => `/reimbursements?property=${propertyId}${month ? `&month=${month}` : ''}`;

export type Tone = 'good' | 'bad' | 'plain';
/** Whether what was paid back adds up to the bills: within a dollar does (shares are rounded tenant by tenant). */
export function diffWords(difference: number): { text: string; tone: Tone } {
  if (Math.abs(difference) <= 1) return { text: 'Adds up', tone: 'good' };
  return difference < 0 ? { text: `${fmtMoney(-difference)} short`, tone: 'bad' } : { text: `${fmtMoney(difference)} over`, tone: 'plain' };
}

export function monthWords(m: PaybackMonth): { text: string; tone: Tone } {
  if (m.waiting.length) return { text: 'Bill not in yet', tone: 'plain' };
  if (m.billed == null) return { text: m.verdict === 'no-bill' ? 'No bill on file' : 'Nothing yet', tone: 'plain' };
  return diffWords(m.difference ?? 0);
}

/** The months worth a row: none after the last with a bill or a payment. */
export function monthsWithSomething(months: PaybackMonth[]): PaybackMonth[] {
  let last = -1;
  months.forEach((m, i) => { if (m.bills.length || m.paid > 0.004 || m.waiting.length) last = i; });
  return months.slice(0, last + 1);
}

/** The month to open on: the newest whose bills are all in. */
export const newestWithBill = (months: PaybackMonth[]) => (months.find(m => m.billed != null && !m.waiting.length) ?? months.find(m => m.billed != null))?.month ?? null;

/** The bills compared, by name: "IID", "IID and City of Imperial", "IID and 2 more". */
export function comparedNames(accounts: NonNullable<UtilityPayback['property']>['accounts']): string {
  const provider = (a: { label: string }) => a.label.split(' · ')[0];
  // The company alone, unless another of its accounts here is left out.
  const names = [...new Set(accounts.filter(a => a.compared).map(a => accounts.some(x => !x.compared && provider(x) === provider(a)) ? a.label : provider(a)))];
  return names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} more`;
}
