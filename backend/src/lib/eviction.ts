/**
 * An eviction's steps, in the order an unlawful detainer usually goes: the notice served and left uncured, the
 * complaint filed and served, the tenant's answer (or none), the trial, the judgment, the writ, the lockout that gives
 * possession back, and the money judgment collected. Each is a legal event on the eviction's legal matter, done on a
 * date (a trial can be set ahead). Pure, so the order and what comes next are tested without a database; the page
 * gets each step's label and hint with the eviction (services/evictions.ts). Dates and deadlines are the owner's (or
 * their attorney's) to enter — Sollux does not work out court deadlines.
 */

export const EVICTION_STEPS = [
  { key: 'NOTICE', label: 'Notice served', eventType: 'NOTICE', hint: 'The 3-day notice to pay rent or quit (or another notice to quit), and how it was served.' },
  { key: 'NOTICE_EXPIRED', label: 'Notice ran out, not cured', eventType: 'NOTICE', hint: 'The notice period ended without the rent paid or the tenant gone.' },
  { key: 'FILED', label: 'Unlawful detainer filed', eventType: 'FILING', hint: 'The complaint filed with the court: the court and case number.' },
  { key: 'SERVED', label: 'Summons and complaint served', eventType: 'SERVICE', hint: 'Who served them and how (personal, substituted, posted and mailed).' },
  { key: 'ANSWER', label: 'Tenant answered, or did not (default)', eventType: 'MOTION', hint: 'An answer filed sets a trial; none lets you ask for a default judgment.' },
  { key: 'HEARING', label: 'Trial or hearing', eventType: 'HEARING', hint: 'The date set, and what happened.' },
  { key: 'JUDGMENT', label: 'Judgment for possession', eventType: 'JUDGMENT', hint: 'Possession, and any money judgment (rent, damages, costs).' },
  { key: 'WRIT', label: 'Writ of possession issued', eventType: 'OTHER', hint: 'The writ taken to the sheriff for a lockout date.' },
  { key: 'LOCKOUT', label: 'Lockout — possession back', eventType: 'LOCKOUT', hint: 'The sheriff\'s lockout or the day the tenant left: the tenant is marked evicted and the lease ends.' },
  { key: 'COLLECTED', label: 'Money judgment collected', eventType: 'SETTLEMENT', hint: 'What was recovered of the money judgment, if any.' },
] as const;
export type EvictionStep = (typeof EVICTION_STEPS)[number]['key'];
export const EVICTION_STEP_KEYS = EVICTION_STEPS.map(s => s.key) as unknown as [EvictionStep, ...EvictionStep[]];
export const stepLabel = (k: string) => EVICTION_STEPS.find(s => s.key === k)?.label ?? k;

/** Matter types that are an eviction (the Legal page offers "Eviction" and "Unlawful detainer"; older ones say EVICTION). */
export const isEvictionType = (t: string | null | undefined) => /^(eviction|unlawful detainer|evict)/i.test(String(t ?? '').trim()) || String(t ?? '').toUpperCase() === 'EVICTION';

export interface StepEvent { step: string | null; date: string; isCompleted: boolean; notes?: string | null; outcome?: string | null }

/** The step an event entered on the Legal page (no step of its own) is, by its kind. */
const STEP_OF_TYPE: Record<string, EvictionStep> = { NOTICE: 'NOTICE', FILING: 'FILED', SERVICE: 'SERVED', HEARING: 'HEARING', JUDGMENT: 'JUDGMENT', LOCKOUT: 'LOCKOUT' };

/**
 * A case started on the Legal page, or kept there before eviction steps, has events with no step: each takes the step
 * its kind is (the first notice; the latest hearing, a trial put off; one event per step), where no event already is
 * that step. The case's own filed date and next hearing stand for those steps when no event does. Steps already set
 * are left as they are.
 */
export function withSteps<E extends { step: string | null; eventType: string; date: string; isCompleted: boolean }>(
  events: E[], matter: { filedDate?: string | null; nextHearingDate?: string | null } = {},
): (E | StepEvent)[] {
  const taken = new Set(events.map(e => e.step).filter(Boolean) as string[]);
  const out: (E | StepEvent)[] = events.map(e => e);
  const byDate = [...events.keys()].sort((a, b) => events[a].date.localeCompare(events[b].date));
  for (const key of Object.values(STEP_OF_TYPE)) {
    if (taken.has(key)) continue;
    const ofKind = byDate.filter(i => !events[i].step && STEP_OF_TYPE[events[i].eventType] === key);
    if (!ofKind.length) continue;
    const i = key === 'HEARING' ? ofKind[ofKind.length - 1] : ofKind[0];
    out[i] = { ...events[i], step: key };
    taken.add(key);
  }
  if (!taken.has('FILED') && matter.filedDate) out.push({ step: 'FILED', date: matter.filedDate, isCompleted: true });
  if (!taken.has('HEARING') && matter.nextHearingDate) out.push({ step: 'HEARING', date: matter.nextHearingDate, isCompleted: false });
  return out;
}

/** Each step with its date, whether it is done or set ahead, and the next one to do. */
export function evictionProgress(events: StepEvent[], today: string) {
  const byStep = new Map(events.filter(e => e.step).map(e => [e.step!, e]));
  const steps = EVICTION_STEPS.map(s => {
    const e = byStep.get(s.key);
    const done = !!e && e.isCompleted && e.date <= today;
    return { key: s.key, label: s.label, hint: s.hint, date: e?.date ?? null, done, scheduled: !!e && !done, notes: e?.notes ?? null, outcome: e?.outcome ?? null };
  });
  // The furthest step done; the next is the first not done after it (COLLECTED only once there is a judgment).
  let lastDone = -1;
  steps.forEach((s, i) => { if (s.done) lastDone = i; });
  const next = steps.slice(lastDone + 1).find(s => !s.done && (s.key !== 'COLLECTED' || steps.find(x => x.key === 'JUDGMENT')?.done)) ?? null;
  const evicted = steps.find(s => s.key === 'LOCKOUT')?.done ?? false;
  return { steps, lastDone: lastDone >= 0 ? steps[lastDone].key : null, next: next?.key ?? null, evicted };
}

/** The legal matter's status that the furthest step done means. */
export function statusForStep(step: string | null, hearingAhead: boolean, owedOnJudgment: number): string {
  switch (step) {
    case null: case 'NOTICE': case 'NOTICE_EXPIRED': return hearingAhead ? 'AWAITING_HEARING' : 'PENDING_FILING';
    case 'FILED': case 'SERVED': case 'ANSWER': return hearingAhead ? 'AWAITING_HEARING' : 'FILED';
    case 'HEARING': case 'JUDGMENT': case 'WRIT': return 'JUDGMENT';
    case 'LOCKOUT': return owedOnJudgment > 0.005 ? 'COLLECTIONS' : 'CLOSED';
    case 'COLLECTED': return owedOnJudgment > 0.005 ? 'COLLECTIONS' : 'CLOSED';
    default: return 'OPEN';
  }
}
