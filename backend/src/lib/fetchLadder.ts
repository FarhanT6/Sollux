/**
 * How an account's bills come in, and what to fall back on when that stops working — so one failure is
 * never a dead end. Each account works down the same list:
 *
 *   COMPUTER  the provider's website in the owner's own Chrome (the connector): real home internet, which
 *             sites that refuse servers let in
 *   CLOUD     the website in Sollux's own browser
 *   EMAIL     the provider's bill email (most attach the PDF once paperless / e-bill is on), read from the
 *             inbox the owner connected
 *   UPLOAD    the owner adds the PDF, asked once, only when nothing else brought a bill that is due
 *
 * Where the account is now, whether that works, and the one thing only the owner can do when it does not
 * (a password, the connector, paperless, an upload) — with Sollux's own failures (a portal it could not
 * find the statement on, a page instead of a PDF) left to Sollux, not put to the owner. Pure: the facts
 * come from services/fetchLadder.ts.
 */
import type { FetchCode } from './fetchOutcome';

export type Rung = 'COMPUTER' | 'CLOUD' | 'EMAIL' | 'UPLOAD';
export type StepState = 'works' | 'failing' | 'not-set-up' | 'not-tried';
export type OwnerAction = 'password' | 'computer' | 'paperless' | 'connect-email' | 'upload' | 'code' | 'turn-on';

export const RUNG_LABEL: Record<Rung, string> = { COMPUTER: 'Your computer', CLOUD: 'Sollux’s browser', EMAIL: 'Bill email', UPLOAD: 'You upload it' };

export interface LadderInput {
  provider: string;
  /** Sollux can fetch it from the website (a saved login or a lookup page) and fetching is on. */
  fetchable: boolean;
  /** Latest first, cancelled runs left out. */
  outcomes: { code: FetchCode; via: string | null; at: Date }[];
  connector: { setUp: boolean; online: boolean };
  email: { connected: boolean; billsByEmail: number };
  uploads: number;
  /** The bill due and not on file for this long, in days (0 when nothing is overdue). */
  overdueDays: number;
  /** Its website asks for a code only the owner can give (utility_accounts.codeFrom OWNER): not fetched at night. */
  ownerCode?: boolean;
  /** A website login is saved but fetching is turned off for the account: not "no website login". */
  fetchOff?: boolean;
}
export interface Ladder {
  rung: Rung;
  healthy: boolean;
  why: string;
  action: { kind: OwnerAction; text: string } | null;
  steps: { rung: Rung; state: StepState }[];
}

const OK: FetchCode[] = ['GOT', 'NOTHING_DUE'];

