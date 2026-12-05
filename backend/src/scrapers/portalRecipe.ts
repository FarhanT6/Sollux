/**
 * Portal recipes: the clicks that took the portal agent from a provider's
 * sign-in page to its statements, kept so the next run replays them in the
 * browser without asking Claude. Claude is then only needed at the end —
 * to pick out the statements that are new — or when the site has changed
 * and a step no longer matches, where it carries on from wherever the
 * replay stopped and the recipe is re-recorded.
 *
 * Elements are found again by what a person sees (tag, label, link), not by
 * position, so a page that moves things around still matches. Nothing
 * secret is stored: logins are a fill_login step that names the fields, and
 * the username and password are typed from the account at replay time.
 *
 * A recipe with nothing specific to one account (no typed text, no account
 * numbers in what it clicks) is kept per provider site, so everyone on that
 * provider gets it; otherwise it is kept per account.
 */
import type { Page, Locator, Frame } from 'playwright';
import { db } from '../config/db';

export interface Target { tag: string; label: string; href?: string; type?: string; name?: string }
export type RecipeStep =
  | { tool: 'click'; target: Target }
  | { tool: 'type'; target: Target; text: string }
  | { tool: 'select'; target: Target; label: string }
  | { tool: 'fill_login'; user?: Target; pass?: Target }
  | { tool: 'press'; key: string }
  | { tool: 'goto'; url: string }
  /** The click that gave the statement PDF, kept at the end of the route (lib/fetchRoute.ts): not replayed as a click — the agent downloads with it. */
  | { tool: 'download'; target: Target };

const INTERACTIVE = 'a,button,input,select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[onclick]';

// Which frame each element numbered by describe() is in: a sign-in form in
// an embedded frame is not reachable from the page's own locator.
const refFrames = new WeakMap<Page, Map<number, Frame>>();
export function setRefFrames(page: Page, refs: Map<number, Frame>): void { refFrames.set(page, refs); }
/** Element [ref], found in its own frame; Playwright's CSS locators see inside open shadow DOM. */
export function refLocator(page: Page, ref: number): Locator {
  const frame = refFrames.get(page)?.get(Number(ref)) ?? page.mainFrame();
  return frame.locator(`[data-sref="${Number(ref)}"]`).first();
}

/** What element [ref] (as numbered by describe()) looks like to a person. */
export async function targetOf(page: Page, ref: number): Promise<Target | null> {
  return refLocator(page, ref).evaluate((el) => {
    const inp = el as HTMLInputElement;
    const label = (el.getAttribute('aria-label') || (inp.labels && inp.labels[0]?.innerText) || inp.placeholder || el.getAttribute('title') || (el as HTMLElement).innerText || inp.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const href = el.tagName === 'A' ? (el as HTMLAnchorElement).getAttribute('href') || undefined : undefined;
    return { tag: el.tagName.toLowerCase(), label, href: href?.slice(0, 300), type: el.tagName === 'INPUT' ? inp.type || 'text' : undefined, name: inp.name || undefined };
  }).catch(() => null);
}

/** The element on the page now that matches a recorded target, waiting a little for it to render. */
export async function findTarget(page: Page, t: Target, waitMs = 8000): Promise<Locator | null> { return find(page, t, waitMs); }
async function find(page: Page, t: Target, waitMs = 8000): Promise<Locator | null> {
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    // Every frame, and inside web components (shadow DOM), as describe() reads them.
    for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const hit = await frame.evaluate(({ t, sel }) => {
      // No named helper functions in here: the page runs this as plain source,
      // and a dev build's name-keeping wrapper (__name) does not exist there.
      const roots: (Document | ShadowRoot)[] = [document];
      for (let k = 0; k < roots.length; k++) {
        roots[k].querySelectorAll('[data-rref]').forEach(el => el.removeAttribute('data-rref'));
        for (const el of Array.from(roots[k].querySelectorAll('*'))) if (el.shadowRoot) roots.push(el.shadowRoot);
      }
      const candidates: Element[] = [];
      for (const root of roots) candidates.push(...Array.from(root.querySelectorAll(sel)));
      let wantPath = '';
      try { wantPath = t.href ? new URL(t.href, location.href).pathname : ''; } catch { /* not a URL */ }
      let best: Element | null = null, bestScore = 0;
      for (const el of candidates) {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || getComputedStyle(el as HTMLElement).visibility === 'hidden') continue;
        if (el.tagName.toLowerCase() !== t.tag) continue;
        const inp = el as HTMLInputElement;
        const label = (el.getAttribute('aria-label') || (inp.labels && inp.labels[0]?.innerText) || inp.placeholder || el.getAttribute('title') || (el as HTMLElement).innerText || inp.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        let score = 0;
        if (t.label && label === t.label) score += 4;
        if (wantPath && el.tagName === 'A') {
          let path = '';
          try { path = new URL(el.getAttribute('href') || '', location.href).pathname; } catch { /* not a URL */ }
          if (path === wantPath) score += 3;
        }
        if (t.name && inp.name === t.name) score += 3;
        if (t.type && (inp.type || 'text') === t.type) score += 1;
        // Its label, its link or its field name must match; the type alone is not enough.
        if (score >= 3 && score > bestScore) { best = el; bestScore = score; }
      }
      if (!best) return false;
      best.setAttribute('data-rref', '1');
      return true;
    }, { t, sel: INTERACTIVE }).catch(() => false);
    if (hit) return frame.locator('[data-rref="1"]').first();
    }
    await page.waitForTimeout(500);
  }
  return null;
}

