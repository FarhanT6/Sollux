/**
 * The portal agent: logs into a provider's website that has no hand-written
 * scraper, finds the billing history, and downloads the statements Sollux
 * does not have yet — Claude driving a real browser through a small set of
 * tools.
 *
 * What the model never sees: the password or username (the fill_login tool
 * types them in the browser; page text is scrubbed of both), nor a
 * verification code (ask_owner_for_code pauses the run, the owner types the
 * code into Sollux, and type_code enters it). What it cannot do: leave the
 * portal's own sites, or submit anything but a login — there is no tool to
 * pay, change settings or send messages, and it is told to stop on
 * captchas.
 *
 * Downloaded statements go through the same filing as email and Drive
 * (documentIntake): filed on a confident match, staged for review otherwise.
 */
import { lookupFieldKind, lookupNumberParts } from '../lib/lookupFields';
import { accountGivesPdfs, NO_PDF_PORTALS } from '../services/pageSaved';
import { routeFor } from '../lib/portalRoutes';
import { vendorOf, type PortalVendor } from '../lib/portalVendors';
import { playbookFor, playbookNote, exploreBeforePage, type Playbook } from '../services/portalPlaybooks';
import Anthropic from '@anthropic-ai/sdk';
import * as crypto from 'crypto';
import { websiteFor, findProvider, isLookupPage, lookupStartFor } from '../lib/providerDirectory';
import * as fs from 'fs';
import { BrowserContext, Page, Download, Frame, Locator } from 'playwright';
import { launchPortalContext, isHttp2Reset } from './browser';
import { chromium, type Browser } from 'playwright';
import { connectorFor, filesUrlFor, CONNECTOR_VERSION } from '../services/connector';
import { runsInOwnWindow } from '../services/connectorLogins';
import { db } from '../config/db';
import { decrypt, encrypt } from '../crypto/encrypt';
import { PRIMARY_MODEL, paramsFor, meteredCreate } from '../ai/models';
import { costOf, withAiContext } from '../ai/meter';
import { findEmailedCode, findEmailedLink, mailMiss, type MailReport } from '../services/emailCode';
import { loadRecipe, saveRecipe, recipeWorked, replay, targetOf, refLocator, setRefFrames, findTarget, type RecipeStep, type Target, typeLikeAPerson, clickLikeAPerson, findLoginBoxes, putInBox } from './portalRecipe';
import { intakeBill, type ReviewItem, type IntakeResult } from '../services/documentIntake';
import { BaseScraperProvider } from './base';
import { cardIssuerSite, cardStartUrl } from '../lib/cardIssuerSites';
import { SESSION_ENDED_TEXT, SESSION_ENDED_URL, AUTH_STEP_URL, SITE_ERROR_TEXT } from '../lib/signInPages';
import { withoutDetours, cycleDaysOf, routeGotTheBill, pdfStillWanted } from '../lib/fetchRoute';
import { endingsOf, whichAccount, accountLine, withUniqueEndings, CHECK_DIGIT_SITES } from '../lib/siteAccount';

// A run that needs more than this is lost, not nearly done; each step resends
// the conversation (cached), so the last steps cost the most.
const MAX_STEPS = 20;
// A first visit (no saved route yet) has to find its way: sign-in, account
// picker, billing, statements. Prescott and Eternal Hills ran out at 20.
const MAX_STEPS_FIRST = 32;
// Signed in late (a detour through an error page, a long sign-in): at least this many steps after it to find
// the statements — Nelnet's run reached its dashboard at step 20 of 32 and ran out there — never past the
// absolute limit, and the run's cost cap still applies.
const STEPS_AFTER_SIGN_IN = 16;
const MAX_STEPS_ABSOLUTE = 48;
// Stop a run that has cost this much, whatever it is doing (dollars).
const RUN_MAX_USD = Number(process.env.PORTAL_RUN_MAX_USD) || 0.75;
const MAX_DOWNLOADS = 6;
const RUN_MS = 8 * 60 * 1000;
const CODE_WAIT_MS = 5 * 60 * 1000;

// Bot-protection cookies (Akamai, Imperva, PerimeterX, DataDome, Cloudflare):
// the site's score for this browser, not a sign-in. Once a site marks one as a
// bot it turns away every visit that sends it back — T-Mobile went from asking
// for a code to "Invalid request, access denied" on every run after its cookies
// were kept — so they are never kept between runs. Sign-in and trusted-device
// cookies are.
const BOT_COOKIE = /^(_abck|bm_[a-z]+|ak_bmsc|_px[a-z0-9_]*|incap_ses_\w*|visid_incap_\w*|nlbi_\w*|reese84|datadome|__cf_bm|cf_clearance)$/i;
// What a site says when it refuses the browser itself, whatever the password.
// The frames that hold a checkbox-style human check: Cloudflare Turnstile,
// reCAPTCHA's checkbox, hCaptcha's checkbox. The box itself sits in a closed
// frame the page reader cannot see into.
const CAPTCHA_FRAME = /challenges\.cloudflare\.com|(google\.com|recaptcha\.net)\/recaptcha\/(api2|enterprise)\/anchor|hcaptcha\.com\/.*checkbox/i;
const TURNED_AWAY = /access denied|invalid request|unable to process your request|request (was )?(rejected|blocked)|pardon our interruption|unusual (activity|traffic)|are you a robot|bot protection|akamai/i;
// Sites that turned the browser away, and when a scheduled fetch may try them
// again. Retrying a site that is refusing only makes it more suspicious and can
// lock the login: SDG&E was sent twelve sign-ins in five minutes.
const turnedAway = new Map<string, number>();
const TURNED_AWAY_MS = 6 * 3600_000;
/** Playwright's words when the browser went away under it (the owner's computer dropped, or Sollux's browser closed). */
const BROWSER_GONE = /has been closed|Target closed|browser has disconnected|Connection closed/i;
const clock = (t: number) => new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Los_Angeles' });

export interface PortalRun {
  ok: boolean; filed: number; review: number; applied: number; downloads: number; summary: string; error?: string; jobId?: string | null;
  /** Claude turns this run took, what they cost, and how many recorded steps were replayed without Claude. */
  aiSteps?: number; costUsd?: number; replayed?: number;
  /** Statements filed, by the account each one was filed to (several accounts on one login). */
  filedFor?: Record<string, number>;
  /** Each statement filed: to which account, its date and amount, and whether it was new to Sollux. */
  filedList?: { accountId: string; statementDate?: string; amount?: number | null; was?: 'new' | 'updated' | 'on-file' }[];
  /** What the agent reported for each account, by the last 4 of its number (several accounts on one login). */
  accountResults?: Record<string, string>;
  /** The same, by account id: two accounts on a login can share their last 4 (lib/fetchRoute.ts agentSaid). */
  resultsById?: Record<string, string>;
  /** The portal's software (lib/portalVendors.ts), where the run went, and the links it took (services/fetchOutcomes.ts). */
  vendor?: PortalVendor | null;
  host?: string | null;
  via?: 'COMPUTER' | 'CLOUD';
  /** Links clicked from signing in to the first statement PDF downloaded (null: none), and all links clicked after signing in. */
  route?: { toPdf: string[] | null; clicked: string[] };
  /** A real statement PDF came down in this run; a page was saved in place of one. */
  gotPdf?: boolean;
  savedPage?: boolean;
}

const TOOLS: Anthropic.Tool[] = [
  { name: 'tick_captcha', description: 'Tick the "Verify you are human" / "I\'m not a robot" checkbox on the page (Cloudflare, reCAPTCHA, hCaptcha) with a real mouse click. Call it before submitting a form that has one.', input_schema: { type: 'object', properties: {} } },
  { name: 'switch_tab', description: 'Work in another open browser tab: give its number from the "Open tabs" list under the page. A site may sign you in, or open the account, in a tab of its own.', input_schema: { type: 'object', properties: { tab: { type: 'number' } }, required: ['tab'] } },
  { name: 'look', description: 'Describe the current page: URL, title, visible text, and numbered interactive elements [n]. Every other action already returns the page as it is afterwards, so only call this at the start or if a page was still loading.', input_schema: { type: 'object', properties: {} } },
  { name: 'screenshot', description: 'A picture of the page, when the text description is not enough.', input_schema: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click element [n].', input_schema: { type: 'object', properties: { ref: { type: 'number' } }, required: ['ref'] } },
  { name: 'type', description: 'Type text into field [n] (not for passwords, usernames or codes). submit: press Enter afterwards.', input_schema: { type: 'object', properties: { ref: { type: 'number' }, text: { type: 'string' }, submit: { type: 'boolean' } }, required: ['ref', 'text'] } },
  { name: 'select', description: 'Choose an option in dropdown [n] by its visible label.', input_schema: { type: 'object', properties: { ref: { type: 'number' }, label: { type: 'string' } }, required: ['ref', 'label'] } },
  { name: 'fill_account_number', description: "Type the account's full number into field [ref] (you never see it) — for a portal's lookup without signing in (\"pay as guest\", \"view bill by account number\", InvoiceCloud's customer lookup). part: 'full' (default — also a policy number, typed with its spaces), or 'first'/'second' for a number printed in two parts (\"123456-654321\": customer number, then account number), or 'customer' for a separate \"Customer ID\" / \"Customer Number\" field, or 'name' for the name the bill is addressed to (\"Customer or Business Name\"), or 'zip' for a \"ZIP Code\" / \"Mailing ZIP Code\" field. submitRef: click it afterwards.", input_schema: { type: 'object', properties: { ref: { type: 'number' }, part: { type: 'string', enum: ['full', 'first', 'second', 'customer', 'name', 'zip'] }, submitRef: { type: 'number' } }, required: ['ref'] } },
  { name: 'fill_login', description: "Type the owner's username into [usernameRef] and password into [passwordRef] (you never see them), tick [rememberRef] if given, then click [submitRef]. A site that asks for the username first: give only usernameRef and submitRef, then call again with passwordRef on the next page.", input_schema: { type: 'object', properties: { usernameRef: { type: 'number' }, passwordRef: { type: 'number' }, rememberRef: { type: 'number' }, submitRef: { type: 'number' } } } },
  { name: 'press', description: 'Press a key (Enter, Tab, Escape).', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'goto', description: "Open a URL on the provider's own site.", input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'download_statement', description: 'Click element [n] that downloads or opens one statement PDF, and keep it. Give the statement date if shown.', input_schema: { type: 'object', properties: { ref: { type: 'number' }, statementDate: { type: 'string' }, account: { type: 'string', description: 'When several accounts were listed: the last 4 of the account whose statement this is (the one open now).' } }, required: ['ref'] } },
  { name: 'save_page_as_statement', description: "The portal has no statement PDFs, but the page now open shows the bill itself: the amount due and due date, or a payment schedule / payment history with the latest installment (premium financing, some lenders and insurers). Saves this page as a PDF and files it like a statement — fees included (a late fee, an NSF fee), so they are caught every time it is fetched. For each account save the payment schedule / payment history page (every installment, payment and fee charged) — on an insurer's policy page with tabs, the installments / billing schedule tab (AmTrust's \"Policy Installments\": every installment and fee with its date), not the \"Payments Made\" tab, which lists only what was paid and, when it shows a current amount due or fees due, the account's main summary page too. Only when there is no statement document to download. statementDate: the date of the bill it shows (the current installment's due date), YYYY-MM-DD.", input_schema: { type: 'object', properties: { statementDate: { type: 'string' }, account: { type: 'string', description: 'When several accounts were listed: the last 4 of the account whose page this is.' } }, required: ['statementDate'] } },
  { name: 'note_account_activity', description: "Only when the page open now already shows the account's activity — its charges with what is still open of each, and the payments received (\"Account Activity\", \"Transaction History\", \"Open charges\" / \"Payments & Credits\") — pass its rows here once, as printed (the last 12 months at most), so Sollux can check each payment went on the right charge. Never go to another page for it. Not a statement: still download the statements.", input_schema: { type: 'object', properties: {
    account: { type: 'string', description: 'When several accounts were listed: the last 4 of the account whose activity this is.' },
    charges: { type: 'array', items: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, description: { type: 'string' }, amount: { type: 'number', description: 'its whole amount, when printed (leave out otherwise)' }, balance: { type: 'number', description: 'what is still open of it; 0 when closed' } }, required: ['date', 'description', 'balance'] } },
    payments: { type: 'array', items: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, amount: { type: 'number' }, reference: { type: 'string' }, credit: { type: 'boolean', description: 'a credit or adjustment the provider gave, not money paid in' } }, required: ['date', 'amount'] } },
  }, required: ['charges', 'payments'] } },
  { name: 'ask_owner_for_code', description: "The portal sent a verification code. Reads it from the owner's email (up to 2 minutes), else asks the owner (up to 5 more). Say where it was sent.", input_schema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } },
  { name: 'open_emailed_link', description: 'The portal emailed a link that signs you in, instead of a code ("magic link", "Access your account", "check your email to log in"). Finds that link in the owner\'s email (up to 2 minutes) and opens it in this browser; returns the page afterwards.', input_schema: { type: 'object', properties: {} } },
  { name: 'type_code', description: 'Type the verification code into field [ref] (a code split into one-digit boxes: give the first box), tick [rememberRef] ("remember this device") if given, then click [submitRef].', input_schema: { type: 'object', properties: { ref: { type: 'number' }, rememberRef: { type: 'number' }, submitRef: { type: 'number' } }, required: ['ref'] } },
  { name: 'finish', description: 'Stop. outcome: done (downloaded what was new, or nothing new), bad_login (the portal said the username or password is wrong), captcha, no_code, turned_away (the site refused the browser itself: Access Denied, "invalid request", "unable to process your request" after a sign-in, a bot check), blocked (anything else in the way).', input_schema: { type: 'object', properties: { outcome: { type: 'string', enum: ['done', 'bad_login', 'captcha', 'no_code', 'turned_away', 'blocked'] }, summary: { type: 'string' }, accounts: { type: 'array', description: 'When several accounts were listed: what you found for each one.', items: { type: 'object', properties: { account: { type: 'string', description: 'last 4 of the account number' }, result: { type: 'string', enum: ['downloaded', 'nothing_new', 'not_listed', 'not_checked'] } }, required: ['account', 'result'] } } }, required: ['outcome', 'summary'] } },
];

/**
 * The page now open as a PDF, for a portal with no statement documents (a
 * premium-finance account's payment schedule). Printed as it looks on screen;
 * where Chrome will not print (a visible window on the owner's computer), a
 * full-page screenshot laid onto letter pages.
 */
export async function pageAsPdf(page: Page): Promise<Buffer | null> {
  try {
    await page.emulateMedia({ media: 'screen' }).catch(() => {});
    const pdf = await page.pdf({ printBackground: true, format: 'Letter', margin: { top: '0.3in', bottom: '0.3in', left: '0.3in', right: '0.3in' } });
    if (pdf.length > 1000) return Buffer.from(pdf);
  } catch { /* not printable here: screenshot below */ }
  try {
    const png = await page.screenshot({ fullPage: true, scale: 'css' });
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    // Marked as Sollux's own, so it is never taken for the portal's PDF (services/pageSaved.ts).
    doc.setProducer('Sollux saved page'); doc.setCreator('Sollux saved page');
    const img = await doc.embedPng(png);
    const W = 612, H = 792; // US letter, in points
    const h = img.height * (W / img.width);
    for (let y = 0; y < h; y += H) doc.addPage([W, H]).drawImage(img, { x: 0, y: H - h + y, width: W, height: h });
    return Buffer.from(await doc.save());
  } catch { return null; }
}

/** Whether the portal gives these accounts statement PDFs (services/pageSaved.ts accountGivesPdfs). */
const portalGivesPdfs = (accountIds: string[], host?: string | null) => accountGivesPdfs(accountIds, host);

/** The tools for an account found by its biller's lookup page: no way to sign in. */
const LOOKUP_TOOLS = TOOLS.filter(t => !['fill_login', 'ask_owner_for_code', 'open_emailed_link', 'type_code', 'note_account_activity'].includes(t.name));
const SIGN_IN_URL = /log-?in|log-?on|sign-?in|sign-?on|register|auth/i;
/** A sign-in page, whatever its address: a password box is showing. */
const onSignIn = (page: Page) => page.locator('input[type="password"]').first().isVisible().catch(() => false);

/**
 * The username and password boxes for fill_login, checked: the password only
 * ever goes into a password box (the page's visible one when the ref given is
 * not), the username never does, and the two are never the same box. Typing
 * the password into the username box sent it to the site as the username,
 * and the sign-in was rejected as a wrong password.
 */
export async function loginFields(page: Page, user: Locator | null, pass: Locator | null): Promise<{ user: Locator | null; pass: Locator | null } | { error: string }> {
  const typeOf = (l: Locator) => l.evaluate(e => (e as HTMLInputElement).type || e.tagName.toLowerCase()).catch(() => '');
  const isPassword = async (l: Locator) => (await typeOf(l)) === 'password';
  const visiblePassword = async () => {
    for (const f of page.frames()) {
      const l = f.locator('input[type="password"]:visible').first();
      if (await l.count().catch(() => 0)) return l;
    }
    return null;
  };
  const askedForPassword = !!pass;
  if (pass && !(await isPassword(pass))) pass = await visiblePassword();
  if (askedForPassword && !pass) return { error: 'There is no password box on the page to put the password in, so nothing was typed. Look at the page again.' };
  if (user && await isPassword(user)) return { error: 'That username ref is a password box. Look at the page again: the username goes in the text or email box.' };
  if (user && pass) {
    const same = await user.evaluate((a, b) => a === b, await pass.elementHandle()).catch(() => false);
    if (same) return { error: 'The username and password refs are the same box. Look at the page again and give each its own.' };
  }
  if (!user && !pass) return { error: 'No password box on the page. Look at the page again.' };
  return { user, pass };
}
/** Signed in: the page offers Log out / Sign out, has no password box, and is not an error page. */
const looksSignedIn = async (page: Page, text: string) =>
  /\b(log ?out|sign ?out|logout|signout)\b/i.test(text) && !TURNED_AWAY.test(text) && !(await onSignIn(page));

