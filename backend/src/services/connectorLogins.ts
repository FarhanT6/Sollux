/**
 * Two logins on one website, one Chrome on the owner's computer.
 *
 * The connector's Chrome (services/connector.ts) keeps one sign-in per website in its own window: the
 * portal agent uses that window so the site's trusted-device cookie and its standing with the owner's
 * home internet carry over from run to run. An owner with a second login on the same site (SDG&E: one
 * login for most properties, another for one property's meters) was sent into that same window — still
 * signed in as the first login. The saved route skipped the sign-in, the agent landed in the first
 * login's accounts and the second login's were "not listed", or the run waited out its time and fell
 * back to Sollux's browser, which SDG&E refuses.
 *
 * Every login that fetches in that window now keeps doing so, untouched. A login that is not working
 * there while another login on the same site is runs in a window of its own in the same Chrome (a
 * separate browser context: its own cookies, closed after the run), with its own sign-in kept in
 * Sollux between runs (portal_sessions, marked `own`) and its own saved route (never the site's shared
 * one) — and stays there. Which logins are which is kept in `app_settings`
 * `connector-logins:<userId>:<site>` as hashes of the usernames, never the usernames themselves.
 */
import * as crypto from 'crypto';
import { db } from '../config/db';
import { decrypt } from '../crypto/encrypt';
import { websiteFor } from '../lib/providerDirectory';

const rootOf = (host: string) => host.split('.').slice(-2).join('.');
const settingKey = (userId: string, site: string) => `connector-logins:${userId}:${site}`;

/** A login on a site, by its username — hashed, so nothing readable is stored. */
export const loginKey = (site: string, username: string) =>
  crypto.createHash('sha256').update(`${site}\n${username.trim().toLowerCase()}`).digest('hex').slice(0, 32);

/** The logins on a site that use the connector's window, and those that run in their own. */
interface Kept { window: string[]; own: string[] }

/**
 * Which window a login takes, from what is kept and how its accounts stand (pure, for tests):
 * a login kept in either list stays there; else one working now (an account whose last fetch
 * succeeded) takes the shared window as it does today; else one that is not working while another
 * login on the site is gets its own. `keep`: the answer is settled and kept — not when no login on
 * the site works yet (the computer asleep for a night), which leaves the question open.
 */
export function windowFor(mine: string, logins: { key: string; working: boolean }[], kept: Kept): { where: 'shared' | 'own'; keep: boolean } {
  if (kept.own.includes(mine)) return { where: 'own', keep: false };
  if (kept.window.includes(mine)) return { where: 'shared', keep: false };
  if (logins.some(l => l.key === mine && l.working)) return { where: 'shared', keep: true };
  const othersWork = logins.some(l => l.key !== mine && l.working) || kept.window.some(k => k !== mine);
  return othersWork ? { where: 'own', keep: true } : { where: 'shared', keep: false };
}

/**
 * Whether this login runs in a window of its own on the owner's computer. A site with one login is
 * never kept apart, and nothing is written for it.
 */
export async function runsInOwnWindow(userId: string, site: string, username: string): Promise<boolean> {
  if (!username.trim()) return false;
  const mine = loginKey(site, username);
  const accounts = await db.utilityAccount.findMany({
    where: { property: { userId }, usernameEnc: { not: null } },
    select: { providerName: true, providerSlug: true, loginUrl: true, usernameEnc: true, lastSyncStatus: true },
  });
  const byKey = new Map<string, boolean>();
  for (const a of accounts) {
    let host = '';
    try { host = rootOf(new URL(websiteFor(a)?.url ?? '').hostname); } catch { continue; }
    if (host !== site) continue;
    let user = '';
    try { user = decrypt(a.usernameEnc!); } catch { continue; }
    const key = loginKey(site, user);
    byKey.set(key, (byKey.get(key) ?? false) || a.lastSyncStatus === 'SUCCESS');
  }
  if (![...byKey.keys()].some(k => k !== mine)) return false;
  const row = await db.appSetting.findUnique({ where: { key: settingKey(userId, site) } }).catch(() => null);
  let kept: Kept = { window: [], own: [] };
  try { if (row) { const v = JSON.parse(row.value); kept = { window: Array.isArray(v.window) ? v.window : [], own: Array.isArray(v.own) ? v.own : [] }; } } catch { /* start again */ }
  const logins = [...byKey].map(([key, working]) => ({ key, working }));
  const { where, keep } = windowFor(mine, logins, kept);
  // Kept from now on, so a login that later fails for a night (the computer asleep) does not change windows.
  if (keep) {
    (where === 'own' ? kept.own : kept.window).push(mine);
    const value = JSON.stringify(kept);
    await db.appSetting.upsert({ where: { key: settingKey(userId, site) }, create: { key: settingKey(userId, site), value }, update: { value } }).catch(() => {});
  }
  return where === 'own';
}