const settle = (page: Page) => page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});

/**
 * Replay a recipe. Returns how many steps went through; fewer than the
 * recipe has means the site changed at that step, and the agent takes over
 * from there.
 */
const pause = (min: number, max: number) => new Promise(r => setTimeout(r, min + Math.random() * (max - min)));
/**
 * Type into a field the way a person does: click into it, then one key at a
 * time at an uneven pace. Bot checks (Akamai on Nationwide, SDG&E, T-Mobile)
 * score how a login was entered; a field filled in one instant with no
 * keystrokes reads as a bot, and Nationwide answered "Access Denied" straight
 * after the submit. Falls back to filling when the field ends up different
 * (a masked or formatted input).
 */
export async function typeLikeAPerson(page: Page, field: Locator, text: string): Promise<void> {
  await field.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
  await field.click({ timeout: 10000 });
  await field.fill('').catch(() => {});
  await field.focus().catch(() => {});
  await pause(150, 400);
  // Keys go to whatever has focus: only type them when it is this field (a click
  // that landed on a label or overlay left the focus in the box before, and the
  // keys went there). Otherwise the field is filled directly.
  const focused = await field.evaluate(el => el === document.activeElement).catch(() => false);
  if (!focused) { await field.fill(text); await pause(250, 600); return; }
  for (const ch of text) {
    await page.keyboard.type(ch);
    await pause(45, 140);
  }
  const got = await field.inputValue().catch(() => text);
  if (got !== text) await field.fill(text);
  await pause(250, 600);
}
/** Move to a button and click it, with a moment's hesitation first. */
export async function clickLikeAPerson(page: Page, target: Locator): Promise<void> {
  const box = await target.boundingBox().catch(() => null);
  if (box) await page.mouse.move(box.x + box.width * (0.3 + Math.random() * 0.4), box.y + box.height * (0.3 + Math.random() * 0.4), { steps: 8 + Math.floor(Math.random() * 8) }).catch(() => {});
  await pause(300, 900);
  await target.click({ timeout: 10000 });
}

/**
 * The sign-in boxes found by code, not chosen by Claude: the visible password
 * box (a password input, or one named or labelled as the password), and the
 * visible text / email box before it in the same form (one named or labelled
 * user, login, email or ID first). Marked with data-sollux-login so they can
 * be filled by locator. Claude's refs pointed the password at the username
 * box again and again on one portal; this does not ask it.
 */
