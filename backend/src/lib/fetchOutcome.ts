/**
 * What a fetch came to, for one account — decided from what is on file after the run, not from the agent's
 * word (services/fetchOutcomes.ts records it). One of a short, fixed list, so a run that went wrong says
 * which way, and the same failure across many accounts reads as one problem:
 *
 *   GOT          a bill came in as the provider's own document, and its figures add up
 *   NOTHING_DUE  nothing new, and no bill is due yet
 *   SIGN_IN      the site rejected the login, or none is saved — the owner's to fix
 *   BLOCKED      the site turned the browser away (a bot check, a captcha)
 *   NOT_FOUND    signed in, but the statements (or this account) were not found
 *   PAGE_ONLY    only the bill's page was saved, where the portal gives a PDF
 *   MISREAD      a bill came in whose figures do not add up to what it printed
 *   MISSING      the run said nothing new, though the bill was due days ago
 *   ERROR        anything else that went wrong (Sollux's to fix)
 *   CANCELLED    the owner stopped it
 */
import { syncFailureKind } from './syncFailure';

export type FetchCode = 'GOT' | 'NOTHING_DUE' | 'SIGN_IN' | 'BLOCKED' | 'NOT_FOUND' | 'PAGE_ONLY' | 'MISREAD' | 'MISSING' | 'ERROR' | 'CANCELLED';

/** What each code means, as the owner reads it. */
export const FETCH_CODE_LABEL: Record<FetchCode, string> = {
  GOT: 'Got the bill', NOTHING_DUE: 'Nothing new yet', SIGN_IN: 'Couldn’t sign in', BLOCKED: 'Blocked by the site',
  NOT_FOUND: 'Couldn’t find the statements', PAGE_ONLY: 'Only got the bill’s page', MISREAD: 'Bill misread',
  MISSING: 'Bill due but not found', ERROR: 'Something went wrong', CANCELLED: 'Cancelled',
};
/** Codes that are Sollux's to fix (grouped by portal software for the auditor), not the owner's. */
export const DEFECT_CODES: FetchCode[] = ['NOT_FOUND', 'PAGE_ONLY', 'MISREAD', 'MISSING', 'ERROR'];
/** Codes only the owner can clear: a password, or a site that needs their own computer or another way in. */
export const OWNER_CODES: FetchCode[] = ['SIGN_IN', 'BLOCKED'];

const DAY = 86_400_000;
/** Days past when a bill was due to be out before a run that found nothing is a miss, not a wait. */
export const MISSING_AFTER_DAYS = 5;

export interface OutcomeInput {
  runOk: boolean;
  error: string | null;
  /** What the agent said for this account (downloaded, nothing_new, not_listed, not_checked), on a login with several. */
  agentSaid: string | null;
  /** Bills filed for this account in this run, newest first. */
  filed: { pageSaved: boolean; pdfToCome: boolean; identity: string | null }[];
  /** The newest bill on file after the run. */
  newest: { statementDate: Date; pageSaved: boolean; pdfToCome: boolean } | null;
  /** When the next bill was due to be out, before the run. */
  expectedOn: Date | null;
  now: Date;
}

export function classifyOutcome(i: OutcomeInput): { code: FetchCode; detail: string } {
  const err = i.error ?? '';
  if (/^Cancelled by you/.test(err)) return { code: 'CANCELLED', detail: 'Stopped by you.' };
  if (!i.runOk) {
    const kind = syncFailureKind(err);
    if (/does not list this account|not_listed/i.test(err)) return { code: 'NOT_FOUND', detail: 'The portal does not list this account under its login.' };
    if (kind === 'needs-owner') return { code: 'SIGN_IN', detail: err.slice(0, 300) };
    if (kind === 'blocked-by-site') return { code: 'BLOCKED', detail: err.slice(0, 300) };
    if (/could not get to the statements|ran out of steps|step limit|same PDF|not reached/i.test(err)) return { code: 'NOT_FOUND', detail: err.slice(0, 300) };
    return { code: 'ERROR', detail: err.slice(0, 300) || 'The fetch stopped without saying why.' };
  }
  if (i.filed.length) {
    const top = i.filed[0];
    if (top.pageSaved && top.pdfToCome) return { code: 'PAGE_ONLY', detail: 'Saved the bill’s page; the portal gives a PDF, which was not found.' };
    if (i.filed.some(f => f.identity === 'unsure')) return { code: 'MISREAD', detail: 'A bill came in whose charge and carried balance do not add up to the total it printed.' };
    return { code: 'GOT', detail: `${i.filed.length} bill${i.filed.length === 1 ? '' : 's'} in.` };
  }
  if (i.agentSaid === 'not_listed') return { code: 'NOT_FOUND', detail: 'The portal does not list this account under its login.' };
  if (i.agentSaid === 'not_checked') return { code: 'NOT_FOUND', detail: 'The run did not get to this account.' };
  if (i.newest?.pageSaved && i.newest.pdfToCome && i.now.getTime() - i.newest.statementDate.getTime() > 10 * DAY) {
    return { code: 'PAGE_ONLY', detail: 'The newest bill on file is still the portal’s page; its PDF was not found.' };
  }
  if (i.expectedOn && i.now.getTime() > i.expectedOn.getTime() + MISSING_AFTER_DAYS * DAY
    && (!i.newest || i.newest.statementDate.getTime() < i.expectedOn.getTime() - MISSING_AFTER_DAYS * DAY)) {
    const late = Math.round((i.now.getTime() - i.expectedOn.getTime()) / DAY);
    return { code: 'MISSING', detail: `Nothing new found, though its bill was due to be out ${late} days ago.` };
  }
  return { code: 'NOTHING_DUE', detail: 'Nothing new; the next bill is not due yet.' };
}