export function ladderFor(i: LadderInput): Ladder {
  const latest = i.outcomes[0] ?? null;
  const viaState = (via: string): StepState => {
    const runs = i.outcomes.filter(o => o.via === via);
    if (!runs.length) return 'not-tried';
    return OK.includes(runs[0].code) ? 'works' : 'failing';
  };
  const steps: Ladder['steps'] = [
    { rung: 'COMPUTER', state: !i.connector.setUp ? 'not-set-up' : viaState('COMPUTER') },
    { rung: 'CLOUD', state: viaState('CLOUD') },
    { rung: 'EMAIL', state: i.email.billsByEmail > 0 ? 'works' : i.email.connected ? 'not-tried' : 'not-set-up' },
    { rung: 'UPLOAD', state: i.uploads > 0 ? 'works' : 'not-tried' },
  ];
  const emailWorks = i.email.billsByEmail > 0;
  const paperless = (why: string): Ladder['action'] => i.email.connected
    ? { kind: 'paperless', text: `${why} Turn on paperless (e-bill) at ${i.provider} with the email address connected to Sollux, so each bill arrives with its PDF.` }
    : { kind: 'connect-email', text: `${why} Connect the inbox ${i.provider}'s bills go to (Settings → Email), so they come in by email.` };
  const upload = (why: string): Ladder['action'] => ({ kind: 'upload', text: `${why} Upload ${i.provider}'s latest bill (Add) — Sollux could not get it by itself.` });

  // Not fetched from the website at all: email, else uploads.
  // Waste Management read "No website login and no bill emails" with its login saved: fetching was off.
  if (i.fetchOff) {
    const why = 'Its website login is saved, but fetching is turned off for this account.';
    return { rung: emailWorks ? 'EMAIL' : 'UPLOAD', healthy: false, why, action: { kind: 'turn-on', text: `${why} Turn it on (Fetching is off → Turn on, on the account page) and Sollux fetches its bills again.` }, steps };
  }
  if (!i.fetchable) {
    if (emailWorks) return { rung: 'EMAIL', healthy: true, why: 'Its bills come by email.', action: null, steps };
    if (i.overdueDays > 10) return { rung: 'UPLOAD', healthy: false, why: 'No website login and no bill emails: the bill that is due has not come in.', action: upload(`No website login and no bill emails, and the bill due ${i.overdueDays} days ago has not come in.`), steps };
    return { rung: i.uploads ? 'UPLOAD' : 'EMAIL', healthy: true, why: i.uploads ? 'Its bills are added by hand.' : 'No website login: its bills come by email or upload.', action: null, steps };
  }
  // A code only the owner can give: fetched when they press Fetch now, never at night; put to them once the
  // bill is due. A rejected password still comes first.
  if (i.ownerCode && latest?.code !== 'SIGN_IN') {
    const rung: Rung = i.connector.setUp ? 'COMPUTER' : 'CLOUD';
    if (i.overdueDays > 0) return { rung, healthy: false, why: 'Its website asks for a code only you can give, so it is not fetched at night — and its bill is due.', action: { kind: 'code', text: `${i.provider}'s bill is due, and its website asks for a code only you can give: press Fetch now and type the code when asked.` }, steps };
    return { rung, healthy: true, why: 'Its website asks for a code only you can give: fetched when you press Fetch now, not at night.', action: null, steps };
  }
  if (!latest) return { rung: i.connector.online ? 'COMPUTER' : 'CLOUD', healthy: true, why: 'Not fetched yet.', action: null, steps };
  if (OK.includes(latest.code)) {
    const rung: Rung = latest.via === 'COMPUTER' ? 'COMPUTER' : 'CLOUD';
    return { rung, healthy: true, why: latest.code === 'GOT' ? `The last fetch got its bill (${RUNG_LABEL[rung].toLowerCase()}).` : 'The last fetch found nothing new; the next bill is not due yet.', action: null, steps };
  }
  // The website is failing. The owner's part first, then the next way in.
  const failing = i.outcomes.findIndex(o => OK.includes(o.code));
  const streak = failing < 0 ? i.outcomes.length : failing;
  if (latest.code === 'SIGN_IN') return { rung: 'CLOUD', healthy: false, why: 'The website rejected the saved login.', action: { kind: 'password', text: `Update ${i.provider}'s login: the website rejected it.` }, steps };
  if (latest.code === 'BLOCKED') {
    if (!i.connector.online && !steps.some(s => s.rung === 'COMPUTER' && s.state === 'failing')) {
      return { rung: 'CLOUD', healthy: false, why: 'The website turns Sollux’s browser away.', action: { kind: 'computer', text: `${i.provider} turns Sollux's browser away: turn on Fetch from your computer (Settings → AI usage) and leave it running.` }, steps };
    }
    if (emailWorks) return { rung: 'EMAIL', healthy: true, why: 'The website blocks automated sign-in even on your computer; its bills come by email.', action: null, steps };
    return { rung: 'EMAIL', healthy: false, why: 'The website blocks automated sign-in even on your computer.', action: paperless(`${i.provider}'s website blocks automated sign-in.`), steps };
  }
  // Sollux's own failure (statements not found, a page instead of the PDF, misread, missing): Sollux works
  // on it; after two runs in a row, the next way in, so the bills keep coming meanwhile.
  if (streak < 2) return { rung: latest.via === 'COMPUTER' ? 'COMPUTER' : 'CLOUD', healthy: false, why: 'The last fetch did not get the bill; Sollux tries again and reports it.', action: null, steps };
  if (emailWorks) return { rung: 'EMAIL', healthy: true, why: 'The website keeps failing; its bills come by email meanwhile.', action: null, steps };
  if (i.overdueDays > 10) return { rung: 'UPLOAD', healthy: false, why: `The website has failed ${streak} times and the bill is ${i.overdueDays} days overdue.`, action: i.email.connected ? upload(`${i.provider}'s website has failed ${streak} times and the bill is ${i.overdueDays} days overdue.`) : paperless(`${i.provider}'s website has failed ${streak} times.`), steps };
  return { rung: 'EMAIL', healthy: false, why: `The website has failed ${streak} times.`, action: paperless(`${i.provider}'s website has failed ${streak} times; Sollux keeps working on it.`), steps };
}