export async function findLoginBoxes(page: Page, wantPassword: boolean): Promise<{ user: Locator | null; pass: Locator | null }> {
  for (const frame of page.frames()) {
    const found = await frame.evaluate(`(function (wantPassword) {
      function visible(el) { var r = el.getBoundingClientRect(); var cs = getComputedStyle(el); return r.width > 2 && r.height > 2 && cs.visibility !== 'hidden' && cs.display !== 'none' && !el.disabled && !el.readOnly; }
      function words(el) {
        var lab = (el.labels && el.labels[0] && el.labels[0].innerText) || '';
        return [el.name, el.id, el.getAttribute('autocomplete'), el.getAttribute('aria-label'), el.placeholder, lab].join(' ').toLowerCase();
      }
      Array.prototype.forEach.call(document.querySelectorAll('[data-sollux-login]'), function (e) { e.removeAttribute('data-sollux-login'); });
      var inputs = Array.prototype.filter.call(document.querySelectorAll('input'), visible);
      var pass = inputs.filter(function (e) { return (e.type || '').toLowerCase() === 'password'; })[0]
        || inputs.filter(function (e) { return /pass|pwd|pin\b/.test(words(e)) && !/user|email|login/.test(words(e)); })[0] || null;
      if (wantPassword && !pass) return null;
      var textual = inputs.filter(function (e) { var t = (e.type || 'text').toLowerCase(); return (t === 'text' || t === 'email' || t === 'tel' || t === '') && e !== pass; });
      if (pass) {
        var form = pass.form;
        textual = textual.filter(function (e) { return (form ? e.form === form : true) && (e.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING); });
      }
      var named = textual.filter(function (e) { return /user|login|email|e-mail|account|member|\bid\b/.test(words(e)) && !/search|zip|code|captcha/.test(words(e)); });
      var user = named[named.length - 1] || textual[textual.length - 1] || null;
      if (user) user.setAttribute('data-sollux-login', 'user');
      if (pass) pass.setAttribute('data-sollux-login', 'pass');
      return { user: !!user, pass: !!pass };
    })(${JSON.stringify(wantPassword)})`).catch(() => null) as { user: boolean; pass: boolean } | null;
    if (found && (found.pass || (!wantPassword && found.user))) {
      return {
        user: found.user ? frame.locator('[data-sollux-login="user"]').first() : null,
        pass: found.pass ? frame.locator('[data-sollux-login="pass"]').first() : null,
      };
    }
  }
  return { user: null, pass: null };
}

/**
 * Put a value in a box the way a person does — a click, then key by key with
 * pauses (typeLikeAPerson) — and check it is there; once more if the page
 * wiped it. Filling a box in one go is what a bot does, and sites behind bot
 * protection (Nationwide's) answered it with Access Denied.
 */
export async function putInBox(page: Page, box: Locator, value: string, secret: boolean): Promise<boolean> {
  const ok = async () => { const v = await box.inputValue().catch(() => ''); return secret ? v.length === value.length : v === value; };
  for (let attempt = 0; attempt < 2; attempt++) {
    await typeLikeAPerson(page, box, value).catch(() => {});
    if (await ok()) return true;
  }
  return false;
}