/**
 * A biller's lookup page filled in by code, not by Claude: the account number
 * (split into customer and account number when the bill prints two) and the
 * name on the bill, matched to the fields by their labels, then Search. Left
 * to Claude, a page asking for a name it had no way to type was abandoned for
 * the sign-in (City of Imperial's InvoiceCloud page, every time).
 */
async function fillLookup(page: Page, number: string, name: string, customerId: string, zip = ''): Promise<{ filled: string[]; missing: string[]; searched: boolean; captcha: boolean }> {
  const parts = lookupNumberParts(number);
  const out = { filled: [] as string[], missing: [] as string[], searched: false, captcha: false };
  for (const frame of page.frames()) {
    // A check's own frame holds no fields; whether it asks anything of anyone is decided below.
    if (/challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile/i.test(frame.url())) continue;
    const fields = await frame.evaluate(`(function () {
      var out = [];
      Array.prototype.slice.call(document.querySelectorAll('input')).forEach(function (el, i) {
        var t = (el.getAttribute('type') || 'text').toLowerCase();
        if (['text', 'tel', 'number', 'search'].indexOf(t) < 0) return;
        var r = el.getBoundingClientRect(); if (!r.width || !r.height) return;
        var label = '';
        if (el.id) { var l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) label = l.textContent || ''; }
        if (!label && el.closest('label')) label = el.closest('label').textContent || '';
        if (!label) label = el.getAttribute('aria-label') || el.getAttribute('placeholder') || '';
        for (var p = el.parentElement, k = 0; !label && p && k < 3; p = p.parentElement, k++) {
          var txt = (p.textContent || '').replace(/\\s+/g, ' ').trim();
          if (txt && txt.length < 80) label = txt;
        }
        el.setAttribute('data-sollux-lookup', String(i));
        out.push({ i: i, label: label.replace(/\\s+/g, ' ').trim().slice(0, 80) });
      });
      return out;
    })()`).catch(() => []) as { i: number; label: string }[];
    for (const f of fields) {
      const what = lookupFieldKind(f.label);
      if (!what) continue;
      // A customer ID saved on the account is its own field; else a number
      // printed in two parts is customer number, then account number.
      const value = what === 'account number' ? (customerId || parts.length < 2 ? number : parts[parts.length - 1])
        : what === 'customer number' ? (customerId || (parts.length > 1 ? parts[0] : ''))
        : what === 'ZIP code' ? zip
        : name;
      if (!value) { out.missing.push(what); continue; }
      await frame.locator(`[data-sollux-lookup="${f.i}"]`).fill(value).then(() => out.filled.push(what)).catch(() => out.missing.push(what));
    }
  }
  // Only a check a person would see and tick (not Google's invisible reCAPTCHA, which asks nothing).
  out.captcha = (await visibleChecks(page)).length > 0;
  if (out.filled.includes('account number') && !out.missing.length && !out.captcha) {
    const search = page.locator('button, a, input[type="submit"], input[type="button"]')
      .filter({ hasText: /search invoices|search bills|^\s*search\s*$|find (my )?(bill|account|invoice)|look ?up|view bill/i }).first();
    const submit = await search.count() ? search : page.locator('input[type="submit"]').first();
    if (await submit.count()) {
      await submit.click({ timeout: 10000 }).then(() => { out.searched = true; }).catch(() => {});
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }
  return out;
}

/** The site and its parent domain: example.com for www.example.com and billing.example.com. */
const rootOf = (host: string) => host.split('.').slice(-2).join('.');

/** Numbered interactive elements and visible text, with the login scrubbed out. */
/**
 * Tick a "Verify you are human" / "I'm not a robot" checkbox (Cloudflare, reCAPTCHA, hCaptcha) the way a
 * hand would: the box sits in the check's own frame, out of reach of the page's elements, so the mouse goes
 * to it. False when the page has none. Used by the portal agent and the tax lookup.
 */
/**
 * What a run learned about who gives a login's verification code: EMAIL (Sollux found it in the inbox) or
 * OWNER (only the owner could: texted to them, or sent to an inbox Sollux cannot read — typed in the box,
 * or not found while nobody was there). Not over the owner's own setting (codeFromSetBy 'owner').
 */
export async function learnCodeFrom(accountIds: string[], from: 'EMAIL' | 'OWNER'): Promise<void> {
  await db.utilityAccount.updateMany({ where: { id: { in: accountIds }, NOT: { codeFromSetBy: 'owner' } }, data: { codeFrom: from, codeFromSetBy: 'learned' } }).catch(() => {});
}

/**
 * The human checks on the page a person would actually see and tick. Google's invisible reCAPTCHA (its
 * frame says size=invisible; a "protected by reCAPTCHA" badge at most) and frames that are hidden or tiny
 * are left out: they ask nothing of anyone. Counting them told the tax lookup that San Diego's tax search
 * was behind an "I'm not a robot" box it does not have, and it gave up without pressing Begin Search.
 */
export async function visibleChecks(page: Page): Promise<{ frame: Frame; box: { x: number; y: number; width: number; height: number } }[]> {
  const out: { frame: Frame; box: { x: number; y: number; width: number; height: number } }[] = [];
  for (const f of page.frames()) {
    if (!CAPTCHA_FRAME.test(f.url()) || /[?&#]size=invisible\b/i.test(f.url())) continue;
    const owner = await f.frameElement().catch(() => null);
    if (!owner || !(await owner.isVisible().catch(() => false))) continue;
    const box = await owner.boundingBox().catch(() => null);
    if (!box || box.width < 40 || box.height < 30) continue;
    out.push({ frame: f, box });
  }
  return out;
}

export async function tickCaptcha(page: Page): Promise<boolean> {
  const boxes = await visibleChecks(page);
  if (!boxes.length) return false;
  for (const { box } of boxes) {
    // The checkbox sits at the left of the widget; get there the way a hand would.
    const x = box.x + Math.min(30, box.width / 4), y = box.y + box.height / 2;
    await page.mouse.move(x - 60 - Math.random() * 30, y + 20 + Math.random() * 10, { steps: 6 });
    await page.mouse.move(x + Math.random() * 3, y + Math.random() * 3, { steps: 14 });
    await page.waitForTimeout(150 + Math.random() * 250);
    await page.mouse.click(x, y);
  }
  await page.waitForTimeout(5000);
  return true;
}

/**
 * Whether the page's human check has passed: its answer is filled in (reCAPTCHA's g-recaptcha-response,
 * hCaptcha's, Cloudflare Turnstile's), or reCAPTCHA's box shows its tick.
 */
export async function captchaPassed(page: Page): Promise<boolean> {
  for (const f of page.frames()) {
    const filled = await f.evaluate(() => Array.from(document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"], input[name="cf-turnstile-response"]'))
      .some(e => (e.value || '').length > 20)).catch(() => false);
    if (filled) return true;
    if (/recaptcha\/(api2|enterprise)\/anchor/.test(f.url()) && await f.locator('#recaptcha-anchor').getAttribute('aria-checked', { timeout: 1000 }).catch(() => null) === 'true') return true;
  }
  return false;
}

export async function describe(page: Page, secrets: string[]): Promise<string> {
  // Every visible frame (sign-in forms often live in an embedded one), each
  // read including the inside of web components (shadow DOM) — a page search
  // that stops at either finds no login fields on sites like T-Mobile's.
  const refs = new Map<number, Frame>();
  const parts: { url: string; title: string; text: string; els: string[]; inFrame: boolean }[] = [];
  let next = 0;
  for (const frame of page.frames()) {
    if (frame.isDetached()) continue;
    const inFrame = frame !== page.mainFrame();
    if (inFrame) {
      const box = await frame.frameElement().then(e => e.boundingBox()).catch(() => null);
      if (!box || box.width < 40 || box.height < 20) continue; // trackers and hidden helpers
    }
    const snap = await frame.evaluate(({ start, limit }) => {
      // No named helper functions in here: the page runs this as plain source.
      const roots: (Document | ShadowRoot)[] = [document];
      for (let k = 0; k < roots.length; k++) {
        roots[k].querySelectorAll('[data-sref]').forEach(el => el.removeAttribute('data-sref'));
        for (const el of Array.from(roots[k].querySelectorAll('*'))) if (el.shadowRoot) roots.push(el.shadowRoot);
      }
      const out: string[] = [];
      const shadowText: string[] = [];
      let i = start;
      const sel = 'a,button,input,select,textarea,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=option],[onclick]';
      for (const root of roots) {
        if (root !== document) for (const c of Array.from(root.children)) { const t = (c as HTMLElement).innerText; if (t) shadowText.push(t); }
        for (const el of Array.from(root.querySelectorAll(sel))) {
          if (i - start >= limit) break;
          const r = (el as HTMLElement).getBoundingClientRect();
          if (r.width === 0 || r.height === 0 || getComputedStyle(el as HTMLElement).visibility === 'hidden') continue;
          // A checkbox or radio drawn by the site (Angular Material shrinks the real
          // one to 1px under a styled box): list its label, which takes the click,
          // instead of the 1px input, whose click something else intercepts.
          const ctrl = el.tagName === 'LABEL' ? (el as HTMLLabelElement).control as HTMLInputElement | null : null;
          if (el.tagName === 'LABEL') {
            if (!ctrl || (ctrl.type !== 'checkbox' && ctrl.type !== 'radio')) continue;
            const cb = ctrl.getBoundingClientRect();
            if (cb.width >= 4 && cb.height >= 4) continue; // a normal checkbox: listed itself
          }
          if (el.tagName === 'INPUT' && ((el as HTMLInputElement).type === 'checkbox' || (el as HTMLInputElement).type === 'radio') && (r.width < 4 || r.height < 4)) {
            const lab = (el as HTMLInputElement).labels?.[0];
            if (lab && lab.getBoundingClientRect().width > 0) continue; // its label is listed
          }
          const n = ++i;
          el.setAttribute('data-sref', String(n));
          const tag = el.tagName.toLowerCase();
          const inp = el as HTMLInputElement;
          let label = (el.getAttribute('aria-label') || (inp.labels && inp.labels[0]?.innerText) || inp.placeholder || el.getAttribute('title') || (el as HTMLElement).innerText || inp.name || el.id || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          // A bare box (a checkbox drawn at the side of an option card): name it by the card it sits in.
          for (let up = el.parentElement, k = 0; !label.replace(/[^\w]/g, '') && up && k < 5; up = up.parentElement, k++) {
            label = (up.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80);
          }
          let d = `[${n}] ${tag}`;
          if (tag === 'input') d += ` type=${inp.type || 'text'}${inp.type === 'checkbox' || inp.type === 'radio' ? (inp.checked ? ' (checked)' : ' (unchecked)') : inp.value ? ' (filled)' : ''}`;
          // An option card is often a label around a hidden checkbox or radio: its state goes on the label.
          const ctl = tag === 'label' ? (el as HTMLLabelElement).control as HTMLInputElement | null : null;
          if (ctl && (ctl.type === 'checkbox' || ctl.type === 'radio')) d += ctl.checked ? ' (checked)' : ' (unchecked)';
          const aria = el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected') ?? el.getAttribute('aria-pressed');
          if (aria) d += aria === 'true' ? ' (selected)' : ' (not selected)';
          if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') d += ' (disabled)';
          if (tag === 'a' && (el as HTMLAnchorElement).href) d += ` href=${(el as HTMLAnchorElement).href.slice(0, 120)}`;
          if (tag === 'select') d += ` options=${Array.from((el as HTMLSelectElement).options).slice(0, 15).map(o => o.text.trim()).join(' | ').slice(0, 200)}`;
          out.push(`${d} "${label}"`);
        }
      }
      // Clickable cards with no button, link or role — only a click handler
      // (Westlake's "SMS / Call / Email" choices): the outermost element that
      // shows a pointer cursor, has short text, and holds nothing listed above.
      for (const root of roots) {
        for (const el of Array.from(root.querySelectorAll('div,span,li,section,article,mat-card,[tabindex]'))) {
          if (i - start >= limit) break;
          if (el.hasAttribute('data-sref') || el.closest('[data-sref]') || el.querySelector('[data-sref]')) continue;
          const r = (el as HTMLElement).getBoundingClientRect();
          if (r.width < 8 || r.height < 8) continue;
          const t = ((el as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim();
          if (!t || t.length > 160) continue;
          const cs = getComputedStyle(el as HTMLElement);
          if (cs.cursor !== 'pointer' || cs.visibility === 'hidden') continue;
          if (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer') continue;
          const n = ++i;
          el.setAttribute('data-sref', String(n));
          out.push(`[${n}] ${el.tagName.toLowerCase()} (clickable) "${t.slice(0, 80)}"`);
        }
      }
      const text = [(document.body?.innerText || ''), ...shadowText].join('\n').replace(/\n{2,}/g, '\n').slice(0, 2000);
      return { url: location.href, title: document.title, text, els: out, next: i };
    }, { start: next, limit: Math.max(0, 90 - next) }).catch(() => null);
    if (!snap) continue;
    for (let n = next + 1; n <= snap.next; n++) refs.set(n, frame);
    next = snap.next;
    parts.push({ url: snap.url, title: snap.title, text: snap.text, els: snap.els, inFrame });
  }
  setRefFrames(page, refs);
  const main = parts[0] ?? { url: page.url(), title: '', text: '', els: [], inFrame: false };
  const framed = parts.slice(1).filter(f => f.els.length || f.text.trim());
  const checks = (await visibleChecks(page)).map(c => c.frame);
  const checkNote = checks.length ? `\n\nSecurity check on this page: ${checks.map(f => /cloudflare/.test(f.url()) ? 'Cloudflare "Verify you are human"' : /hcaptcha/.test(f.url()) ? 'hCaptcha "I am human"' : 'reCAPTCHA "I\'m not a robot"').join(', ')} checkbox — use tick_captcha before submitting.` : '';
  let text = `URL: ${main.url}\nTitle: ${main.title}\n\nVisible text:\n${main.text}\n\nElements:\n${main.els.join('\n')}`;
  for (const f of framed) text += `\n\nEmbedded frame (${f.url.slice(0, 100)}):\n${f.text.slice(0, 600)}\nElements in it:\n${f.els.join('\n')}`;
  text += checkNote;
  for (const s of secrets) if (s && s.length >= 3) text = text.split(s).join('[hidden]');
  return text;
}

/**
 * Type a code into its field — or across one-digit boxes (IID splits its
 * six-digit code into six), one digit per box, since filling the first box
 * with the whole code leaves the rest empty.
 */
export async function fillCode(first: Locator, code: string): Promise<void> {
  const boxes = await first.evaluate((el) => {
    const inp = el as HTMLInputElement;
    if (inp.maxLength !== 1) return 0;
    const root = el.getRootNode() as Document | ShadowRoot;
    const all = Array.from(root.querySelectorAll('input')).filter(b => b.maxLength === 1 && b.getBoundingClientRect().width > 0);
    const from = all.indexOf(inp);
    all.slice(from).forEach((b, k) => b.setAttribute('data-sbox', String(k)));
    return all.length - from;
  }).catch(() => 0);
  if (boxes < 2) { await first.fill(code); return; }
  // Focus each box in its own document or shadow root, then type the digit as
  // a keypress (split-box widgets listen for keys and move focus themselves).
  for (let k = 0; k < Math.min(boxes, code.length); k++) {
    await first.evaluate((el, n) => {
      const box = (el.getRootNode() as Document | ShadowRoot).querySelector(`[data-sbox="${n}"]`) as HTMLInputElement | null;
      if (box) { box.value = ''; box.focus(); }
    }, k);
    await first.page().keyboard.type(code[k]);
  }
}

/** A PDF fetched by the page itself (its cookies, its internet connection); null if it is not one. */
async function pdfFromPage(page: Page, url: string): Promise<Buffer | null> {
  const b64 = await page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: 'include' });
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = '';
    for (let k = 0; k < bytes.length; k += 0x8000) bin += String.fromCharCode(...Array.from(bytes.subarray(k, k + 0x8000)));
    return btoa(bin);
  }, url).catch(() => null);
  const b = b64 ? Buffer.from(b64, 'base64') : null;
  return b && b.subarray(0, 1024).includes('%PDF-') ? b : null;
}

/** What a statement the agent brought in turned out to be, in words it can act on (the date tells it whether to go on). */
export function filedWords(r: IntakeResult): string {
  if (r.outcome === 'filed') {
    const bits = [r.amount != null ? `$${Number(r.amount).toFixed(2)}` : null, r.was === 'on-file' ? 'already on file' : r.was === 'updated' ? 'on file before, now updated' : r.was === 'new' ? 'new' : null].filter(Boolean);
    return `${r.statementDate ? `the ${r.statementDate} statement` : 'a statement'}${bits.length ? ` (${bits.join(', ')})` : ''}`;
  }
  if (r.outcome === 'review') return 'a statement Sollux could not match to the account (left for the owner to look at)';
  if (r.outcome === 'notice') return 'a notice (kept as a notice, not a bill)';
  if (r.outcome === 'policy') return 'a policy document';
  if (r.outcome === 'not_a_bill') return 'a document that is not a bill';
  if (r.outcome === 'card') return `a card statement (${r.cardName})`;
  if (r.outcome === 'skipped') return `a file Sollux skipped (${r.reason})`;
  if (r.outcome === 'expense') return 'an expense receipt';
  return `a file Sollux could not save (${r.error.slice(0, 120)})`;
}

/**
 * A tab that is a bill laid out as a web page, not a PDF on its way (Imperial County's MPTS "View current tax bill"
 * opens RollCatCS.aspx, the bill in HTML): plenty of text with amounts in it. A "Preparing your invoice…" tab, which
 * does turn into a download, has neither.
 */
export async function isBillPage(p: Page): Promise<boolean> {
  return p.evaluate(() => {
    if (document.contentType && document.contentType !== 'text/html') return false;
    const text = document.body?.innerText ?? '';
    const amounts = text.match(/\$?\d{1,3}(,\d{3})*\.\d{2}\b/g) ?? [];
    return text.length > 1200 && amounts.length >= 3 && /tax bill|property tax|amount due|total due|statement|invoice/i.test(text);
  }).catch(() => false);
}

export async function capturePdf(ctx: BrowserContext, page: Page, action: () => Promise<void>, remoteFiles?: () => Promise<Buffer[]>, late?: (pdfs: Buffer[]) => Promise<void>,
  /** The click opened the bill as a web page: handed over while it is open, and the wait for a PDF ends. */
  onBillPage?: (p: Page) => Promise<void>): Promise<Buffer | null> {
  let got: Buffer | null = null;
  const onDownload = async (d: Download) => {
    try { const p = await d.path(); if (p) { const b = await fs.promises.readFile(p); if (b.subarray(0, 1024).includes('%PDF-')) got = b; } } catch { /* ignore */ }
    // A browser on the owner's computer saves downloads there, out of reach:
    // fetch the same address from inside the page (its cookies, its internet).
    if (!got) got = await pdfFromPage(page, d.url());
  };
  const onResponse = async (r: import('playwright').Response) => {
    // A PDF opened in a tab reports its viewer's HTML as the body; keep only real PDF bytes.
    try { if (!got && (r.headers()['content-type'] ?? '').includes('application/pdf')) { const b = await r.body(); if (b.subarray(0, 1024).includes('%PDF-')) got = b; } } catch { /* ignore */ }
  };
  // A statement that opens in a new tab arrives as that tab's download.
  const onPage = (p: Page) => p.on('download', onDownload);
  const popups: Page[] = [];
  page.on('download', onDownload);
  ctx.on('response', onResponse);
  ctx.on('page', onPage);
  const newPage = ctx.waitForEvent('page', { timeout: 15000 }).catch(() => null);
  try {
    // Anything the owner's Chrome downloaded before this click is not this
    // statement — but it is a statement: one an earlier click asked for that
    // arrived late. Dropping it here was why Republic Services' invoices were
    // downloaded again and again and never reached Sollux.
    if (remoteFiles) {
      const before = (await remoteFiles().catch(() => [] as Buffer[])).filter(b => b.subarray(0, 1024).includes('%PDF-'));
      if (before.length && late) await late(before).catch(() => {});
    }
    await action();
    let deadline = Date.now() + 20000;
    let polled = Date.now();
    // The tab the click opened is dealt with once. Before, every pass of this loop took it up again and, on the
    // owner's computer, pushed the deadline another 90 s out — a tab that never gave a PDF (a bill laid out as a
    // page) kept the run waiting with no end, out of reach of Cancel.
    let tabSeen = false;
    while (!got && Date.now() < deadline) {
      // On the owner's computer Chrome saves the PDF there, and the connector
      // sends it up (a "View/Print" that builds the PDF on the spot, which no
      // second request can fetch again — CR&R's bill reprints).
      if (remoteFiles && Date.now() - polled > 1500) {
        polled = Date.now();
        const pdf = (await remoteFiles().catch(() => [])).find(b => b.subarray(0, 1024).includes('%PDF-'));
        if (pdf) { got = pdf; break; }
      }
      await page.waitForTimeout(500);
      const np = tabSeen ? null : await Promise.race([newPage, new Promise<null>(r => setTimeout(() => r(null), 10))]);
      if (np && !got) {
        tabSeen = true;
        // On the owner's computer a tab that builds the PDF ("Preparing your
        // invoice…") can take a minute before Chrome downloads it: wait for it,
        // and do not close the tab before then (that cancels the download).
        if (remoteFiles) deadline = Math.max(deadline, Date.now() + 90_000);
        await np.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
        // A tab opened blank and then sent to the PDF: wait for its address.
        for (let k = 0; k < 20 && !np.url().startsWith('http'); k++) await page.waitForTimeout(250);
        const url = np.url();
        if (url && url.startsWith('http')) {
          // From inside the portal's own tab first: on the owner's computer that is
          // their internet and sign-in; the request below comes from Sollux's
          // server, which SDG&E turns away (its bill PDF opens in a new tab).
          got = await pdfFromPage(page, url);
          // A pop-up that is a page holding the bill (CR&R's View/Print): the
          // PDF is whatever it embeds or links, fetched from inside the pop-up.
          if (!got) {
            const inner = await np.evaluate(() => Array.from(document.querySelectorAll('embed[src],iframe[src],object[data],a[href]'))
              .map(e => (e as HTMLEmbedElement).src || (e as HTMLObjectElement).data || (e as HTMLAnchorElement).href)
              .filter(u => /^https?:/.test(u) && (/pdf|bill|print|invoice|statement|document|view/i.test(u)))
              .slice(0, 6)).catch(() => [] as string[]);
            for (const u of inner) { got = await pdfFromPage(np, u); if (got) break; }
          }
          const res = got ? null : await ctx.request.get(url).catch(() => null);
          if (res && (res.headers()['content-type'] ?? '').includes('pdf')) { const b = Buffer.from(await res.body()); if (b.subarray(0, 1024).includes('%PDF-')) got = b; }
          // The bill itself as a page: no PDF is coming. Waiting 90 s (and 45 more after) for one made each click on
          // Imperial County's View current tax bill cost over two minutes, and a lookup ran past five.
          if (!got && onBillPage && await isBillPage(np)) {
            await onBillPage(np).catch(() => {});
            deadline = Math.min(deadline, Date.now() + 3000);
          }
        }
        // Left open until the end: a pop-up closed now would cancel a download still arriving.
        popups.push(np);
      }
    }
  } finally {
    page.off('download', onDownload);
    for (const p of popups) await p.close().catch(() => {});
    ctx.off('response', onResponse);
    ctx.off('page', onPage);
  }
  const b = got as Buffer | null;
  return b && b.subarray(0, 1024).includes('%PDF-') ? b : null;
}

export interface AgentOptions {
  interactive?: boolean;
  /** Start here instead of the account's website (City of Oceanside's InvoiceCloud bill lookup). */
  startUrl?: string;
  /** Other accounts on the same login: one sign-in fetches them all. */
  also?: string[];
  /** True once the owner pressed Cancel: the run stops at once and closes its browser. */
  cancelled?: () => Promise<boolean>;
  /** Called with a short line on what the agent is doing, for a live status. */
  onProgress?: (text: string) => void;
}

export async function runPortalAgent(accountId: string, opts: AgentOptions = {}): Promise<PortalRun> {
  // The spend is the account owner's (ai/meter.ts).
  const owner = await db.utilityAccount.findUnique({ where: { id: accountId }, select: { property: { select: { userId: true } } } });
  return withAiContext({ userId: owner?.property.userId ?? null }, () => runAgent({ kind: 'utility', id: accountId }, opts));
}

/**
 * The same agent for a credit card: it signs in to the issuer's website with
 * the card's login (card_logins) and downloads the statements after the newest
 * one on file — only the newest when the card has none (older statements are
 * uploaded, read free). What it downloads is filed to the card (intakeBill forCard).
 */
export async function runCardAgent(cardId: string, opts: AgentOptions = {}): Promise<PortalRun> {
  const owner = await db.creditCard.findUnique({ where: { id: cardId }, select: { userId: true } });
  return withAiContext({ userId: owner?.userId ?? null }, () => runAgent({ kind: 'card', id: cardId }, opts));
}

/** What a run is for, in the shape the agent reads: a utility account, or a card made to look like one. */
interface AgentAccount {
  id: string; providerName: string; providerSlug: string | null; loginUrl: string | null;
  lookupName: string | null; lookupCustomerId: string | null; lookupZip?: string | null; usernameEnc: string | null; passwordEnc: string | null;
  accountNumber: string | null; accountNumberEnc: string | null;
  property: { userId: string; address: string; zip?: string | null };
  /** The newest statement with its PDF on file. */
  statements: { statementDate: Date }[];
  /** A card's name ("Home Depot Consumer Credit Card"), for a card's run. */
  cardName?: string;
  /** A card issuer's home page, to start again from. */
  home?: string | null;
}

async function cardAccount(cardId: string): Promise<AgentAccount | null> {
  const c = await db.creditCard.findUnique({
    where: { id: cardId },
    select: {
      id: true, userId: true, name: true, issuer: true, last4: true, loginUrl: true,
      login: { select: { loginUrl: true, usernameEnc: true, passwordEnc: true } },
      statements: { orderBy: { closingDate: 'desc' }, take: 12, select: { closingDate: true, documents: true, fromEmail: true } },
    },
  });
  if (!c) return null;
  const withPdf = c.statements.find(s => !s.fromEmail && Array.isArray(s.documents) && s.documents.length > 0);
  return {
    id: c.id, providerName: c.issuer?.trim() || c.name, providerSlug: null, loginUrl: cardStartUrl(c, c.login?.loginUrl),
    lookupName: null, lookupCustomerId: null, usernameEnc: c.login?.usernameEnc ?? null, passwordEnc: c.login?.passwordEnc ?? null,
    accountNumber: c.last4, accountNumberEnc: null, property: { userId: c.userId, address: '' },
    statements: withPdf ? [{ statementDate: withPdf.closingDate }] : [], cardName: c.name, home: cardIssuerSite(c),
  };
}

async function runAgent(target: { kind: 'utility' | 'card'; id: string }, opts: AgentOptions): Promise<PortalRun> {
  // Every status line says which browser it is in: the "Opening …" line alone
  // was replaced by the next one before anyone could read it.
  let where = '';
  const say = (t: string) => { try { opts.onProgress?.(where ? `${where} · ${t}` : t); } catch { /* status only */ } };
  const isCard = target.kind === 'card';
  const account: AgentAccount | null = isCard ? await cardAccount(target.id) : await db.utilityAccount.findUnique({
    where: { id: target.id },
    select: {
      id: true, providerName: true, providerSlug: true, loginUrl: true, category: true, lookupName: true, lookupCustomerId: true, lookupZip: true, usernameEnc: true, passwordEnc: true, accountNumber: true, accountNumberEnc: true,
      property: { select: { userId: true, address: true, zip: true } },
      statements: { where: { pdfS3Key: { not: null } }, orderBy: { statementDate: 'desc' }, take: 1, select: { statementDate: true } },
    },
  });
  if (!account) return { ok: false, filed: 0, review: 0, applied: 0, downloads: 0, summary: '', error: isCard ? 'Card not found' : 'Account not found' };
  // The demo portfolio's accounts are invented: never sign in to a real site with them (src/demo).
  if ((await db.user.findUnique({ where: { id: account.property.userId }, select: { isDemo: true } }))?.isDemo) {
    return { ok: false, filed: 0, review: 0, applied: 0, downloads: 0, summary: '', error: 'This is the demo account: its accounts and their numbers are made up, so Sollux does not visit the provider’s website for them.' };
  }
  // The login page: the one the owner saved (or a bill printed), else the
  // provider directory's; the agent finds "Sign in" from a home page.
  // An account with no login starts on the provider's bill lookup page when
  // there is one (the saved website is often the city's home page).
  // A card starts on the page the owner saved, else the one its statement prints, else its issuer's site.
  const loginUrl = opts.startUrl ?? (isCard ? account.loginUrl : (!account.usernameEnc ? lookupStartFor(account) : websiteFor(account)?.url)) ?? null;
  const customerId = account.lookupCustomerId?.trim() ?? '';
  // The website is the biller's lookup page: the bills are found there by
  // account number and name, and this run never signs in — no sign-in tool,
  // no saved route, no going to a sign-in page.
  const lookup = !isCard && (isLookupPage(loginUrl) || (!account.usernameEnc && !!customerId));
  // The full account number, for a lookup without signing in. Not hidden from the
  // page text: the agent picks the right account on a portal by its number.
  const fullNumber = (() => { try { return account.accountNumberEnc ? decrypt(account.accountNumberEnc).trim() : ''; } catch { return ''; } })();
  const lookupName = account.lookupName?.trim() ?? '';
  // The mailing ZIP a lookup page may ask for (the FAIR Plan's): the one saved on the account, else the property's.
  const lookupZip = (account.lookupZip?.trim() || account.property.zip?.trim() || '').slice(0, 10);
  const fail = (error: string): PortalRun => ({ ok: false, filed: 0, review: 0, applied: 0, downloads: 0, summary: '', error });
  if (!loginUrl) return fail(isCard ? 'Add the card\'s website (Website login on the card) so the agent knows where to sign in.' : 'Add the provider\'s website (Website on the account) so the agent knows where to sign in.');
  if (lookup && !fullNumber) return fail('This account\'s website is a bill lookup page, which needs the full account number: add it on the account (Edit).');
  if (!lookup && (!account.usernameEnc || !account.passwordEnc)) return fail(isCard ? 'Add the card website\'s username and password (Website login on the card) so Sollux can fetch statements.' : 'Add your portal username and password (Edit on the account) so Sollux can fetch statements.');
  const username = account.usernameEnc ? decrypt(account.usernameEnc) : '', password = account.passwordEnc ? decrypt(account.passwordEnc) : '';
  const start = new URL(loginUrl);
  const allowed = new Set([rootOf(start.hostname)]);
  const userId = account.property.userId;
  const host = rootOf(start.hostname);
  // The portal's software, and what earlier runs on it learned (services/portalPlaybooks.ts).
  let vendor: PortalVendor | null = vendorOf(start.hostname);
  let playbook: Playbook | null = await playbookFor(vendor);
  // The owner's own computer, when its connector is online: a real Chrome on
  // home internet, which sites that refuse cloud servers let in.
  const connector = await connectorFor(userId);
  // A second login on a site, where the connector's window is signed in to the owner's other login:
  // it runs in a window of its own in that Chrome, and the other login's window is left as it is
  // (services/connectorLogins.ts).
  const ownWindow = !isCard && !lookup && !!connector && await runsInOwnWindow(userId, host, username).catch(() => false);
  const awayUntil = turnedAway.get(host) ?? 0;
  if (!connector && !opts.interactive && awayUntil > Date.now()) {
    return { ok: false, filed: 0, review: 0, applied: 0, downloads: 0, summary: '', error: `Not tried: ${start.hostname} turned the browser away earlier, so scheduled fetches wait until ${clock(awayUntil)} rather than risk locking the login. Fetch now tries it at once.` };
  }
  /**
   * Where fetching starts for an account: after its newest statement with a
   * PDF — but never before its second-newest bill of any kind. Months saved
   * without a PDF (the old built-in connectors kept only the figures) are on
   * file: Republic Services' agent was sent back a year for PDFs of bills
   * Sollux already had, on three accounts. Only the newest bill may still
   * need its PDF fetched.
   */
  const fetchFrom = async (id: string, lastPdf: Date | null | undefined): Promise<string | null> => {
    // A portal's page saved in place of a PDF still to come (services/pageSaved.ts) is not on file: its
    // PDF is fetched. City of Oceanside's bills were all such pages, and each run looked only past the newest.
    // Nor is a recent bill known only from its email (pdfStillWanted): SDG&E's Oct 29 bill came by email, the
    // Dec 1 one after it, and the run looked only past Oct 29 — the Oct PDF was never fetched.
    const bills = isCard ? [] : (await db.statement.findMany({ where: { utilityAccountId: id, isScheduled: false, statementDate: { lte: new Date() } }, orderBy: { statementDate: 'desc' }, take: 40, select: { statementDate: true, pdfS3Key: true, rawDataJson: true } }))
      .filter(r => !pdfStillWanted(r));
    const rows = isCard
      ? (await db.cardStatement.findMany({ where: { cardId: id, closingDate: { lte: new Date() } }, orderBy: { closingDate: 'desc' }, take: 2, select: { closingDate: true } })).map(r => ({ statementDate: r.closingDate }))
      : bills.slice(0, 2);
    if (!isCard) lastPdf = bills.find(r => r.pdfS3Key)?.statementDate ?? null;
    const floor = rows[1]?.statementDate ?? null;
    const d = [lastPdf ?? null, floor].filter((x): x is Date => !!x).sort((a, b) => b.getTime() - a.getTime())[0];
    return d ? d.toISOString().slice(0, 10) : null;
  };
  const since = await fetchFrom(account.id, account.statements[0]?.statementDate);
  // Bills on file whose PDF is still wanted (pdfStillWanted), by date, for the agent to fetch by name.
  const pdfsWantedOf = async (id: string): Promise<string[]> => isCard ? [] : (await db.statement.findMany({
    where: { utilityAccountId: id, isScheduled: false, pdfS3Key: null, statementDate: { gte: new Date(Date.now() - 120 * 86_400_000), lte: new Date() } },
    orderBy: { statementDate: 'desc' }, take: 6, select: { statementDate: true, pdfS3Key: true, rawDataJson: true },
  })).filter(r => pdfStillWanted(r)).map(r => r.statementDate.toISOString().slice(0, 10));
  // The other accounts this login holds: fetched in the same visit — one
  // sign-in and one code instead of one each (SDG&E turned away twelve
  // sign-ins in five minutes).
  const others = opts.also?.length ? await db.utilityAccount.findMany({
    where: { id: { in: opts.also } },
    select: { id: true, accountNumber: true, property: { select: { address: true } }, statements: { where: { pdfS3Key: { not: null } }, orderBy: { statementDate: 'desc' }, take: 1, select: { statementDate: true } } },
  }) : [];
  // The accounts this run fetches for: what it brings back is filed to them (intakeBill).
  // With the ending a site may show instead (SDG&E's picker drops the bill number's last digit) and the address (lib/siteAccount.ts).
  // Each with an ending long enough to tell it from the others (two Waste Management accounts on one login end 2001).
  const checkDigit = CHECK_DIGIT_SITES.test(start.hostname);
  const forAccounts = withUniqueEndings([{ id: account.id, ...endingsOf(fullNumber || account.accountNumber, checkDigit), address: account.property?.address ?? '' }, ...others.map(o => ({ id: o.id, ...endingsOf(o.accountNumber, checkDigit), address: o.property.address }))]);
  // What the agent said of each account, keyed by the account's own last 4 digits — however it named the account
  // (the site's number, "54 3", the address).
  // By account id; one it names that fits none (or two) is left out rather than given to the wrong one.
  const reportedResults = (list: unknown): [string, string][] => (Array.isArray(list) ? list : []).flatMap((a: { account?: unknown; result?: unknown }): [string, string][] => {
    const hit = whichAccount(a?.account, forAccounts);
    return hit ? [[hit.id, String(a?.result ?? '')]] : [];
  });
  const byLast4 = (byId: [string, string][]) => Object.fromEntries(byId.flatMap(([id, r]) => { const k = forAccounts.find(f => f.id === id)?.last4; return k ? [[k, r]] : []; }));
  const othersFrom = await Promise.all(others.map(async o => ({ ...o, from: await fetchFrom(o.id, o.statements[0]?.statementDate) })));
  const wanted = [
    ...(await pdfsWantedOf(account.id)).map(d => ({ d, who: forAccounts[0] })),
    ...(await Promise.all(others.map(async o => (await pdfsWantedOf(o.id)).map(d => ({ d, who: forAccounts.find(f => f.id === o.id)! }))))).flat(),
  ];
  // A bill Sollux has only from its email: its statement PDF is on the site — named, so a newer bill found first is not the end of it.
  const wantedNote = wanted.length
    ? `On file only from the bill email, without the statement PDF — download each of these statements too, even though newer ones are on the site: ${wanted.map(w => `${w.d}${others.length ? ` (${accountLine(w.who)})` : ''}`).join('; ')}.\n`
    : '';
  const n = 1 + others.length;
  const maxDownloads = Math.min(MAX_DOWNLOADS * n, 24);
  const batchId = `portal-${account.id}-${Date.now()}`;
  const review: ReviewItem[] = [];
  const run: PortalRun = { ok: false, filed: 0, review: 0, applied: 0, downloads: 0, summary: '', aiSteps: 0, costUsd: 0, replayed: 0, filedFor: {} };

  const profileDir = BaseScraperProvider.profileDir(`agent-${account.id}`);
  await fs.promises.mkdir(profileDir, { recursive: true });
  // The browser a person would use; the session is kept so a trusted device stays trusted.
  // The browser's memory from the last good run ("remember this device"):
  // the worker's disk is wiped on every deploy, so it is kept in the database.
  // A card's is kept under its own key (portal_sessions is keyed by account id).
  const sessionKey = isCard ? `card:${account.id}` : account.id;
  // Let, not const: a sign-in kept partway through (keepSignIn) is what a reconnect puts back.
  let saved = await db.portalSession.findUnique({ where: { utilityAccountId: sessionKey } }).catch(() => null);
  // The owner's answer to a code or a step the agent waits on, on the account or the card's login.
  const askOwner = (prompt: string | null) => (isCard
    ? db.cardLogin.update({ where: { cardId: account.id }, data: { mfaPrompt: prompt, mfaRequestedAt: prompt ? new Date() : null, mfaCodeEnc: null } })
    : db.utilityAccount.update({ where: { id: account.id }, data: { mfaPrompt: prompt, mfaRequestedAt: prompt ? new Date() : null, mfaCodeEnc: null } }));
  const ownerAnswer = async (): Promise<string | null> => (isCard
    ? await db.cardLogin.findUnique({ where: { cardId: account.id }, select: { mfaCodeEnc: true } })
    : await db.utilityAccount.findUnique({ where: { id: account.id }, select: { mfaCodeEnc: true } }))?.mfaCodeEnc ?? null;
  // A downloaded statement filed: to the card a card's run is for, else to the accounts this run fetches for.
  const fileOne = (pdf: Buffer, name: string, designated?: string, pageSaved = false, pdfToCome = false) => withAiContext({ userId, source: 'portal' },
    () => intakeBill(pdf, name, userId, 'ai', batchId, 'portal', isCard ? { forCard: account.id } : { forAccounts, designated, pageSaved, pdfToCome }));
  // A browser that looks like the Chrome it is (scrapers/browser.ts), with the
  // saved cookies restored. The agent reads pages as text: images, video and
  // fonts only cost memory (a 512MB worker ran out with Chrome on a heavy portal).
  let remote: Browser | null = null;
  // The PDFs the owner's Chrome downloaded in this session, collected from the API (services/connector.ts).
  // The session on the owner's computer now in use: a new one after a reconnect.
  let liveWs: string | null = connector?.wsUrl ?? null;
  const remoteFiles = async (): Promise<Buffer[]> => {
    if (!connector) return [];
    const r = await fetch(filesUrlFor(liveWs ?? connector.wsUrl)).then(x => x.json() as Promise<{ files?: { data: string }[] }>);
    return (r.files ?? []).map(f => Buffer.from(f.data, 'base64'));
  };
  // What the server saw end the session, and whether the computer runs an old connector.
  const dropNote = async (): Promise<string> => {
    let note = '';
    let agent: string | null = null;
    try {
      const r = await fetch(filesUrlFor(liveWs ?? connector!.wsUrl)).then(x => x.json() as Promise<{ drop?: string | null; dropAgent?: string | null }>);
      if (r.drop) note += ` What happened: ${r.drop}.`;
      agent = r.dropAgent ?? null;
    } catch { /* the server is unreachable too */ }
    // The copy that dropped, else the device seen last. A drop blanks lastSeenAt, and Postgres puts blanks first
    // when sorting newest first: an old device on the account said "an older version" of the one that ran.
    if (!agent) agent = (await db.connectorDevice.findFirst({ where: { userId }, orderBy: { lastSeenAt: { sort: 'desc', nulls: 'last' } }, select: { agent: true } }).catch(() => null))?.agent ?? null;
    const v = Number(agent?.match(/connector v(\d+)/)?.[1] ?? 0);
    if (agent && v < CONNECTOR_VERSION) note += ' The connector on that computer is an older version that can stop on an error and not reconnect: download it again from Settings → AI usage → Fetch from your computer, and run the new one.';
    return note;
  };
  // Why the owner's computer was not used although it is connected, for the status and the error.
  let connectorProblem = '';
  // The browser's memory from the last good run, put back. In a login's own window, only one saved
  // from such a window: an older one can be the whole of the owner's Chrome, the other login's sign-in in it.
  // Whether an old sign-in was put back in this browser: a sign-in the site then answers with its generic error is
  // tried once more with this site's cookies cleared (SDG&E's "unable to process your request").
  let restoredCookies = false;
  const restoreSaved = async (c: BrowserContext) => {
    if (!saved) return;
    try {
      const state = JSON.parse(decrypt(saved.stateEnc)) as { cookies?: Parameters<BrowserContext['addCookies']>[0]; own?: boolean };
      if (ownWindow && !state.own) return;
      const cookies = (state.cookies ?? []).filter(k => !BOT_COOKIE.test(k.name));
      await c.addCookies(cookies);
      if (cookies.length) restoredCookies = true;
    } catch (err) { console.warn('[PortalAgent] saved session not restored:', err instanceof Error ? err.message.split('\n')[0] : err); }
  };
  // This login's own window in the owner's Chrome: its own cookies, signed in as it was when it last ran
  // there, and closed with the run (Playwright disposes a context it made when it lets go of the browser).
  const ownContext = async (b: Browser): Promise<BrowserContext> => {
    const c = await b.newContext({ acceptDownloads: true, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
    await restoreSaved(c);
    return c;
  };
  // The computer's connection dropped as the run began and did not come back (firstPage): Sollux's own browser from here.
  let skipComputer = false;
  const prepare = async (http1 = false) => {
    let c: BrowserContext | null = null;
    if (connector && !http1 && !skipComputer) {
      try {
        say(`Connecting to ${connector.name}`);
        // A computer that stops answering must not hold the fetch: 45 seconds, then Sollux's own browser.
        const timeout = new Promise<never>((_, no) => setTimeout(() => no(new Error('no answer from the computer in 45 seconds')), 45_000));
        c = await Promise.race([timeout, (async () => {
          remote = await chromium.connectOverCDP(connector.wsUrl, { timeout: 30_000 });
          if (ownWindow) return await ownContext(remote);
          // The connector profile's own window, not a private one: what the owner
          // signs in to there by hand (a site that refuses the agent, a device
          // to trust) is what the agent finds signed in next time.
          return remote.contexts()[0] ?? await remote.newContext({ acceptDownloads: true, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
        })()]);
        where = ownWindow ? `On ${connector.name}, in a window for this login` : `On ${connector.name}`;
      } catch (err) {
        connectorProblem = `${connector.name} is connected but Sollux could not open its Chrome (${err instanceof Error ? err.message.split('\n')[0].slice(0, 120) : String(err)}), so this ran in Sollux's own browser.`;
        console.warn('[PortalAgent] connector browser unavailable, using the cloud one:', connectorProblem);
        await (remote as Browser | null)?.close().catch(() => {}); remote = null; c = null;
        where = "Sollux's browser (couldn't reach your computer)";
      }
    }
    if (!c) {
      c = await launchPortalContext(profileDir, { http1 });
      if (!connector) where = "Sollux's browser (your computer isn't connected)";
    }
    // A fresh bot score every run: none from the profile on disk, none from the database.
    // The owner's own Chrome keeps its own sign-ins and its standing with each
    // site: restoring saved cookies over them signed SDG&E out mid-session, and
    // clearing its bot-check cookie each run brought on reCAPTCHA. Images stay
    // too — a captcha the owner solves there needs them.
    if ((remote as Browser | null) && c === (remote as Browser | null)!.contexts()[0]) return c;
    // A login's own window there: its sign-in is back (ownContext), and images stay for a captcha the owner solves.
    if ((remote as Browser | null) && ownWindow) return c;
    await c.clearCookies({ name: BOT_COOKIE }).catch(() => {});
    await restoreSaved(c);
    await c.route('**/*', r => (['image', 'media', 'font'].includes(r.request().resourceType()) ? r.abort() : r.continue())).catch(() => {});
    return c;
  };
  let ctx = await prepare();
  /**
   * The run's first tab. On the owner's computer: a tab of its own, closed afterwards; the window stays.
   * The connection to the computer can drop the moment the run attaches: Cox's fetch failed there with
   * Playwright's "browserContext.newPage: Target page, context or browser has been closed", before any
   * other step and outside the wait that rides out a drop later in the run (reopen). Wait for the
   * computer to reconnect for up to 90 seconds, as later; not back, Sollux's own browser, saying why.
   */
  const firstPage = async (): Promise<Page> => {
    if (!remote) return ctx.pages()[0] ?? ctx.newPage();
    try { return await ctx.newPage(); }
    catch (err) { if (!BROWSER_GONE.test(err instanceof Error ? err.message : String(err))) throw err; }
    say(`Lost the connection to ${connector!.name} as the fetch began — waiting for it to reconnect`);
    const why = await dropNote();
    for (const until = Date.now() + 90_000; Date.now() < until;) {
      if (opts.cancelled && await opts.cancelled().catch(() => false)) throw new Error('Cancelled by you.');
      await new Promise(r => setTimeout(r, 3000));
      const c = await connectorFor(userId);
      if (!c) continue;
      const b = await chromium.connectOverCDP(c.wsUrl, { timeout: 15_000 }).catch(() => null);
      if (!b) continue;
      try {
        const next = ownWindow ? await ownContext(b)
          : b.contexts()[0] ?? await b.newContext({ acceptDownloads: true, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
        const p = await next.newPage();
        remote = b; liveWs = c.wsUrl; ctx = next;
        say(`${connector!.name} is back — carrying on`);
        return p;
      } catch { await b.close().catch(() => {}); }
    }
    connectorProblem = `${connector!.name} lost its connection to Sollux as the fetch began and was not back within 90 seconds, so this ran in Sollux's own browser.${why}`;
    console.warn('[PortalAgent] connector dropped at the start, using the cloud one:', connectorProblem);
    await (remote as Browser | null)?.close().catch(() => {});
    remote = null; liveWs = null; skipComputer = true;
    ctx = await prepare();
    where = "Sollux's browser (your computer's connection dropped)";
    return ctx.pages()[0] ?? ctx.newPage();
  };
  let page = await firstPage();
  // Sollux's own browser closing under the run (out of memory): nothing more can be done in it.
  let ctxClosed = false;
  ctx.on('close', () => { ctxClosed = true; });
  // A PDF a page downloaded by itself in Sollux's own browser (an embedded bill viewer), outside any download the
  // agent asked for: kept, and filed like one that finished late (cameDown). On the owner's computer the connector
  // hands such files over (remoteFiles). `capturing`: a download the agent asked for is capturePdf's.
  const strays: Buffer[] = [];
  let capturing = false;
  const onStray = (d: Download) => {
    if (capturing || remote) return;
    void d.path().then(p => (p ? fs.promises.readFile(p) : null)).then(b => { if (b && b.subarray(0, 1024).includes('%PDF-')) strays.push(b); }).catch(() => {});
  };
  page.on('download', onStray);
  // Every tab this run opened or the site opened for it, oldest first.
  const runPages: Page[] = [page];
  let tabsAtAction = 1;
  const onNewTab = (p: Page) => { runPages.push(p); p.on('download', onStray); };
  ctx.on('page', onNewTab);
  // A site that moves the sign-in to a new tab and closes the old one (Blue
  // Shield's 2-step page): carry on in the newest tab still open, instead of
  // stopping because "the tab closed".
  const follow = async () => {
    if (!page.isClosed()) return;
    // The newest tab this run saw, else any open tab on the provider's site.
    const next = runPages.filter(p => !p.isClosed()).pop()
      ?? ctx.pages().filter(p => !p.isClosed() && (() => { try { return allowed.has(rootOf(new URL(p.url()).hostname)); } catch { return false; } })()).pop();
    if (next) { page = next; await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {}); }
  };
  const shutdown = async () => {
    ctx.off('page', onNewTab);
    if (remote) {
      for (const p of runPages) await p.close().catch(() => {});
      await ctx.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await (remote as Browser | null)?.close().catch(() => {});
    } else await ctx.close().catch(() => {});
  };
  // Cancel: checked every few seconds; closing the browser ends whatever it
  // is waiting on (a page load, a click), and every loop below stops on it.
  let cancelled = false;
  const watch = opts.cancelled ? setInterval(() => {
    void opts.cancelled!().then(c => { if (c && !cancelled) { cancelled = true; void shutdown(); } }).catch(() => {});
  }, 3000) : null;
  // A portal that resets HTTP/2 from automated browsers (Mohela) is opened again without it.
  const openStart = async () => {
    try { return await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }); }
    catch (err) {
      if (!isHttp2Reset(err)) throw err;
      console.log(`[PortalAgent] ${start.hostname} reset HTTP/2 — opening it again without`);
      await ctx.close().catch(() => {});
      ctx = await prepare(true);
      page = ctx.pages()[0] ?? await ctx.newPage();
      return page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
  };
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const secrets = [password, username];
  // More accounts, more room: each one is a switch, a history page and its downloads.
  const deadline = Date.now() + RUN_MS + (n - 1) * 3 * 60_000;
  const costCap = RUN_MAX_USD + (n - 1) * 0.35;
  let code: string | null = null;
  // A code was entered this run: the device may now be trusted, so keep the browser's memory.
  let usedCode = false;
  // Codes already typed: a second request must bring a new one.
  const triedCodes = new Set<string>();
  let triedLinks = 0;
  // Why the last email search came up empty, for the error the owner sees.
  let mailNote = '';
  const runStartedAt = Date.now();
  // When the page was last acted on (a click, a sign-in, Enter): a code sent
  // because of it arrives after this. Searching from the run's start (less 30s)
  // picked up a code an earlier run had asked for — Westlake typed 168168,
  // the code from the run before, and the portal counted it as a wrong try.
  let actedAt = runStartedAt;
  // After an action: let the page settle, then show it as it is now (saves a look step).
  // The page as Claude last saw it, and whether giving up has been second-guessed yet.
  let lastPage = '';
  let rechecked = false;
  let triedHome = false;
  let askedCaptcha = false;
  // Got past the sign-in (a code accepted, or a sign-in that left no password
  // box): an error page after this is the site's own trouble — a bill viewer
  // that fails — not the site turning the browser away. Nationwide's run signed
  // in, reached the accounts page and was then reported as "bot protection".
  let signedIn = false;
  /**
   * Keep the browser's sign-in (its cookies, the trusted-device one with them) for this login's accounts:
   * at the end of a good run, and as soon as the run is signed in — a login's own window in the owner's
   * Chrome goes with the connection when it drops (a deploy restarts Sollux), and a reconnect then put back
   * the sign-in from before the run and had to sign in and ask for another code.
   */
  const keepSignIn = async (): Promise<void> => {
    try {
      const state = await ctx.storageState();
      const cookies = state.cookies.filter(k => !BOT_COOKIE.test(k.name));
      // A login's own window holds this login's sign-in alone: marked, so only that is put back there.
      const stateEnc = encrypt(JSON.stringify(ownWindow ? { cookies, own: true } : { cookies }));
      // The same login's other accounts share the sign-in (and its trusted device).
      for (const id of [sessionKey, ...others.map(o => o.id)]) {
        const row = await db.portalSession.upsert({ where: { utilityAccountId: id }, create: { utilityAccountId: id, stateEnc }, update: { stateEnc } });
        if (id === sessionKey) saved = row;
      }
    } catch (err) { console.warn('[PortalAgent] session not saved:', err instanceof Error ? err.message.split('\n')[0] : err); }
  };
  // Where the run was once signed in (a reconnect goes back there), and whether the sign-in was kept yet.
  let resumeUrl: string | null = null;
  let keptEarly = false;
  // The step the run was first signed in at (the steps left are counted from it), the step now, and whether
  // an ended sign-in has been sent back to the login already this run.
  let signedInStep: number | null = null;
  let stepNow = 0;
  let backFromEnded = false;
  // Whether this run has itself submitted the password: only then can a rejection be this run's.
  let submittedLogin = false;
  // Told once to sign in past a leftover error; a second bad_login is taken as given.
  let triedLoginFix = false;
  // Several accounts on the login: told once to open the ones it finished without visiting.
  let toldAccounts = false;
  // Told once to look for the statement PDF before saving the bill's page (a portal that may give one).
  let toldToExplore = false;
  // Accounts whose activity page was noted this run (services/providerActivity.ts): once each.
  const activityNoted = new Set<string>();
  // Where in the recorded steps the first real statement PDF came down; whether a page was saved.
  let pdfStepAt: number | null = null;
  // The click that gave that first PDF: kept as the saved route's last step, so the next run downloads with it (lib/fetchRoute.ts).
  let pdfTarget: Target | null = null;
  let savedPage = false;
  const reviewedFor = new Set<string>();
  // The PDFs downloaded this run, by content, with the date each was taken for.
  const pdfsSeen = new Map<string, string>();
  let repeats = 0;
  // Statements that finished downloading on the owner's computer after the
  // click that asked for them had stopped waiting: filed, not dropped.
  // What each PDF this run saved turned out to be, by its content, and which came down by themselves: a click
  // that brings the same file again is told what it was. Rincon del Diablo's View bill page downloads its PDF
  // as it opens (the connector's Chrome downloads PDFs rather than showing them); the agent's Download click
  // then brought the same file and was told "the same PDF as one already downloaded — try a different row",
  // and it went looking through Account detail and Transactions for the statement it already had.
  const savedAs = new Map<string, string>();
  const lateHashes = new Set<string>();
  // The statements filed this run, in order, for the saved route's own check (routeGotTheBill).
  const filedResults: IntakeResult[] = [];
  let lateNote = '';
  const fileLate = async (pdfs: Buffer[]): Promise<void> => {
    const said: string[] = [];
    for (const pdf of pdfs) {
      const hash = crypto.createHash('sha256').update(pdf).digest('hex');
      if (pdfsSeen.has(hash) || run.downloads >= maxDownloads) continue;
      pdfsSeen.set(hash, `late download ${pdfsSeen.size + 1}`);
      lateHashes.add(hash);
      run.downloads++;
      const r: IntakeResult = await fileOne(pdf, `${account.providerName.replace(/[^\w]+/g, '_')}_statement_${run.downloads}.pdf`, forAccounts.length === 1 ? forAccounts[0].id : undefined).catch(err => ({ outcome: 'error' as const, error: String(err) }));
      if (r.outcome === 'filed') { run.filed++; run.filedFor![r.utilityAccountId] = (run.filedFor![r.utilityAccountId] ?? 0) + 1; (run.filedList ??= []).push({ accountId: r.utilityAccountId, statementDate: r.statementDate, amount: r.amount, was: r.was }); if (r.statementDate) pdfsSeen.set(hash, r.statementDate); }
      else if (r.outcome === 'card') { run.filed++; run.filedFor![r.cardId] = (run.filedFor![r.cardId] ?? 0) + 1; }
      else if (r.outcome === 'review') { run.review++; review.push(r.reviewItem); }
      else if (r.outcome !== 'error') run.applied++;
      filedResults.push(r);
      const words = filedWords(r);
      savedAs.set(hash, words);
      said.push(words);
    }
    if (!said.length) return;
    // A PDF that came down with a page is the statement reached: the way to that page is the route to it.
    if (pdfStepAt == null) pdfStepAt = steps.length;
    navDone = true;
    const one = said.length === 1;
    lateNote = `${one ? 'A statement PDF' : `${said.length} statement PDFs`} came down by ${one ? 'itself' : 'themselves'} (the page opened ${one ? 'it' : 'them'}, or an earlier click finished) and ${one ? 'was' : 'were'} saved: ${said.join('; ')}. Do not download ${one ? 'it' : 'them'} again.`;
  };
  /** PDFs that came down without a download click since the last check: filed, and lateNote says what they were. */
  const cameDown = async (): Promise<void> => {
    const got = strays.splice(0);
    if (remote) got.push(...(await remoteFiles().catch(() => [] as Buffer[])).filter(b => b.subarray(0, 1024).includes('%PDF-')));
    if (got.length) await fileLate(got);
  };
  let reconnected = false;
  /**
   * The browser itself went away mid-run — the owner's computer slept, the
   * connector stopped, or its Chrome window was closed. Every later step
   * failed with "Target page, context or browser has been closed" and the run
   * spent its steps on a dead browser. Reconnect once while the computer is
   * still online (starting again at the sign-in page); otherwise say why and stop.
   * Returns true when back, a message to stop with, or null when the browser is fine.
   */
  const reopen = async (retry = true): Promise<true | string | null> => {
    if (remote) {
      if ((remote as Browser).isConnected()) return null;
      const gone = `The Chrome on ${connector!.name} stopped answering partway through and did not come back within 90 seconds — the computer went to sleep, the connector program stopped, or that Chrome window was closed. Nothing was changed; press Fetch now again once it is back.`;
      // Usually it is Sollux restarting for an update: the computer reconnects
      // to the new server within seconds. Keep trying for up to 90 seconds.
      if (!retry || reconnected || cancelled) return `${gone}${await dropNote()}`;
      reconnected = true;
      say(`Lost the connection to ${connector!.name} — waiting for it to reconnect`);
      let again: Awaited<ReturnType<typeof connectorFor>> = null;
      for (const until = Date.now() + 90_000; !cancelled && Date.now() < until;) {
        await new Promise(r => setTimeout(r, 3000));
        const c = await connectorFor(userId);
        if (!c) continue;
        const b = await chromium.connectOverCDP(c.wsUrl, { timeout: 15_000 }).catch(() => null);
        if (b) { remote = b; again = c; break; }
      }
      if (!again || !remote) return `${gone}${await dropNote()}`;
      try {
        say(`${connector!.name} is back — carrying on`);
        liveWs = again.wsUrl;
        // A login's own window went with the connection: a new one, from its saved sign-in.
        ctx = ownWindow ? await ownContext(remote as Browser)
          : (remote as Browser).contexts()[0] ?? await (remote as Browser).newContext({ acceptDownloads: true, viewport: { width: 1366, height: 900 }, locale: 'en-US' });
        ctx.on('page', onNewTab);
        page = await ctx.newPage();
        runPages.push(page); tabsAtAction = runPages.length;
        // Signed in before it dropped: the sign-in was kept (keepSignIn), so back to the page it was on.
        await page.goto(signedIn && resumeUrl ? resumeUrl : loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
        lastPage = await describe(page, secrets);
        return true;
      } catch { return gone; }
    }
    return ctxClosed ? "Sollux's browser closed unexpectedly partway through (it may have run out of memory). Nothing was changed; press Fetch now to try again." : null;
  };
  // The tabs this run opened that are still open on a web page, oldest first.
  const openTabs = () => runPages.filter(p => !p.isClosed() && /^https?:/.test(p.url()));
  // How many of this run's tabs the agent has been shown. A site can open its
  // signed-in tab long after the click: Nationwide's sign-in ran a minute-long
  // Akamai check, then opened the account in a new tab while the agent's tab
  // fell back to the sign-in page — and the run was reported as bot protection.
  let tabsShown = 1;
  /** A tab opened since the agent last looked: work there (the site moved on to it). */
  const toNewTab = async (): Promise<string> => {
    if (runPages.length <= tabsShown) return '';
    const fresh = runPages.slice(tabsShown).filter(p => !p.isClosed() && /^https?:/.test(p.url()) && !/\.pdf(\?|$)/i.test(p.url())).pop();
    tabsShown = runPages.length;
    if (!fresh || fresh === page) return '';
    await fresh.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    page = fresh;
    return ' The site opened a new tab; you are now on that tab.';
  };
  /** The open tabs, listed under the page when there is more than one. */
  const tabsNote = async (): Promise<string> => {
    const open = openTabs();
    if (open.length <= 1) return '';
    const lines = await Promise.all(open.map(async (p, i) => `[tab ${i + 1}] ${new URL(p.url()).hostname} — ${(await p.title().catch(() => '')).slice(0, 60)}${p === page ? '  ← you are here' : ''}`));
    return `\n\nOpen tabs (switch_tab to change):\n${lines.join('\n')}`;
  };
  const after = async (what: string) => {
    // The next step opened in a new tab (a link, or a sign-in button): work there.
    await page.waitForTimeout(500);
    tabsAtAction = runPages.length;
    await follow();
    what += await toNewTab();
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(800);
    lastPage = await describe(page, secrets);
    // A statement PDF the page downloaded by itself (an embedded bill viewer): filed now, and said.
    await cameDown().catch(() => {});
    if (lateNote) { what = `${what} ${lateNote}`; lateNote = ''; }
    if (!signedIn && await looksSignedIn(page, lastPage)) signedIn = true;
    if (signedIn && !AUTH_STEP_URL.test(page.url())) {
      resumeUrl = page.url();
      signedInStep ??= stepNow;
      // Signed in (after a code, often): kept at once, so a dropped connection does not cost another code —
      // never from a page still part of signing in, which would keep a half-finished sign-in.
      if (!keptEarly) { keptEarly = true; void keepSignIn(); }
    }
    // An earlier sign-in that ended or was never finished: back to the login, without spending a step.
    if (!signedIn && !backFromEnded && (SESSION_ENDED_URL.test(page.url()) || SESSION_ENDED_TEXT.test(lastPage.slice(0, 2500)))) {
      backFromEnded = true;
      say('The site ended an earlier sign-in — opening the login again');
      await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await page.waitForTimeout(1200);
      lastPage = await describe(page, secrets);
      what = `${what} The site then showed that an earlier sign-in had ended or was not finished, so Sollux opened the login page again: sign in from here.`;
    }
    return `${what}\n\n${lastPage}${await tabsNote()}`;
  };

  const cardLast4 = account.accountNumber ? String(account.accountNumber).slice(-4) : '';
  const system = `${isCard
    ? `You operate a web browser for a property owner to collect their credit card statements from ${account.providerName}'s website. The card is ${account.cardName ?? 'their card'}${cardLast4 ? ` ending ${cardLast4}` : ''}.`
    : `You operate a web browser for a property owner to collect their statements from ${account.providerName}'s customer portal — any bill they track: utilities, phone and internet, insurance, loans and mortgages, HOA dues. The ${accountLine(forAccounts[0])}.`}
This is the owner's own account, signed in with the owner's own login at the owner's request. Notices shown to everyone before signing in — a government "authorized use only" warning (student-loan servicers), a cookie banner, an "I understand / Accept / Continue" on such a notice — are addressed to the account holder, who is the owner: acknowledge them and carry on. That is not agreeing to anything new on the account.
${others.length ? `This login holds several of the owner's accounts. Fetch every one of them in this one visit — sign in once, then for each account open it (account picker, "switch account", or a list of accounts) and its billing / statement history, and download each statement PDF dated after its date, newest first:
- ${accountLine(forAccounts[0])}: after ${since ?? 'the last 12 months'}
${othersFrom.map(o => `- ${accountLine(forAccounts.find(f => f.id === o.id)!)}: after ${o.from ?? 'the last 12 months'}`).join('\n')}
The site may number the accounts differently from the owner's bills (SDG&E's account picker shows the bill's number without its last digit): find each by its number first, else by its service address. Give download_statement and save_page_as_statement the account's ending as listed here (account) for each one, so it is filed to that account. At most ${maxDownloads} downloads in all. An account the portal does not list is not an error: say so and carry on. Finish with outcome done when every listed account is checked, and fill in accounts with each one's result (downloaded, nothing_new, not_listed, or not_checked if you did not get to it) — an account is only nothing_new if you opened its own statement history.` : lookup ? `Goal: this account's bills are found on the biller's lookup page you start on, by account number and the name on the bill — never by signing in. Do not open a sign-in or register page, even if one is offered. Sollux fills in the lookup fields and presses Search for you where it can; otherwise fill them with fill_account_number (part 'customer' for a Customer ID field, 'name' for a name field), then open the invoices / bill history and download each statement PDF dated after ${since ?? 'the last 12 months'} — newest first, at most ${MAX_DOWNLOADS}. If the lookup shows the bills but offers no statement PDF (Tyler Munis self service shows each bill as a page, not a document), open each bill dated after ${since ?? 'the last 12 months'} — its bill or charges detail, showing the amount, due date and charges — and call save_page_as_statement on it with that bill's date; if there is only an account summary with the current bill, save that. A "ZIP Code" / "Mailing ZIP Code" field takes fill_account_number part 'zip'; a policy number field takes the full number, spaces and all. If an "I'm not a robot" box is there, call tick_captcha, then press Next / Search. A make-a-payment page (an insurer's, the California FAIR Plan's) shows what is due once the policy is found: save that page with save_page_as_statement, giving the due date it shows as statementDate (today's date if it shows none) — and go no further: never choose a payment amount or method, or enter any payment details. If the lookup says the account was not found, finish with blocked and quote what it said. If there is nothing newer, finish with outcome done.` : isCard ? `Goal: log in, open this card's statements ("Statements", "Statements & documents", "Documents", "View statements"), and ${since ? `download each monthly statement PDF with a closing date after ${since} — newest first, at most ${MAX_DOWNLOADS}` : 'download the newest monthly statement PDF only — older ones are brought in separately'}; give download_statement the statement's closing date. ${cardLast4 ? `If the login holds several cards, open the one ending ${cardLast4} and download only its statements.` : ''} If there is nothing newer, finish with outcome done.` : NO_PDF_PORTALS.test(start.hostname) ? `Goal: log in and open the bills (Utility Billing → Manage / View & Pay Bills, with Show Past Bills). This site shows each bill as a page, not a PDF: for each bill dated after ${since ?? 'the last 12 months'} — every one, the newest too, even if it was issued today — open its Bill Details and call save_page_as_statement with that bill's date (its Bill Date). At most ${MAX_DOWNLOADS}. If there is nothing newer, finish with outcome done.` : `Goal: log in, open the billing / statement history, and download each statement PDF dated after ${since ?? 'the last 12 months'} — newest first, at most ${MAX_DOWNLOADS}. If there is nothing newer, finish with outcome done.`}
${wantedNote}${routeFor(start.hostname) ? `On this site (${routeFor(start.hostname)!.name}): ${routeFor(start.hostname)!.route}\n` : ''}Rules: use fill_login for credentials (you never see them). If the portal offers where to send a verification code, choose email over text or a phone call. If it emails a sign-in link instead of a code, call open_emailed_link (the owner is never asked for it); if none arrives, finish with no_code. When a code has been sent, call ask_owner_for_code (it reads the code from the owner's email, or asks the owner), then type_code. Pass any "Remember this device", "Trust this browser", "Keep me signed in" or "Don't ask again" checkbox as rememberRef so the next visit is not asked again. Never pay, enroll, change settings, accept offers or send messages. If a "Verify you are human" / "I'm not a robot" checkbox is on the page, call tick_captcha before submitting. If the page you start on asks for an account number (a bill lookup), use fill_account_number there rather than going to the sign-in. If the sign-in stays blocked by such a check, look for a way in without signing in — "Pay as guest", "Quick pay", "View bill", "Find my account" — and use fill_account_number (with the property's ZIP code if asked); statements found that way count the same. If a captcha still blocks you (a picture puzzle, or the check keeps failing), finish with captcha (on the owner's own computer they may solve it, and you are then shown the page to carry on). If the login you submit is rejected, finish with bad_login. An "incorrect username or password" message already on the page before you have submitted anything is left over from an earlier visit: sign in anyway, once. If a code you entered is rejected, ask_owner_for_code once more for a fresh one; after a second rejection finish with no_code — never start the login over.
Once you are signed in (you see the account, a greeting, a Log out button), an error after that — a bill viewer that fails, "unable to process your request" on one page — is not the site refusing the browser: go back and try another way to the statements ("View bill", "Billing history", "Documents", "View policy documents", "Statements"), and finish with blocked, saying which page failed, only when none works. Before signing in: if the site refuses the browser itself (Access Denied, "invalid request", "unable to process your request" right after submitting the sign-in, a bot check), finish with turned_away at once: never submit the login a second time — each retry makes the site more suspicious and can lock the owner's account.
If the portal says a statement's PDF is not available yet ("not available at this time", "try again later") for a bill from the last ten days, save that bill's page with save_page_as_statement (its own bill date) so the bill is on file — Sollux comes back for the PDF and it replaces the page — then carry on with the other bills. Every bill dated after the one on file is wanted: do not stop at the first.
If the portal has no statement documents at all (premium financing, some lenders), use save_page_as_statement on each account's payment schedule / history page, and on its main summary page when that shows an amount due or fees due (late fee, NSF fee) — so new fees are caught on every fetch.
Always end with the finish tool, never with a message. If the page seems gone or closed, call look: the browser follows the site to its newest tab. Each action returns the page as it is afterwards, and the first message shows the page you start on: do not call look after them. Fill and submit in one step (submitRef). A typical visit is: fill_login (with submit), code if asked, open billing/statements, download, finish — aim for under 10 steps. Go straight for the bill: View bill, Billing history, Statements, Documents. Account-management pages (Add or remove accounts, Profile, Contact preferences, Payment methods, Member services, Paperless settings) never hold statements: do not open them to check anything. Each statement saved is reported with its date, amount and whether it was new — once every bill dated after the one on file is saved (or the newest is already on file), finish. When several accounts are listed, choose the one matching the account number, else the address. The account number is what identifies the account: the address a portal shows is often the owner's mailing address, not the property's, so an account whose number matches is the right one whatever address it shows.`;
  // Every step that changed the page, in order: replayed ones and Claude's.
  // The ones before the first download become the recipe for next time.
  const steps: RecipeStep[] = [];
  // The page's address after each of those steps ('' for a replayed one): detours are taken out by it (withoutDetours).
  const stepUrls: string[] = [];
  let navDone = false;
  const recipe = lookup ? null : await loadRecipe(account.id, host, { ownOnly: ownWindow });
  // The way in and to the statement, and the click that gave its PDF last time (the route's last step).
  const navSteps = recipe ? recipe.steps.filter(st => st.tool !== 'download') : [];
  const routeEnd = recipe?.steps.find((st): st is Extract<RecipeStep, { tool: 'download' }> => st.tool === 'download') ?? null;
  // Tried once a run: the site's generic error right after a sign-in, with an old saved sign-in put back in the browser.
  let clearedStale = false;
  const clearAndReopen = async (): Promise<void> => {
    clearedStale = true;
    say('The site answered the sign-in with an error — clearing its old saved sign-in and opening the login again');
    for (const root of allowed) {
      const domain = new RegExp(`(^|\\.)${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
      await ctx.clearCookies({ domain }).catch(() => {});
    }
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(1200);
    lastPage = await describe(page, secrets).catch(() => '');
  };
  const staleSignIn = async (): Promise<boolean> => !clearedStale && restoredCookies && SITE_ERROR_TEXT.test(lastPage.slice(0, 3000)) && !(await looksSignedIn(page, lastPage));
  // Where the agent took over, for taking detours out of what it did (the steps before are the replayed route).
  let aiFrom = 0, aiBaseUrl = '';
  // The saved route brought in the bill that was due: no AI step at all.
  let fastDone = false;

  try {
    // Say which browser this is, so a run that was turned away shows why.
    say(`Opening ${start.hostname}`);
    const res = await openStart();
    // Refused before any sign-in (Safeco's and Nelnet's Access Denied): nothing for Claude to do.
    const title = await page.title().catch(() => '');
    if (res?.status() === 403 || /access denied|forbidden|attention required/i.test(title)) {
      throw Object.assign(new Error(`${start.hostname} answered ${res?.status() ?? ''} "${title || 'Access Denied'}" before any sign-in.`), { turnedAway: true });
    }
    let opening = "Start. The browser is open on the provider's login page (or its home page — find Sign in from there).";
    if (lookup) {
      say('Filling in the bill lookup');
      const f = await fillLookup(page, fullNumber, lookupName, customerId, lookupZip);
      if (f.missing.includes('customer number') && !customerId) throw new Error('The lookup page asks for a customer ID: add it on the account (Edit → Customer ID), then Sync again.');
      // Nothing to look up without it: stop here, not on whatever page Claude would try next.
      if (f.missing.includes('name on the bill') && !lookupName) throw new Error('The lookup page asks for the name on the bill: add it on the account (Name on the bill), then Sync again.');
      if (f.missing.includes('ZIP code') && !lookupZip) throw new Error('The lookup page asks for the mailing ZIP code: add it on the account (Portal login → Mailing ZIP code), then Sync again.');
      if (f.searched) say('Searching for the bills');
      opening = `Start. The browser is on ${account.providerName}'s bill lookup page. `
        + (f.filled.length ? `Sollux filled in ${f.filled.join(' and ')}${f.searched ? ' and pressed Search' : ''}. ` : 'Sollux could not match the lookup fields by their labels: fill them with fill_account_number. ')
        + (f.captcha ? 'A "Verify you are human" / "I\'m not a robot" check is on the page: call tick_captcha, then press Search / Next. ' : '')
        + `Carry on to the invoices from here.\n\n${lastPage = await describe(page, secrets)}`;
    }
    if (recipe) {
      say(`Replaying the saved route (${navSteps.length} steps, no AI)`);
      let done = await replay(page, navSteps, { username, password }, h => allowed.has(rootOf(h)));
      await follow();
      lastPage = await describe(page, secrets).catch(() => '');
      // SDG&E answered the replayed sign-in with "unable to process your request": the old sign-in put back in
      // the browser, not the password. Its cookies cleared, the route is replayed once more on a clean slate.
      if (done < navSteps.length && await staleSignIn()) {
        await clearAndReopen();
        say(`Replaying the saved route again (${navSteps.length} steps, no AI)`);
        done = await replay(page, navSteps, { username, password }, h => allowed.has(rootOf(h)));
        await follow();
        lastPage = await describe(page, secrets).catch(() => '');
      }
      run.replayed = done;
      steps.push(...navSteps.slice(0, done));
      stepUrls.push(...navSteps.slice(0, done).map(() => ''));
      try { const h = new URL(page.url()).hostname; if (h) allowed.add(rootOf(h)); } catch { /* about:blank */ }
      if (done === navSteps.length) {
        // The route's last click may have opened the bill in a tab of its own.
        if (await toNewTab()) lastPage = await describe(page, secrets).catch(() => '');
        // A replay that ran to the end has not necessarily signed in (the site
        // may have answered Access Denied): only a page showing the account says so.
        signedIn = await looksSignedIn(page, lastPage);
        opening = "Start. A previous run's steps were replayed: the browser should be signed in and on the page with the statement history (below). Download what is new — or finish if nothing is.";
        // The bill the route leads to, brought in without the AI: a PDF the page downloads as it opens, else the
        // click that gave the PDF last time. Done when it is the bill that was due and nothing is missing before it.
        if (!others.length && !isCard) {
          await page.waitForTimeout((remote as Browser | null) ? 2500 : 1000);
          await cameDown();
          if (!filedResults.length && routeEnd) {
            const el = await findTarget(page, routeEnd.target, 6000);
            if (el) {
              say(`Downloading the statement the saved route leads to ("${routeEnd.target.label.slice(0, 40)}", no AI)`);
              let pdf: Buffer | null = null;
              capturing = true;
              try { pdf = await capturePdf(ctx, page, () => el.click({ timeout: 10000 }), (remote as Browser | null) ? remoteFiles : undefined, fileLate); } catch { /* the agent takes over */ } finally { capturing = false; }
              const hash = pdf ? crypto.createHash('sha256').update(pdf).digest('hex') : '';
              if (pdf && !pdfsSeen.has(hash)) {
                pdfsSeen.set(hash, `statement ${pdfsSeen.size + 1}`);
                run.downloads++;
                const r: IntakeResult = await fileOne(pdf, `${account.providerName.replace(/[^\w]+/g, '_')}_statement_${run.downloads}.pdf`, account.id).catch(err => ({ outcome: 'error' as const, error: String(err) }));
                if (r.outcome === 'filed') { run.filed++; run.filedFor![r.utilityAccountId] = (run.filedFor![r.utilityAccountId] ?? 0) + 1; (run.filedList ??= []).push({ accountId: r.utilityAccountId, statementDate: r.statementDate, amount: r.amount, was: r.was }); if (r.statementDate) pdfsSeen.set(hash, r.statementDate); }
                else if (r.outcome === 'review') { run.review++; review.push(r.reviewItem); reviewedFor.add(account.id); }
                else if (r.outcome !== 'error') run.applied++;
                filedResults.push(r);
                savedAs.set(hash, filedWords(r));
              }
              if (pdf) { navDone = true; if (pdfStepAt == null) { pdfStepAt = steps.length; pdfTarget = routeEnd.target; } }
            }
          }
          lateNote = '';
          if (filedResults.length) {
            const mine = filedResults.filter((r): r is Extract<IntakeResult, { outcome: 'filed' }> => r.outcome === 'filed' && r.utilityAccountId === account.id)
              .sort((a, b) => String(b.statementDate ?? '').localeCompare(String(a.statementDate ?? '')))[0];
            const dates = (await db.statement.findMany({ where: { utilityAccountId: account.id, isScheduled: false, statementDate: { lte: new Date() } }, orderBy: { statementDate: 'desc' }, take: 6, select: { statementDate: true } }).catch(() => [])).map(r => r.statementDate);
            if (mine && routeGotTheBill({ since, got: mine.statementDate, was: mine.was, cycleDays: cycleDaysOf(dates) })) {
              fastDone = true;
              run.summary = `Replayed the saved route and brought in ${filedWords(mine)} — the bill that was due, with no AI steps.`;
              run.resultsById = { [account.id]: 'downloaded' };
              if (forAccounts[0].last4) run.accountResults = { [forAccounts[0].last4]: 'downloaded' };
            } else {
              opening = `${opening} Before you were asked, Sollux replayed the saved route and this came down and was saved: ${filedResults.map(filedWords).join('; ')}. Get any other bill dated after ${since ?? 'the last 12 months'} that is not on file yet, or finish if there is none — do not download that one again.`;
            }
          }
        }
      } else {
        await recipeWorked(recipe.key, false);
        opening = `Start. A previous run's steps were replayed but the site has changed at step ${done + 1} of ${navSteps.length}; the browser is wherever that left it (possibly the login page; below). Carry on to the statements.`;
      }
    }
    // The software behind the page the browser landed on (a portal's own footer: "Powered by Paymentus"),
    // and what runs on it have learned.
    try {
      const landed = vendorOf(new URL(page.url()).hostname, lastPage || await describe(page, secrets).catch(() => ''));
      if (landed && !landed.key.startsWith('site:') && landed.key !== vendor?.key) { vendor = landed; playbook = await playbookFor(vendor); }
    } catch { /* about:blank */ }
    const learned = lookup ? null : playbookNote(playbook);
    if (learned) opening = `${opening}\n\n${learned}`;
    // The page itself goes with the first message: every run used to spend its first step on "look".
    if (!lookup && !fastDone) {
      if (!lastPage) { await toNewTab(); lastPage = await describe(page, secrets).catch(() => ''); }
      // Opened on a page saying an earlier sign-in ended (Nelnet's unfinished two-factor): back to the login first.
      if (!signedIn && !backFromEnded && (SESSION_ENDED_URL.test(page.url()) || SESSION_ENDED_TEXT.test(lastPage.slice(0, 2500)))) {
        backFromEnded = true;
        say('The site ended an earlier sign-in — opening the login again');
        await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
        await page.waitForTimeout(1200);
        lastPage = await describe(page, secrets).catch(() => '');
        opening = `${opening}\n\nThe site first showed that an earlier sign-in had ended or was not finished, so Sollux opened the login page again: sign in from here.`;
      }
      opening = `${opening}\n\n${lastPage}${await tabsNote()}`;
    }
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: opening }];
    aiFrom = steps.length;
    aiBaseUrl = page.url();
    const stepLimit = (recipe && run.replayed === navSteps.length ? MAX_STEPS : MAX_STEPS_FIRST) + (n - 1) * 10;
    // Room after a late sign-in: at least STEPS_AFTER_SIGN_IN from it, never past the absolute limit.
    const limit = () => Math.min(MAX_STEPS_ABSOLUTE, Math.max(stepLimit, signedInStep != null ? signedInStep + STEPS_AFTER_SIGN_IN : 0));
    for (let step = 0; !fastDone && step < limit() && Date.now() < deadline && !cancelled; step++) {
      stepNow = step;
      if ((run.costUsd ?? 0) >= costCap) { run.error = `Stopped after spending $${(run.costUsd ?? 0).toFixed(2)} without finishing — the portal needs a look.`; break; }
      // Cached: each step resends the run so far, and reads it back at a tenth of the price.
      const res = await meteredCreate(client, 'portal-agent', { ...paramsFor(PRIMARY_MODEL, { maxTokens: 1500, system, messages, cache: true }), tools: lookup ? LOOKUP_TOOLS : TOOLS });
      run.aiSteps = (run.aiSteps ?? 0) + 1;
      run.costUsd = (run.costUsd ?? 0) + costOf(PRIMARY_MODEL, res.usage);
      const uses = res.content.filter((c): c is Anthropic.ToolUseBlock => c.type === 'tool_use');
      messages.push({ role: 'assistant', content: res.content });
      // Stopping with a note instead of finish is not a finished fetch: Blue
      // Shield's run wrote "the browser session has been fully terminated" and
      // was shown as a success.
      if (!uses.length) {
        const note = res.content.map(c => (c.type === 'text' ? c.text : '')).join('').replace(/\s+/g, ' ').trim();
        run.error = `The agent stopped without finishing: ${note.slice(0, 400) || 'no reason given'}`;
        break;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      let finished = false;
      for (const u of uses) {
        const i = u.input as any;
        // The element numbered [ref] by the last look, in whichever frame it is in.
        const el = (ref: number) => refLocator(page, ref);
        let content: Anthropic.ToolResultBlockParam['content'] = 'ok';
        let rec: RecipeStep | null = null;
        let recAfter: RecipeStep | null = null; // the submit click that fill_login made
        if (u.name === 'download_statement' || u.name === 'save_page_as_statement' || u.name === 'finish') navDone = true;
        const n = `Step ${step + 1}`;
        if (u.name === 'look') say(`${n}: reading the page${await page.title().then(t => (t ? ` "${t.slice(0, 60)}"` : '')).catch(() => '')}`);
        else if (u.name === 'click') {
          // What it clicks, as the page described it when the element has no label of its own (a bare checkbox).
          const label = await targetOf(page, i.ref).then(t => t?.label ?? '').catch(() => '')
            || (lastPage.match(new RegExp(`\\[${Number(i.ref)}\\]([^\\n]*)`))?.[1] ?? '').replace(/\s+/g, ' ').trim();
          say(`${n}: clicking${label ? ` "${label.slice(0, 50)}"` : ''}`);
        }
        else if (u.name === 'fill_login') say(`${n}: signing in`);
        else if (u.name === 'switch_tab') say(`${n}: switching to tab ${i.tab}`);
        else if (u.name === 'fill_account_number') say(`${n}: looking up the bill by account number`);
        else if (u.name === 'save_page_as_statement') say(`${n}: saving this page as the statement (${String(i.statementDate ?? '').slice(0, 20)})`);
        else if (u.name === 'download_statement') say(`${n}: downloading a statement${i.statementDate ? ` (${String(i.statementDate).slice(0, 20)})` : ''}`);
        else if (u.name === 'goto') say(`${n}: opening ${String(i.url).replace(/^https?:\/\//, '').slice(0, 60)}`);
        else if (u.name === 'type_code') say(`${n}: entering the verification code`);
        else if (u.name === 'type') say(`${n}: typing`);
        else if (u.name === 'select') say(`${n}: choosing "${String(i.label).slice(0, 40)}"`);
        else if (u.name === 'ask_owner_for_code') say(`${n}: the portal sent a verification code`);
        else if (u.name === 'tick_captcha') say(`${n}: ticking "Verify you are human"`);
        else if (u.name === 'open_emailed_link') say(`${n}: the portal emailed a sign-in link — looking for it in your email`);
        if (['click', 'fill_login', 'fill_account_number', 'press', 'type', 'select', 'goto', 'type_code'].includes(u.name)) { actedAt = Date.now(); tabsAtAction = runPages.length; }
        await follow();
        try {
          if (!navDone) {
            if (u.name === 'click' || u.name === 'type' || u.name === 'select') {
              const target = await targetOf(page, i.ref);
              if (target) rec = u.name === 'click' ? { tool: 'click', target } : u.name === 'type' ? { tool: 'type', target, text: String(i.text ?? '') } : { tool: 'select', target, label: String(i.label) };
            } else if (u.name === 'fill_login') {
              const pass = i.passwordRef != null ? await targetOf(page, i.passwordRef) : null;
              const user = i.usernameRef != null ? await targetOf(page, i.usernameRef) : null;
              if (pass || user) rec = { tool: 'fill_login', ...(pass ? { pass } : {}), ...(user ? { user } : {}) } as RecipeStep;
              const submit = i.submitRef != null ? await targetOf(page, i.submitRef) : null;
              if (submit) recAfter = { tool: 'click', target: submit };
            } else if (u.name === 'press') rec = { tool: 'press', key: String(i.key) };
          }
          switch (u.name) {
            case 'look': { const moved = await toNewTab(); lastPage = await describe(page, secrets); content = `${moved ? `${moved.trim()}\n\n` : ''}${lastPage}${await tabsNote()}`; break; }
            case 'switch_tab': {
              const t = openTabs()[Number(i.tab) - 1];
              if (!t) { content = `No tab ${i.tab}.${await tabsNote()}`; break; }
              page = t; await page.bringToFront().catch(() => {});
              content = await after(`Now on tab ${i.tab}.`);
              break;
            }
            case 'screenshot': content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: (await page.screenshot({ type: 'png', scale: 'css' })).toString('base64') } }]; break;
            case 'click': {
              const before = lastPage;
              await el(i.ref).click({ timeout: 10000 });
              content = await after('Clicked.');
              // A click that changes nothing, said plainly: Westlake's run spent
              // a dozen steps clicking an option card that never took.
              // A lookup account never signs in: a click that lands on a sign-in page is undone.
              if (lookup && await onSignIn(page)) {
                await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
                content = await after('That opened a sign-in page, which this account never uses: the browser is back on the lookup page. Fill it in (fill_account_number) and press Search.');
                break;
              }
              if (lastPage === before) content = `Clicked, but nothing on the page changed. If that was an option card or a custom checkbox, click its text or the box itself (or press Space on it); if a Continue button stays disabled, something above it still needs choosing. Do not click the same thing again.\n\n${lastPage}`;
              break;
            }
            case 'type':
              await el(i.ref).fill(String(i.text ?? ''));
              if (i.submit) await el(i.ref).press('Enter');
              content = await after(i.submit ? 'Typed and submitted.' : 'Typed.'); break;
            case 'select': await el(i.ref).selectOption({ label: String(i.label) }); content = await after('Selected.'); break;
            case 'fill_account_number': {
              if (i.part === 'customer' && !customerId) { content = 'No customer ID is saved for this account: finish with blocked and say "Add the Customer ID (Edit on the account)".'; break; }
              if (i.part === 'name' && !lookupName) { content = 'No name on the bill is saved for this account: finish with blocked and say "Add the name on the bill (Portal login on the account)".'; break; }
              if (i.part === 'zip' && !lookupZip) { content = 'No ZIP code is saved for this account or its property: finish with blocked and say "Add the mailing ZIP code (Portal login on the account)".'; break; }
              if (i.part !== 'name' && i.part !== 'customer' && i.part !== 'zip' && !fullNumber) { content = 'No full account number is saved for this account — sign in instead, or finish with blocked.'; break; }
              const parts = fullNumber.split(/[\s-]+/).filter(Boolean);
              const value = i.part === 'name' ? lookupName : i.part === 'customer' ? customerId : i.part === 'zip' ? lookupZip : i.part === 'first' ? parts[0] : i.part === 'second' ? (parts[1] ?? parts[0]) : fullNumber;
              await el(i.ref).fill(value);
              if (i.submitRef != null) await el(i.submitRef).click({ timeout: 10000 });
              const what = i.part === 'zip' ? 'ZIP code' : i.part === 'name' ? 'Name' : i.part === 'customer' ? 'Customer ID' : 'Account number';
              content = await after(i.submitRef != null ? `${what} entered and submitted.` : `${what} entered.`);
              break;
            }
            case 'fill_login': {
              if (i.usernameRef == null && i.passwordRef == null) { content = 'Give usernameRef and/or passwordRef.'; break; }
              // The fields are checked before anything is typed: the password went into the
              // username box when the password ref pointed at it (the username typed, then
              // cleared, then the password typed over it), and the site rejected the sign-in.
              // The boxes are found on the page by code (findLoginBoxes); Claude's refs are only
              // a fallback when the page has none it recognises.
              const found = await findLoginBoxes(page, i.passwordRef != null);
              let fields: { user: Locator | null; pass: Locator | null };
              if (found.pass || (i.passwordRef == null && found.user)) {
                fields = { user: i.usernameRef != null ? found.user : null, pass: i.passwordRef != null ? found.pass : null };
              } else {
                const r = await loginFields(page, i.usernameRef != null ? el(i.usernameRef) : null, i.passwordRef != null ? el(i.passwordRef) : null);
                if ('error' in r) { content = r.error; break; }
                fields = r;
              }
              if (fields.user && !(await putInBox(page, fields.user, username, false))) { content = 'The username would not stay in its box, so nothing was submitted.'; break; }
              if (fields.pass && !(await putInBox(page, fields.pass, password, true))) { content = 'The password would not go into the password box, so nothing was submitted.'; break; }
              // Still the username in its box, and something in the password box — else not submitted.
              if (fields.user && (await fields.user.inputValue().catch(() => '')) !== username) {
                await fields.user.fill(username).catch(() => {});
                if ((await fields.user.inputValue().catch(() => '')) !== username) { content = 'The username did not stay in its box, so nothing was submitted. Look at the page again and give the right refs.'; break; }
              }
              if (fields.pass && (await fields.pass.inputValue().catch(() => '')).length !== password.length) {
                await fields.pass.fill(password).catch(() => {});
                if ((await fields.pass.inputValue().catch(() => '')).length !== password.length) { content = 'The password did not go into the password box, so nothing was submitted. Look at the page again and give the right refs.'; break; }
              }
              if (i.rememberRef != null) await el(i.rememberRef).check({ timeout: 3000 }).catch(() => el(i.rememberRef).click({ timeout: 3000 }).catch(() => {}));
              if (i.submitRef != null) await clickLikeAPerson(page, el(i.submitRef));
              if (i.submitRef != null && fields.pass) submittedLogin = true;
              content = await after(i.submitRef != null ? 'Signed in details entered and submitted.' : 'Entered.');
              if (i.passwordRef != null && i.submitRef != null && await looksSignedIn(page, lastPage)) signedIn = true;
              // The site's generic error straight after the sign-in, with an old sign-in put back in this browser.
              if (i.submitRef != null && fields.pass && await staleSignIn()) {
                await clearAndReopen();
                content = `Signed in details entered and submitted, but the site answered with its generic error ("unable to process your request"). That comes from the old sign-in Sollux had kept for this login, not from the password: Sollux cleared this site's saved cookies and opened the login page again. Sign in once more with fill_login. If the same error comes back, finish with turned_away.\n\n${lastPage}${await tabsNote()}`;
              }
              break;
            }
            case 'press': await page.keyboard.press(String(i.key)); content = await after(`Pressed ${i.key}.`); break;
            case 'goto': {
              const url = new URL(String(i.url), page.url());
              if (url.protocol !== 'https:' || !allowed.has(rootOf(url.hostname))) { content = 'Refused: only the provider\'s own site.'; break; }
              if (lookup && SIGN_IN_URL.test(url.pathname)) { content = 'Refused: this account is found with the lookup page, never by signing in.'; break; }
              await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
              if (lookup && await onSignIn(page)) {
                await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
                content = await after('That is a sign-in page, which this account never uses: the browser is back on the lookup page. Fill it in (fill_account_number) and press Search.');
                break;
              }
              if (!navDone) rec = { tool: 'goto', url: url.toString() };
              content = await after('Opened.');
              break;
            }
            case 'note_account_activity': {
              // The provider's own record of which charge each payment went on: a payment put on a newer charge,
              // or not credited, alerts the owner (services/providerActivity.ts). Nothing to click.
              if (isCard) { content = 'Not for a card — carry on.'; break; }
              const whose = forAccounts.length === 1 ? forAccounts[0].id : whichAccount(i.account, forAccounts)?.id;
              if (!whose) { content = 'Which account is this activity for? Call note_account_activity again with account set to its last 4.'; break; }
              if (activityNoted.has(whose)) { content = 'Already noted for this account — carry on.'; break; }
              activityNoted.add(whose);
              const credits = await import('../services/providerActivity');
              const checked = await credits.checkProviderActivity(userId, whose, credits.cleanActivity(i)).catch(err => { console.warn('[Credits] activity check failed:', err?.message ?? err); return null; });
              const wrong = checked?.findings.filter(f => f.kind === 'misapplied' || f.kind === 'not_credited').length ?? 0;
              content = `Noted${checked ? ` — ${wrong ? `${wrong} payment(s) not on the right charge; the owner is told` : 'every payment on the right charge'}` : ''}. Carry on with the statements.`;
              break;
            }
            case 'save_page_as_statement':
            case 'download_statement': {
              if (run.downloads >= maxDownloads) { content = `Limit of ${maxDownloads} reached — finish.`; break; }
              // A portal that has given statement PDFs before has one for this bill too, if not yet: its
              // page is not the statement. SoCalGas's "View My Bill" said "Your PDF bill is not available
              // at this time" the night the bill was dated; saved as the statement, it stood in for the
              // PDF with no charges, no usage, and Sollux never came back for the PDF.
              // A bill out in the last ten days whose PDF is not ready yet is saved as a stand-in, so the
              // bill is on file today; the PDF replaces it when it comes. An older bill's PDF is there: download it.
              // Before a page stands in for the statement, one look for the PDF: City of Oceanside's View Bill
              // page was saved while its PDF sat behind Pay Bill. Not where pages are the statement (Tyler
              // self service, a lookup's make-a-payment page, an insurer's or lender's schedule) or where
              // runs on the software found no PDF three times.
              if (u.name === 'save_page_as_statement' && !toldToExplore && !isCard && !lookup && !NO_PDF_PORTALS.test(start.hostname)
                && !['INSURANCE', 'LOAN'].includes(String((account as { category?: string }).category ?? '')) && exploreBeforePage(playbook)) {
                toldToExplore = true;
                content = 'Not saved yet. Before saving this page as the statement, look for the statement PDF: open the billing links you have not opened yet this run — Pay Bill, Statements, Bill History, Documents, Paperless, View Bill PDF, Recent Invoices — and download the PDF with download_statement if one is there (never make a payment). If none of them gives a PDF, call save_page_as_statement again on the bill\'s page.';
                break;
              }
              const givesPdfs = u.name === 'save_page_as_statement' && !isCard && await portalGivesPdfs(forAccounts.map(a => a.id), start.hostname);
              if (givesPdfs) {
                const billDay = /^\d{4}-\d{2}-\d{2}$/.test(String(i.statementDate ?? '')) ? new Date(`${i.statementDate}T12:00:00Z`).getTime() : NaN;
                const recent = Number.isFinite(billDay) && Date.now() - billDay < 10 * 864e5 && billDay - Date.now() < 5 * 864e5;
                if (!recent) {
                  content = "This portal gives statement PDFs, and this bill is more than ten days old, so its PDF is there: download it with download_statement rather than saving the page. (A bill from the last ten days whose PDF is not out yet can be saved as a page — give its own bill date.)";
                  break;
                }
              }
              const got = [...pdfsSeen.values()].join(', ') || 'none yet';
              // Already on file for that date: nothing to click for. A saved
              // page is always read again — its fees change after the bill.
              const day = u.name === 'download_statement' && /^\d{4}-\d{2}-\d{2}$/.test(String(i.statementDate ?? '')) ? new Date(`${i.statementDate}T12:00:00Z`) : null;
              // Only the account this statement is for: on a login with several, another
              // account's bill a day apart is not this one (one IID account's statement
              // passed for the other's, dated a day later, which was never downloaded).
              const whose = forAccounts.length === 1 ? forAccounts[0].id : whichAccount(i.account, forAccounts)?.id;
              const onFile = day && !isCard ? await db.statement.findMany({ where: { utilityAccountId: { in: whose ? [whose] : forAccounts.map(a => a.id) }, isScheduled: false, statementDate: { gte: new Date(day.getTime() - 36e5 * 36), lte: new Date(day.getTime() + 36e5 * 36) } }, select: { utilityAccountId: true, pdfS3Key: true, statementDate: true, rawDataJson: true } }) : [];
              // On file with its PDF, or an older month on file without one (only the newest may still need its PDF).
              // The portal's page saved in its place is not the PDF: the PDF is still wanted.
              // A recent bill known only from its email still wants its PDF, newer bills or not (pdfStillWanted).
              const settled = await Promise.all(onFile.map(async r => (!!r.pdfS3Key && !(r.rawDataJson as Record<string, unknown> | null)?.pageSaved) || (!pdfStillWanted(r) && !!(await db.statement.findFirst({ where: { utilityAccountId: r.utilityAccountId, isScheduled: false, statementDate: { gt: new Date(r.statementDate.getTime() + 36e5 * 36), lte: new Date() } }, select: { id: true } })))));
              // A card's statement for that closing date (a few days either way), saved with its PDF.
              if (day && isCard) {
                const near = await db.cardStatement.findMany({ where: { cardId: account.id, closingDate: { gte: new Date(day.getTime() - 3 * 864e5), lte: new Date(day.getTime() + 3 * 864e5) } }, select: { documents: true, fromEmail: true } });
                settled.push(near.some(s => !s.fromEmail && Array.isArray(s.documents) && s.documents.length > 0));
              }
              if (day && settled.some(Boolean)) {
                if (!whose) {
                  // Several accounts and none named: the date alone cannot say whose it is.
                  const holders = [...new Set(onFile.filter((_, k) => settled[k]).map(r => forAccounts.find(a => a.id === r.utilityAccountId)?.last4 || '?'))];
                  content = `A statement dated about ${i.statementDate} is on file for account ending ${holders.join(' / ')}. If this one is that account's, move on; if it is another account's, call download_statement again with account set to its last 4. Downloaded this run: ${got}.`;
                  break;
                }
                content = `The ${i.statementDate} statement is already on file — not downloaded. Downloaded this run: ${got}. Move to an older or newer one, or finish.`;
                break;
              }
              // What is clicked, read before the click changes the page: the route's last step if it gives the first PDF.
              const clicked = u.name === 'download_statement' ? await targetOf(page, i.ref).catch(() => null) : null;
              let pdf: Buffer | null;
              if (u.name === 'save_page_as_statement') pdf = await pageAsPdf(page);
              else {
                capturing = true;
                try { pdf = await capturePdf(ctx, page, () => el(i.ref).click({ timeout: 10000 }), (remote as Browser | null) ? remoteFiles : undefined, fileLate); }
                finally { capturing = false; }
              }
              const late = lateNote ? `${lateNote} ` : '';
              lateNote = '';
              if (!pdf) { content = `${late}No PDF came back from that click. Try the link that opens or downloads the statement itself.`; break; }
              // The same file again (Blue Shield's past bills gave one PDF over
              // and over; the run read it ten times and ran out of steps):
              // not read again, and the agent is told so.
              const hash = crypto.createHash('sha256').update(pdf).digest('hex');
              if (pdfsSeen.has(hash) && lateHashes.has(hash)) {
                // It came down by itself when the page opened, and was saved then: this click is the way to it.
                if (clicked && pdfTarget == null && pdfStepAt === steps.length) pdfTarget = clicked;
                content = `That statement had already come down by itself when the page opened, and was saved: ${savedAs.get(hash)}. Nothing more to do with this link — go on to any other bill that is new, or finish.`;
                break;
              }
              if (pdfsSeen.has(hash)) {
                repeats++;
                if (repeats >= 3) {
                  // The third time: stop here, keeping what came in.
                  finished = true;
                  run.summary = run.downloads
                    ? `Downloaded ${run.downloads} statement${run.downloads === 1 ? '' : 's'} (${got}); the site kept giving the same PDF after that, so the fetch stopped there.`
                    : '';
                  if (!run.downloads) run.error = 'The site gave the same PDF every time — the agent could not reach the statements themselves.';
                  content = 'Stopped: the same PDF three times.';
                  break;
                }
                content = `${late}That is the same PDF as one already downloaded this run (${savedAs.get(hash) ?? pdfsSeen.get(hash)}) — not saved again. Downloaded this run: ${got}. This link does not give a different statement: try a different row, or finish.`;
                break;
              }
              pdfsSeen.set(hash, String(i.statementDate ?? `statement ${pdfsSeen.size + 1}`));
              run.downloads++;
              // The way to the first real PDF is what the playbook keeps (this click is the next recorded step).
              if (u.name === 'download_statement' && pdfStepAt == null) { pdfStepAt = steps.length; pdfTarget = clicked; }
              if (u.name === 'save_page_as_statement') savedPage = true;
              const name = `${account.providerName.replace(/[^\w]+/g, '_')}_${String(i.statementDate ?? run.downloads).replace(/[^\w-]+/g, '_')}.pdf`;
              // The account the agent had open: a document that prints no number Sollux can
              // match (an Eternal Hills contract page) is filed to it instead of going to review.
              const designated = whose;
              const r = await fileOne(pdf, name, designated, u.name === 'save_page_as_statement', givesPdfs);
              if (r.outcome === 'filed') { run.filed++; run.filedFor![r.utilityAccountId] = (run.filedFor![r.utilityAccountId] ?? 0) + 1; (run.filedList ??= []).push({ accountId: r.utilityAccountId, statementDate: r.statementDate, amount: r.amount, was: r.was }); }
              else if (r.outcome === 'card') { run.filed++; run.filedFor![r.cardId] = (run.filedFor![r.cardId] ?? 0) + 1; }
              else if (r.outcome === 'review') { run.review++; review.push(r.reviewItem); if (designated) reviewedFor.add(designated); }
              else if (r.outcome === 'error') content = `Saved, but: ${r.error}`;
              else run.applied++;
              filedResults.push(r);
              savedAs.set(hash, filedWords(r));
              if (r.outcome === 'filed' && r.statementDate) pdfsSeen.set(hash, r.statementDate);
              // What it was, with its date: the agent can tell from it whether anything newer is left to get.
              if (content === 'ok') content = `${late}Saved: ${filedWords(r)}. Downloaded this run: ${[...pdfsSeen.values()].join(', ')}.`;
              break;
            }
            case 'ask_owner_for_code': {
              if (triedCodes.size >= 2) { content = 'Two codes have been rejected — finish with no_code.'; break; }
              const mailHost = new URL(page.url()).hostname || start.hostname;
              // Only mail sent after the action that made the portal send the code (a little slack for clocks).
              const since = new Date(Math.max(runStartedAt, actedAt) - 10_000);
              const report: MailReport = { inboxes: [], errors: [], fromPortal: 0 };
              // A Fetch the owner pressed shows the code box at once: the code is
              // taken from the email or from the owner, whichever comes first, so
              // nobody waits on an email search that cannot find it.
              if (opts.interactive) await askOwner(String(i.prompt).slice(0, 300));
              say(opts.interactive ? 'Looking for the code in your email — or type it in the box' : 'Looking for the verification code in your email');
              let stop = false, keepLooking = false;
              const fromEmail = findEmailedCode(userId, { since, host: mailHost, providerName: account.providerName, timeoutMs: 120_000, exclude: [...triedCodes], report, stop: () => (stop && !keepLooking) || cancelled }).catch(() => null)
                .then(v => { if (!v && !stop && opts.interactive) say(`${mailMiss(report, mailHost, since)} Waiting for you to type the code.`); return v ? { code: v, by: 'email' } : null; });
              const fromOwner = (async () => {
                if (!opts.interactive) return null;
                const until = Date.now() + CODE_WAIT_MS;
                while (!stop && !cancelled && Date.now() < until) {
                  await new Promise(r => setTimeout(r, 3000));
                  const answer = await ownerAnswer();
                  if (answer) return { code: decrypt(answer), by: 'owner' };
                }
                return null;
              })();
              const got = await new Promise<{ code: string; by: string } | null>(resolve => {
                let left = 2;
                const settle = (v: { code: string; by: string } | null) => { if (v) resolve(v); else if (--left === 0) resolve(null); };
                void fromEmail.then(settle); void fromOwner.then(settle);
              });
              // Set before stop, so the inbox search never sees one without the other.
              keepLooking = !isCard && got?.by === 'owner';
              stop = true;
              if (opts.interactive) await askOwner(null);
              // Who gives this login's code: Sollux from the inbox, or only the owner (texted, or sent to an inbox
              // Sollux cannot read). An account whose code only the owner can give is not fetched unattended
              // (services/fetchScheduler.ts): it waits in Needs you for a Fetch now while they are there.
              // Typed by the owner before the inbox search finished: the search carries on quietly, and only a
              // code that never shows up in the inbox makes it the owner's to give.
              if (!isCard) {
                const ids = [account.id, ...others.map(o => o.id)];
                if (keepLooking) void fromEmail.then(v => learnCodeFrom(ids, v ? 'EMAIL' : 'OWNER'));
                else void learnCodeFrom(ids, got ? 'EMAIL' : 'OWNER');
              }
              if (got) {
                code = got.code.trim(); secrets.push(code); usedCode = true;
                content = got.by === 'email' ? 'The code arrived by email. Use type_code.' : 'The owner gave the code. Use type_code.';
                say(got.by === 'email' ? 'Found the code in your email — entering it' : 'Got your code — entering it');
              } else {
                mailNote = mailMiss(report, mailHost, since);
                content = `No code: ${mailNote}${opts.interactive ? ' The owner did not type one within 5 minutes either.' : ' Nobody is watching a scheduled run.'} Finish with no_code.`;
              }
              break;
            }
            case 'open_emailed_link': {
              if (triedLinks >= 2) { content = 'Two emailed links have been tried — finish with no_code.'; break; }
              triedLinks++;
              // Only mail sent since this fetch began, from the portal itself.
              const linkHost = new URL(page.url()).hostname || start.hostname, linkSince = new Date(Math.max(runStartedAt, actedAt) - 10_000);
              const linkReport: MailReport = { inboxes: [], errors: [], fromPortal: 0 };
              const link = await findEmailedLink(userId, { since: linkSince, host: linkHost, providerName: account.providerName, timeoutMs: 120_000, report: linkReport }).catch(() => null);
              if (!link) { mailNote = mailMiss(linkReport, linkHost, linkSince); content = `No sign-in link: ${mailNote} Finish with no_code.`; break; }
              secrets.push(link);
              usedCode = true; // signed in by email: keep the browser's memory like after a code
              say('Found the sign-in link in your email — opening it');
              await page.goto(link, { waitUntil: 'domcontentloaded', timeout: 45000 });
              content = await after('Opened the emailed sign-in link.');
              break;
            }
            case 'tick_captcha': {
              if (!(await tickCaptcha(page))) { content = await after('There is no checkbox check on this page.'); break; }
              content = await after(await captchaPassed(page)
                ? 'Ticked the check: it passed. Carry on (press Search / Next / Sign in).'
                : 'Ticked the check. If it passed (no error, or a green tick), carry on; if a picture puzzle or "complete the security check" remains, finish with captcha.');
              break;
            }
            case 'type_code': {
              if (!code) { content = 'No code yet — call ask_owner_for_code.'; break; }
              await fillCode(el(i.ref), code);
              triedCodes.add(code);
              if (i.rememberRef != null) await el(i.rememberRef).check({ timeout: 3000 }).catch(() => el(i.rememberRef).click({ timeout: 3000 }).catch(() => {}));
              if (i.submitRef != null) await el(i.submitRef).click({ timeout: 10000 });
              content = await after(i.submitRef != null ? 'Code entered and submitted.' : 'Code entered.');
              if (i.submitRef != null && await looksSignedIn(page, lastPage)) signedIn = true;
              code = null; // used: a rejected code is never typed again
              break;
            }
            case 'finish':
              // An "incorrect username or password" already on the page when the run
              // began is left over from an earlier visit: this run has not been
              // rejected until it has submitted the login itself.
              if (i.outcome === 'bad_login' && !submittedLogin && !!password && !triedLoginFix) {
                triedLoginFix = true;
                content = 'You have not submitted the login in this run. An error already on the sign-in page is left over from an earlier visit: sign in with fill_login (once), and finish with bad_login only if that is rejected.';
                break;
              }
              // Signed in in another tab (the site moved the account there):
              // carry on there instead of giving up on the tab left behind.
              if (['turned_away', 'blocked', 'captcha'].includes(String(i.outcome))) {
                const moved = await toNewTab();
                let other: Page | undefined;
                for (const t of openTabs()) {
                  if (t === page && !moved) continue;
                  const txt = await describe(t, secrets).catch(() => '');
                  if (await looksSignedIn(t, txt)) other = t;
                }
                if (other) {
                  page = other; signedIn = true;
                  content = await after('Not finished: another tab is signed in to the account — you are now on that tab. Carry on to the statements from here.');
                  break;
                }
              }
              // A captcha on the owner's own computer, with the owner watching:
              // they can tick it in that Chrome window. Wait for it once.
              // A human check on the owner's own computer, with the owner watching.
              // Cloudflare fails even a person's tick while software drives the
              // window (City of Imperial: "Verification failed"), so the agent lets
              // go of it, asks the owner to tick it (and sign in or search if they
              // like), then takes the window back.
              // The same for a site that refuses the automated sign-in (Akamai's
              // "Access Denied" on Nationwide): the owner signs in by hand in that
              // window and the agent carries on from the account. The sign-in stays
              // in that Chrome, so later fetches usually start signed in.
              const refusedSignIn = String(i.outcome) === 'turned_away' && !signedIn;
              if ((String(i.outcome) === 'captcha' || refusedSignIn) && (remote as Browser | null) && opts.interactive && !askedCaptcha) {
                askedCaptcha = true;
                const host = new URL(page.url()).hostname;
                // A login's own window closes with the connection: Sollux keeps hold of it, and the owner works in it as it is.
                if (!ownWindow) {
                  ctx.off('page', onNewTab);
                  await (remote as Browser | null)?.close().catch(() => {});
                  remote = null;
                }
                const site = rootOf(host) || start.hostname;
                const win = ownWindow ? `the Chrome window Sollux opened for this login on ${connector!.name}` : `the Chrome window on ${connector!.name}`;
                const prompt = refusedSignIn
                  ? `Sign in to ${site} yourself in ${win} — the site refused the automated sign-in — then press Done.`
                  : `Tick "Verify you are human" in ${win} — sign in or search there too if you like — then type done here.`;
                await askOwner(prompt);
                say(prompt);
                const until = Date.now() + CODE_WAIT_MS;
                let done = false;
                while (!done && !cancelled && Date.now() < until) {
                  await new Promise(r => setTimeout(r, 3000));
                  done = !!(await ownerAnswer());
                }
                await askOwner(null);
                // The owner's tab on the site — signing in can move to another
                // host on it (login.nationwide.com → cam.nationwide.com) or another
                // tab: the signed-in one first, else the newest on the site.
                const tabOnSite = async (pages: Page[]): Promise<Page | undefined> => {
                  const onSite = pages.filter(p => { try { return rootOf(new URL(p.url()).hostname) === rootOf(host); } catch { return false; } });
                  let tab = onSite[onSite.length - 1];
                  for (const p of onSite) if (await looksSignedIn(p, await describe(p, secrets).catch(() => ''))) tab = p;
                  return tab;
                };
                let tab: Page | undefined;
                if (ownWindow) {
                  // Still this run's own window.
                  if (!cancelled) tab = (await tabOnSite(ctx.pages())) ?? (page.isClosed() ? undefined : page);
                } else {
                  // Take the window back: the owner's tab on the portal, as they left it.
                  const again = await connectorFor(userId);
                  if (again && !cancelled) {
                    remote = await chromium.connectOverCDP(again.wsUrl, { timeout: 30_000 }).catch(() => null);
                    if (remote) liveWs = again.wsUrl;
                    const back = remote?.contexts()[0];
                    tab = back ? await tabOnSite(back.pages()) : undefined;
                    if (back && tab) { ctx = back; ctx.on('page', onNewTab); }
                  }
                }
                if (tab) {
                  page = tab; if (!runPages.includes(tab)) runPages.push(tab); tabsShown = runPages.length;
                  lastPage = await describe(page, secrets).catch(() => '');
                  if (done && await looksSignedIn(page, lastPage)) signedIn = true;
                  content = done
                    ? `Not finished: the owner ${refusedSignIn ? 'signed in by hand' : 'dealt with the check'} in the window${refusedSignIn ? '' : ' (and may have signed in or searched)'}. Carry on from here to the statements — do not sign in again.\n\n${lastPage}${await tabsNote()}`
                    : `The owner did not get to it in time. Finish with ${refusedSignIn ? 'turned_away' : 'captcha'}.\n\n${lastPage}`;
                  if (done) break;
                }
              }
              // Before giving up, look once more: T-Mobile flashes "Invalid
              // request, access denied" for a moment and then moves on to its
              // code page — the run stopped there with the code already sent.
              if (['turned_away', 'blocked', 'captcha'].includes(String(i.outcome)) && !rechecked) {
                rechecked = true;
                await page.waitForTimeout(5000);
                await page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
                const now = await describe(page, secrets).catch(() => lastPage);
                if (now !== lastPage) {
                  lastPage = now;
                  content = `Not finished: the page changed after a few seconds. If it now goes on (a code page, the account), carry on; otherwise finish again.\n\n${now}`;
                  break;
                }
              }
              // A saved deep sign-in link (Mohela's login.do?command=…, CRI's
              // auth page) can answer "invalid request" or "not available" when
              // not reached from the site itself: start once from the home page.
              if (['turned_away', 'blocked'].includes(String(i.outcome)) && !triedHome && !lookup) {
                triedHome = true;
                const home = (isCard ? account.home : findProvider(account.providerName, account.providerSlug)?.site) ?? `${start.origin}/`;
                try {
                  const h = new URL(home);
                  if (h.href !== page.url()) {
                    allowed.add(rootOf(h.hostname));
                    await page.goto(h.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
                    content = await after(`Not finished: the saved sign-in link may only work when reached from the site itself, so the browser is now on ${account.providerName}'s home page. Find Log in / Sign in here and carry on; if this is refused too, finish again.`);
                    break;
                  }
                } catch { /* the home page did not open either: finish */ }
              }
              // Several accounts on this login: "done" while one was never opened is not
              // done — Eternal Hills' run saved one contract and stopped without
              // switching to the second. Told once which ones are left.
              if (i.outcome === 'done' && others.length && !toldAccounts) {
                const said = new Map<string, string>(reportedResults(i.accounts));
                const left = forAccounts
                  .filter(a => !run.filedFor![a.id] && !reviewedFor.has(a.id) && !['nothing_new', 'not_listed'].includes(said.get(a.id) ?? ''));
                if (left.length) {
                  toldAccounts = true;
                  content = `Not finished: ${left.map(a => accountLine(a)).join('; ')} — ${left.length === 1 ? 'has' : 'have'} not been opened in this run. Switch to ${left.length === 1 ? 'it' : 'each'} (account picker, "switch account", a list of accounts or contracts — by its number, else its service address), open its statements or payment history, and download or save it with account set to its ending as listed. If ${left.length === 1 ? 'it is' : 'one is'} not on this login, finish with that account reported as not_listed; if there is nothing new, as nothing_new.`;
                  break;
                }
              }
              finished = true;
              run.ok = i.outcome === 'done';
              run.summary = String(i.summary ?? '').slice(0, 500);
              if (Array.isArray(i.accounts)) { const byId = reportedResults(i.accounts); run.resultsById = Object.fromEntries(byId); run.accountResults = byLast4(byId); }
              if (!run.ok) run.error = { bad_login: 'The portal rejected the username or password.', captcha: 'The portal showed a captcha the agent cannot solve — sync this one by email or upload.', no_code: `The portal asked for a verification code or sign-in link and none was found. ${mailNote || 'It may go to your phone.'}${opts.interactive ? '' : ' Press Fetch now to type it yourself.'}`, turned_away: 'turned_away', blocked: 'The agent could not get to the statements.' }[String(i.outcome)] + (run.summary ? ` ${run.summary}` : '');
              break;
            default: content = 'Unknown tool.';
          }
          if (rec) { steps.push(rec); stepUrls.push(page.url()); }
          if (recAfter) { steps.push(recAfter); stepUrls.push(page.url()); }
        } catch (err) {
          const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
          content = `Failed: ${why}`;
          if (!cancelled && BROWSER_GONE.test(why)) {
            const back = await reopen();
            if (back === true) content = signedIn && resumeUrl
              ? `The connection to the browser dropped partway through and came back. The sign-in was kept, and the browser is open again on the page you were on: carry on from here. Sign in again only if this page asks for it (and if it asks for a new code, ask_owner_for_code).\n\n${lastPage}`
              : `The browser closed partway through and was opened again on the sign-in page. Start over from here — the earlier steps did not finish.\n\n${lastPage}`;
            else if (back) { run.error = back; finished = true; }
          }
        }
        // A site the portal itself sent the browser to (its sign-in or billing
        // domain) becomes one the agent may open again.
        try { const h = new URL(page.url()).hostname; if (h) allowed.add(rootOf(h)); } catch { /* about:blank */ }
        results.push({ type: 'tool_result', tool_use_id: u.id, content });
      }
      messages.push({ role: 'user', content: results });
      if (finished) break;
      // The history is only ever appended to: editing an earlier turn would
      // throw away the cache for everything after it and cost more than it saves.
    }
    if (cancelled) run.error = 'Cancelled by you.';
    if (!run.summary && !run.error && run.downloads > 0) {
      // Statements came in before the steps ran out: that is a fetch, not a failure.
      run.summary = `Downloaded ${run.downloads} statement${run.downloads === 1 ? '' : 's'} (${[...pdfsSeen.values()].join(', ')}); stopped at the step limit before checking for more — press Fetch now to look again.`;
    } else if (!run.summary && !run.error) {
      // Where it got stuck, so the next look starts from there.
      const at = await page.title().catch(() => '');
      run.error = `The agent ran out of steps before finishing (last on ${at ? `"${at.slice(0, 80)}" — ` : ''}${page.url().slice(0, 120)}).`;
    }
    if (!run.error) run.ok = true;
    // Reached the statements: keep the way there for next time — the steps the agent added after a replayed
    // route too (a route replayed to the end used to be kept as it was, so the agent's way on from it was found
    // again on every run), without the detours, and with the click that gave the PDF at its end.
    if (run.ok && navDone && !lookup) {
      const replayedAll = !!recipe && run.replayed === navSteps.length;
      // Several accounts on the login: a switch to another account can look like a detour (back on the same page), so kept.
      const nav = others.length ? steps : withoutDetours(steps, stepUrls, aiFrom, aiBaseUrl);
      const end = pdfTarget ?? (replayedAll && steps.length === navSteps.length ? routeEnd?.target ?? null : null);
      const route: RecipeStep[] = end ? [...nav, { tool: 'download', target: end }] : nav;
      if (replayedAll && JSON.stringify(route) === JSON.stringify(recipe!.steps)) await recipeWorked(recipe!.key, true);
      else {
        await saveRecipe(account.id, host, route, { ownOnly: ownWindow });
        // A second login's route is its own: kept for each account it holds, whichever leads the next run.
        if (ownWindow) for (const o of others) await saveRecipe(o.id, host, route, { ownOnly: true });
      }
    }
  } catch (err) {
    run.error = cancelled ? 'Cancelled by you.' : err instanceof Error ? err.message.split('\n')[0] : String(err);
    if ((err as { turnedAway?: boolean })?.turnedAway) run.error = `turned_away ${run.error}`;
    else if (!cancelled && BROWSER_GONE.test(run.error ?? '')) {
      run.error = (await reopen(false).then(b => (typeof b === 'string' ? b : null), () => null)) ?? run.error;
    }
  } finally {
    if (watch) clearInterval(watch);
    // A download still finishing on the owner's computer when the run ended:
    // give it a few seconds and file it.
    if ((remote as Browser | null) && !cancelled) {
      for (let k = 0; k < 4; k++) {
        const pending = (await remoteFiles().catch(() => [] as Buffer[])).filter(b => b.subarray(0, 1024).includes('%PDF-'));
        if (pending.length) {
          const before = run.downloads;
          await fileLate(pending).catch(() => {});
          if (run.downloads > before) run.summary = `${run.summary ? `${run.summary} ` : ''}${run.downloads - before} more statement${run.downloads - before === 1 ? '' : 's'} finished downloading at the end and ${run.downloads - before === 1 ? 'was' : 'were'} saved.`;
          break;
        }
        await new Promise(r => setTimeout(r, 2500));
      }
    }
    if (cancelled) { run.ok = false; run.error = 'Cancelled by you.'; }
    // Keep the cookies after a good run, or once a code got us in (the trusted-device cookie).
    if (run.ok || usedCode) await keepSignIn();
    await shutdown();
    if (isCard) await db.cardLogin.update({ where: { cardId: account.id }, data: { lastRunAt: new Date(), mfaPrompt: null, mfaRequestedAt: null, mfaCodeEnc: null } }).catch(() => {});
    else await db.utilityAccount.update({ where: { id: account.id }, data: { lastAgentRunAt: new Date(), mfaPrompt: null, mfaRequestedAt: null, mfaCodeEnc: null } }).catch(() => {});
  }

  // Turned away (said so, or the summary shows it whatever outcome was picked):
  // say what it means, and hold scheduled fetches of this site for a while.
  const refused = !!run.error && (run.error.startsWith('turned_away') || TURNED_AWAY.test(`${run.error} ${run.summary}`));
  if (!run.ok && refused && signedIn) {
    // Signed in: say what went wrong after it, first, and hold nothing back.
    const detail = run.error!.replace(/^turned_away\s*/, '').replace(/^The agent could not get to the statements\.\s*/, '');
    run.error = `Signed in to ${account.providerName}, but the site showed an error on the way to the statements (not bot protection — the sign-in worked). ${detail}`;
  } else if (!run.ok && run.error && !/^Not tried/.test(run.error) && refused) {
    const until = Date.now() + TURNED_AWAY_MS;
    turnedAway.set(host, until);
    const detail = run.error.replace(/^turned_away\s*/, '').replace(/^The agent could not get to the statements\.\s*/, '');
    run.error = (remote as Browser | null)
      ? `${account.providerName} turned away the Chrome on ${connector!.name} too (bot protection, not your password). Sign in to ${start.hostname} by hand once in that Chrome window — the agent uses that sign-in next time — or bring its bills in by email or upload. ${detail}`
      : `${account.providerName} turned Sollux's browser away (bot protection, not your password); scheduled fetches wait until ${clock(until)} so the login isn't locked. If it keeps happening the site blocks cloud servers: turn on Fetch from your computer (Settings → AI usage), or bring its bills in by email or upload. ${detail}`;
  }

  // First, so it is not cut off where the error is shown short.
  if (!run.ok && connectorProblem && run.error) run.error = `${connectorProblem} ${run.error}`;

  if (review.length || run.filed) {
    const job = await db.driveImportJob.create({
      data: { userId, source: 'portal', folderName: `Portal · ${account.providerName}`, status: run.error ? 'PARTIAL' : 'SUCCESS', totalFiles: run.downloads, processedFiles: run.downloads, autoImported: run.filed, needsReviewJson: review as any, errorLog: run.error ?? null, finishedAt: new Date() },
    });
    run.jobId = job.id;
  }
  // What the run took, for its outcome and the portal's playbook (services/fetchOutcomes.ts).
  const clicks = (from: number, to: number) => steps.slice(from, to).flatMap(st => (st.tool === 'click' ? [st.target.label] : st.tool === 'select' ? [st.label] : []));
  const signedInAt = steps.map(st => st.tool).lastIndexOf('fill_login') + 1;
  run.vendor = vendor;
  try { run.host = new URL(page.url()).hostname || start.hostname; } catch { run.host = start.hostname; }
  run.via = where.startsWith('On ') ? 'COMPUTER' : 'CLOUD';
  run.route = { toPdf: pdfStepAt != null ? [...clicks(signedInAt, pdfStepAt), ...(pdfTarget ? [pdfTarget.label] : [])] : null, clicked: clicks(signedInAt, steps.length) };
  run.gotPdf = pdfStepAt != null;
  run.savedPage = savedPage;
  return run;
}

/** Store the code the owner typed, for the running agent to pick up. */
export async function submitPortalCode(accountId: string, code: string): Promise<void> {
  await db.utilityAccount.update({ where: { id: accountId }, data: { mfaCodeEnc: encrypt(code.trim()) } });
}

/** The same for a card's fetch. */
export async function submitCardCode(cardId: string, code: string): Promise<void> {
  await db.cardLogin.update({ where: { cardId }, data: { mfaCodeEnc: encrypt(code.trim()) } });
}