export async function replay(page: Page, steps: RecipeStep[], login: { username: string; password: string }, allowedHost: (host: string) => boolean): Promise<number> {
  let done = 0;
  for (const s of steps) {
    try {
      if (s.tool === 'download') break; // the end of the route: the agent downloads with it
      if (s.tool === 'goto') {
        const url = new URL(s.url);
        if (url.protocol !== 'https:' || !allowedHost(url.hostname)) break;
        await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
      } else if (s.tool === 'press') {
        await page.keyboard.press(s.key); await settle(page);
      } else if (s.tool === 'fill_login') {
        // The boxes are found on the page now (findLoginBoxes), not from the recording: a
        // recording made when the password was aimed at the username box replayed that
        // mistake on every run, typing the password into the username field.
        // A username-only page (the password comes on the next one).
        if (!s.pass) {
          const user = (await findLoginBoxes(page, false)).user;
          if (!user) { if (await page.locator('input[type=password]').count() === 0 && !(await page.locator('input[type=email]').count())) { done++; continue; } break; }
          if (!(await putInBox(page, user, login.username, false))) break;
          done++;
          continue;
        }
        const boxes = await findLoginBoxes(page, true);
        // Already signed in (the browser kept the session): skip the login.
        if (!boxes.pass) { if (await page.locator('input[type=password]').count() === 0) { done++; continue; } break; }
        if (s.user && boxes.user && !(await putInBox(page, boxes.user, login.username, false))) break;
        if (!(await putInBox(page, boxes.pass, login.password, true))) break;
      } else {
        const el = await find(page, s.target);
        if (!el) {
          // A step on the sign-in form that is not there because the session is still signed in.
          if (await page.locator('input[type=password]').count() === 0 && /sign ?in|log ?in|submit|continue/i.test(s.target.label)) { done++; continue; }
          break;
        }
        if (s.tool === 'click') { await clickLikeAPerson(page, el); await settle(page); }
        else if (s.tool === 'type') await el.fill(s.text);
        else await el.selectOption({ label: s.label });
      }
      done++;
    } catch {
      break;
    }
  }
  return done;
}

/** Specific to one account: anything typed, or an account number in what was clicked. */
function accountSpecific(steps: RecipeStep[]): boolean {
  const digits = /\d{4,}/;
  return steps.some(s => s.tool === 'type' || ('target' in s && (digits.test(s.target.label) || digits.test(s.target.href ?? ''))));
}

/**
 * Payment platforms that host many billers on one site (InvoiceCloud serves
 * City of Imperial and City of Oceanside alike): a route through one biller's
 * pages is not a route through another's, so these are never shared per site.
 */
const SHARED_PLATFORMS = /(^|\.)(invoicecloud\.com|paymentus\.com|doxo\.com|xpressbillpay\.com|municipalonlinepayments\.com|papergov\.com|govpaynow\.com|nexbillpay\.com|billerpayments\.com|smartbill\.com)$/i;

/**
 * The saved route for an account, or for its site. A route recorded on another
 * site (the account's website was changed since) is never replayed: it would
 * lead back to the old sign-in.
 */
export async function loadRecipe(accountId: string, host: string, opts: { ownOnly?: boolean } = {}): Promise<{ key: string; steps: RecipeStep[] } | null> {
  const own = await db.portalRecipe.findUnique({ where: { key: `acct:${accountId}` } });
  const r = (own?.host === host ? own : null)
    ?? (SHARED_PLATFORMS.test(host) || opts.ownOnly ? null : await db.portalRecipe.findUnique({ where: { key: `host:${host}` } }));
  return r ? { key: r.key, steps: r.steps as unknown as RecipeStep[] } : null;
}

/**
 * Keep the steps of a run that reached the statements. `ownOnly`: a second login on a site
 * (services/connectorLogins.ts) keeps its route to itself — the site's shared route is the other
 * login's, and is neither replayed for it nor replaced by its steps.
 */
export async function saveRecipe(accountId: string, host: string, steps: RecipeStep[], opts: { ownOnly?: boolean } = {}): Promise<void> {
  if (!steps.length) return;
  const key = opts.ownOnly || accountSpecific(steps) || SHARED_PLATFORMS.test(host) ? `acct:${accountId}` : `host:${host}`;
  await db.portalRecipe.upsert({
    where: { key },
    create: { key, host, steps: steps as any, successes: 1 },
    update: { host, steps: steps as any, successes: { increment: 1 }, failures: 0 },
  }).catch(err => console.warn('[PortalRecipe] could not save:', err instanceof Error ? err.message : err));
}

export async function recipeWorked(key: string, worked: boolean): Promise<void> {
  await db.portalRecipe.update({ where: { key }, data: worked ? { successes: { increment: 1 } } : { failures: { increment: 1 } } }).catch(() => {});
}
