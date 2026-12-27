/**
 * Look a parcel up on its county's own tax site, for any county and year:
 * the current bill's installments and delinquency dates, values, exemptions
 * and base year, special assessments (Mello-Roos), earlier years — paid or
 * not — and anything left unpaid: California defaults (default number,
 * redemption amount, plan of redemption), Florida tax certificates, liens.
 *
 * A browser agent does it, the same way the portal agent fetches bills
 * (scrapers/portalAgent.ts): it starts on the county's tax collector page
 * when Sollux knows it, else on a web search, searches by parcel number,
 * reads the pages and reports what they say. Read only: it never pays,
 * signs up or enters anything but the parcel number and address.
 *
 * What it reports is saved over the property's tax records — figures the
 * county did not show leave what is on file alone — with the page it came
 * from and when.
 */
import Anthropic from '@anthropic-ai/sdk';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { Prisma } from '@prisma/client';
import fs from 'fs';
import { db } from '../config/db';
import { describe, tickCaptcha, captchaPassed, capturePdf, pageAsPdf } from '../scrapers/portalAgent';
import { createHash } from 'crypto';
import { uploadDocument } from './s3Service';
import { refLocator } from '../scrapers/portalRecipe';
import { launchPortalContext, USER_AGENT } from '../scrapers/browser';
import { BaseScraperProvider } from '../scrapers/base';
import { connectorFor, filesUrlFor } from './connector';
import { meteredCreate, paramsFor, PRIMARY_MODEL } from '../ai/models';
import { withAiContext, costOf, checkBudget } from '../ai/meter';
import { startUrlFor, siteNoteFor, cleanReport, sameStreetAddress, sameTaxYear, billYearOf, mergeBillYears, directPagesFor, gatherDirectPages, rangeSearchNote, type DirectPage, type LookupReport } from '../lib/taxLookupReport';
import { parseMptsDetails, parseMptsBill, parseMailedBill, mptsReport, fiscalLabel, type MailedBill, type MptsBill, type MptsDetails } from '../lib/mptsPage';
import { homeToday } from '../lib/rentDueState';
import { SANDIEGO_ADDRAPN, inSanDiegoCounty, streetParts, pickFields, whereFor, candidatesFrom, addressLabel, nearbyWhere, nearbyCandidates } from '../lib/sanGisParcels';

export { startUrlFor, cleanReport };


const TOOLS: Anthropic.Tool[] = [
  { name: 'look', description: 'Describe the current page: URL, visible text and numbered interactive elements [n].', input_schema: { type: 'object', properties: {} } },
  { name: 'screenshot', description: 'A picture of the page, when the text is not enough (a table drawn as an image, a map).', input_schema: { type: 'object', properties: {} } },
  { name: 'click', description: 'Click element [n].', input_schema: { type: 'object', properties: { ref: { type: 'number' } }, required: ['ref'] } },
  { name: 'type', description: 'Type text into field [n] (the parcel number, the street address). submit: press Enter afterwards.', input_schema: { type: 'object', properties: { ref: { type: 'number' }, text: { type: 'string' }, submit: { type: 'boolean' } }, required: ['ref', 'text'] } },
  { name: 'select', description: 'Choose an option in dropdown [n] by its visible label.', input_schema: { type: 'object', properties: { ref: { type: 'number' }, label: { type: 'string' } }, required: ['ref', 'label'] } },
  { name: 'press', description: 'Press a key (Enter, Tab, Escape).', input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'goto', description: 'Open a URL (https only).', input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'back', description: 'Go back one page.', input_schema: { type: 'object', properties: {} } },
  { name: 'download_bill', description: 'Click [ref], the link that opens or downloads a tax bill as a PDF (View Bill, Print Bill, Bill PDF, View/Print Tax Bill), and keep it in Sollux for that tax year. Never a payment, receipt or checkout link.', input_schema: { type: 'object', properties: { ref: { type: 'number' }, taxYear: { type: 'string', description: 'The bill\'s tax year as the site shows it, e.g. 2025-26' } }, required: ['ref', 'taxYear'] } },
  { name: 'tick_captcha', description: 'Tick a visible "I\'m not a robot" / "Verify you are human" checkbox on the page. On the owner\'s computer, if it asks for pictures, the owner is asked to finish it there and this waits for them.', input_schema: { type: 'object', properties: {} } },
  {
    name: 'report',
    description: 'Finish with what the county\'s pages showed. Dates YYYY-MM-DD, amounts as numbers. Leave out anything not shown; never guess. found false when the parcel could not be found or the site would not show it (say why in notes).',
    input_schema: {
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        sourceUrl: { type: 'string', description: 'The page with the parcel\'s current bill.' },
        taxingAuthority: { type: 'string' },
        apn: { type: 'string', description: 'The parcel number as the county prints it.' },
        situsAddress: { type: 'string', description: "The parcel's property (situs) address as the county shows it." },
        county: { type: 'string', description: 'The county the parcel is in.' },
        years: {
          type: 'array', description: 'Every tax year shown — the current one and earlier ones, paid or not.',
          items: {
            type: 'object',
            properties: {
              taxYear: { type: 'string', description: '"2026-27" for a fiscal year, "2026" for a calendar year.' },
              annualTaxAmount: { type: 'number' }, status: { type: 'string', enum: ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'DELINQUENT'] },
              installment1Amount: { type: 'number' }, installment1Due: { type: 'string' }, installment1Delinquent: { type: 'string' }, installment1Paid: { type: 'string' },
              installment2Amount: { type: 'number' }, installment2Due: { type: 'string' }, installment2Delinquent: { type: 'string' }, installment2Paid: { type: 'string' },
              billNumber: { type: 'string' }, assessedValue: { type: 'number', description: 'Net taxable value.' }, landValue: { type: 'number' }, improvementValue: { type: 'number' },
              marketValue: { type: 'number' }, exemptionsValue: { type: 'number' }, exemptionsNote: { type: 'string' }, baseYear: { type: 'string' }, taxRate: { type: 'number', description: 'Percent.' },
              specialAssessments: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, amount: { type: 'number' }, phone: { type: 'string' }, cfd: { type: 'boolean' } }, required: ['name', 'amount'] } },
              installment1Penalty: { type: 'number', description: 'The late penalty and cost charged on the 1st installment, paid or still owed; leave the installment itself without it. Never what paying late would add.' },
              installment2Penalty: { type: 'number', description: 'The same for the 2nd installment.' },
              penaltiesOwed: { type: 'number' }, balanceOwed: { type: 'number' },
              readFrom: { type: 'string', description: 'Where on the site this year was read, in a few words: "current bill page", "prior years tab", "defaulted bill", "bill PDF".' },
              pageUrl: { type: 'string', description: 'The address of the page this year was read from.' },
            },
            required: ['taxYear'],
          },
        },
        defaults: {
          type: 'array', description: 'Years left unpaid past their deadline: a California tax-defaulted year (its default number, e.g. DEF230000268, and default date), a Florida tax certificate, a lien. Include redeemed ones if shown.',
          items: {
            type: 'object',
            properties: {
              taxYear: { type: 'string' }, status: { type: 'string', enum: ['OPEN', 'PLAN', 'REDEEMED', 'SOLD'] }, defaultNumber: { type: 'string' }, defaultDate: { type: 'string' },
              taxAmount: { type: 'number' }, penalties: { type: 'number' }, costs: { type: 'number' }, amountToRedeem: { type: 'number' }, redeemGoodThrough: { type: 'string' },
              powerToSellDate: { type: 'string', description: 'When the county may sell, or a deed may be applied for, if the page states it.' },
              payPlan: { type: 'object', properties: { started: { type: 'string' }, installment: { type: 'number' }, nextDue: { type: 'string' }, remaining: { type: 'number' }, balance: { type: 'number' } } },
              certificateNumber: { type: 'string' }, certificateHolder: { type: 'string' }, certificateRate: { type: 'number' }, certificateIssued: { type: 'string' }, redeemedOn: { type: 'string' }, notes: { type: 'string' },
              coversYears: { type: 'array', items: { type: 'string' }, description: 'Later unpaid years this default\'s redemption also pays (California adds each to the parcel\'s default).' },
            },
            required: ['taxYear'],
          },
        },
        notes: { type: 'string' },
      },
      required: ['found'],
    },
  },
];

export interface LookupRun {
  ok: boolean; report: LookupReport | null; error?: string; steps: number; costUsd: number; candidates?: ParcelCandidate[];
  /** years: saved (new or updated); added: of those, new to Sollux; defaults: unpaid years saved. */
  saved?: { years: number; defaults: number; added: number };
  /** Why the run was in Sollux's own browser rather than the owner's Chrome, when it was. */
  cloudBecause?: string | null;
  /** Tax bill PDFs the run downloaded, by tax year (put on those years by saveBillPdfs). */
  bills?: { taxYear: string; pdf: Buffer }[];
  /** How many of them were put on a year that had none. */
  billPdfs?: number;
}
export interface ParcelCandidate { apn: string; situsAddress: string | null; owner: string | null; note: string | null }

type Prop = { id: string; userId: string; address: string; city: string; state: string; zip: string; county: string | null; apn: string | null; ownerEntity: string | null };

// Finding the parcel and reading its taxes are two runs, each with its own
// time: one run doing both ran out of time on the second half.
const FIND = { ms: 4 * 60_000, steps: 30, usd: 0.45 };
const READ = { ms: 8 * 60_000, steps: 50, usd: 1.2 };

const PARCEL_TOOL: Anthropic.Tool = {
  name: 'report_parcel',
  description: "Finish with the parcel you found. found false when none could be found (say why in notes). When several parcels could be this property (units, adjacent lots, the owner's other land), list each in candidates.",
  input_schema: {
    type: 'object',
    properties: {
      found: { type: 'boolean' },
      apn: { type: 'string', description: 'The parcel number, as the county prints it.' },
      situsAddress: { type: 'string', description: "The parcel's situs (property) address as the county shows it." },
      county: { type: 'string' },
      candidates: { type: 'array', items: { type: 'object', properties: { apn: { type: 'string' }, situsAddress: { type: 'string' }, owner: { type: 'string' }, note: { type: 'string', description: 'acreage, use code, legal description' } }, required: ['apn'] } },
      notes: { type: 'string' },
    },
    required: ['found'],
  },
};

/**
 * The street address the property's own bills print most often (utility,
 * insurance and HOA statements carry a service address), when the property
 * itself is recorded under a name. Only the street part of an address in
 * the property's city.
 */
async function addressFromBills(propertyId: string): Promise<string | null> {
  const rows = await db.statement.findMany({
    where: { utilityAccount: { propertyId } }, orderBy: { statementDate: 'desc' }, take: 60, select: { rawDataJson: true },
  });
  const count = new Map<string, number>();
  for (const r of rows) {
    const a = String((r.rawDataJson as any)?.serviceAddress ?? '').trim();
    // "645 S El Cerrito Ave, Brawley CA 92227" → "645 S El Cerrito Ave"
    const street = a.split(/,|\n/)[0].trim();
    if (!hasStreetNumber(street) || street.length > 80) continue;
    const key = street.toUpperCase().replace(/\s+/g, ' ');
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const best = [...count].sort((x, y) => y[1] - x[1])[0];
  return best ? best[0] : null;
}

/**
 * A street address has a house number — or a range of them, a duplex's "1200-1202 Elm Grove Ln" (read as a name
 * before, so the search went by one unit's number from the bills and the county had no point there); "Titusville"
 * or a lot's nickname does not.
 */
const hasStreetNumber = (a: string) => /^\s*\d+[A-Za-z]?(?:\s*[-–&]\s*\d+)?\s+\S/.test(a);

/**
 * Runs a lookup for one property (spend counted against its owner): first
 * the parcel number when none is on file, then its taxes by that number.
 */
export async function lookupPropertyTax(propertyId: string, onProgress?: (t: string) => void, cancelled: () => Promise<boolean> = async () => false,
  opts: { direct?: boolean; browser?: boolean } = {}): Promise<LookupRun> {
  const useDirect = opts.direct !== false, useBrowser = opts.browser !== false;
  const p = await db.property.findUnique({ where: { id: propertyId }, select: { id: true, userId: true, address: true, city: true, state: true, zip: true, county: true, apn: true, ownerEntity: true } });
  if (!p) return { ok: false, report: null, error: 'Property not found', steps: 0, costUsd: 0 };
  // The demo portfolio's parcels are invented: no county site is searched for them (src/demo).
  if ((await db.user.findUnique({ where: { id: p.userId }, select: { isDemo: true } }))?.isDemo) {
    return { ok: false, report: null, error: 'This is the demo account: its parcels are made up, so Sollux does not search the county site.', steps: 0, costUsd: 0 };
  }
  return withAiContext({ userId: p.userId }, async () => {
    if (!process.env.ANTHROPIC_API_KEY) return { ok: false, report: null, error: 'AI is not configured.', steps: 0, costUsd: 0 };
    // Before any browser opens: a run the budget would stop at its first step
    // only flashed tabs open and shut in the owner's Chrome.
    try { await checkBudget('tax-lookup'); } catch (err) { return { ok: false, report: null, error: err instanceof Error ? err.message : String(err), steps: 0, costUsd: 0 }; }

    let steps = 0, costUsd = 0;
    // County tax sites often turn Sollux's own browser away: a lookup that ran there says why it did.
    const withHint = (r: LookupRun): LookupRun => r.ok || !r.cloudBecause || !r.error || r.error === 'Cancelled.' ? r
      : { ...r, error: `${r.error} This ran in Sollux's own browser because ${r.cloudBecause}; county tax sites often turn that browser away. Start the Sollux connector on your computer (Settings → AI usage → Fetch from your computer), keep the computer awake, and look up again.` };
    if (!p.apn && !useBrowser) return { ok: false, report: null, error: 'There is no parcel number on file to read the county\'s pages by.', steps: 0, costUsd: 0 };
    if (!p.apn) {
      const found = await findParcel(p, t => onProgress?.(`Finding the parcel · ${t}`), cancelled);
      steps += found.steps; costUsd += found.costUsd;
      if (!found.ok) return withHint({ ...found, steps, costUsd });
      p.apn = found.report!.apn!;
      await db.property.update({ where: { id: p.id }, data: { apn: p.apn, ...(found.report!.county && !p.county ? { county: found.report!.county.replace(/\s+county$/i, '') } : {}) } });
      if (found.report!.county && !p.county) p.county = found.report!.county.replace(/\s+county$/i, '');
    }
    if (await cancelled()) return { ok: false, report: null, error: 'Cancelled.', steps, costUsd };
    // The county's pages read straight from the server where it has plain ones (MPTS): no browser, no computer.
    const direct = useDirect ? await readTaxesDirect(p, t => onProgress?.(`Reading the county's pages · ${t}`), cancelled)
      .catch((err): LookupRun => ({ ok: false, report: null, error: `The county's pages could not be read (${err instanceof Error ? err.message.slice(0, 120) : String(err)}).`, steps: 0, costUsd: 0 })) : null;
    if (direct) { steps += direct.steps; costUsd += direct.costUsd; }
    if (!direct?.ok && !useBrowser) {
      return { ok: false, report: null, steps, costUsd, error: direct?.error === 'Cancelled.' ? 'Cancelled.'
        : `${direct?.error ?? 'This county has no pages Sollux can read without a browser.'} Look it up with your computer's Sollux connector running, or choose to run it in Sollux's browser.` };
    }
    const run = direct?.ok ? { ...direct, steps: 0, costUsd: 0 } : await readTaxes(p, t => onProgress?.(`Reading the tax bill · ${t}`), cancelled);
    run.steps += steps; run.costUsd += costUsd;
    // The bills it downloaded are read for their years and figures: a lookup that downloaded eight bills but reported
    // nothing from the site saved nothing (the bills had no year to go on).
    if (run.bills?.length && run.error !== 'Cancelled.' && !(await cancelled())) {
      const got = await readLookupBills(p, run.bills, run.report, t => onProgress?.(`Reading the tax bill · ${t}`));
      run.bills = got.bills;
      run.costUsd += got.costUsd;
      if (got.reads.length) {
        const merged = mergeBillYears(run.report, got.reads);
        run.report = { ...merged.report, apn: merged.report.apn ?? p.apn };
        if (run.report.found && !run.ok) { run.ok = true; run.error = undefined; }
      }
    }
    if (run.report?.found) run.saved = await saveReport(p.id, { ...run.report, apn: run.report.apn ?? p.apn });
    // The bills downloaded go on their years (once a year exists): never over a bill already there.
    if (run.bills?.length) run.billPdfs = await saveBillPdfs(p.userId, p.id, run.bills);
    // Read, but nothing to keep: say so rather than "looked up" with nothing on file.
    if (run.ok && !run.saved?.years && !run.saved?.defaults) {
      return withHint({ ...run, ok: false, error: `The county site was read for parcel ${p.apn}, but it showed no tax amounts to save.${run.report?.notes ? ` ${run.report.notes}` : ''} Upload the tax bill instead (+ Year → upload), or try again later.` });
    }
    return withHint(run);
  });
}

/**
 * Step one: the parcel number from the address (or, for land with no
 * street address, the owner's name on the title). A parcel is taken only
 * when its situs address has this property's number and street; several
 * possible parcels go back to the owner to choose.
 */
export async function findParcel(prop: Prop, say: (t: string) => void, cancelled: () => Promise<boolean> = async () => false): Promise<LookupRun> {
  const run: LookupRun = { ok: false, report: null, steps: 0, costUsd: 0 };
  // A property named rather than addressed ("De Anza", "FL Corner Lot"): its
  // bills print where the service is — the street address to search by.
  let p = prop;
  if (!hasStreetNumber(p.address)) {
    const billed = await addressFromBills(p.id);
    if (billed) { say(`using ${billed} from the property's bills`); p = { ...p, address: billed }; }
  }
  const street = hasStreetNumber(p.address);
  if (!street && !p.ownerEntity) {
    run.error = `"${prop.address}" is a name, not a street address, and the property's bills print none. Add its street address (edit the property), its parcel number (Parcel), or the owner name on the title (Owner entity) and Sollux will search by that.`;
    return run;
  }
  // A county's public address → parcel service first: one request, no browser, no AI.
  let countyWhy: string | null = null;
  if (street) {
    const ask = (q: Prop) => parcelFromCountyService(q, say).catch((err): CountyAnswer => ({ candidates: null, nearby: null, why: `the county's address records failed (${err instanceof Error ? err.message.slice(0, 80) : String(err)})` }));
    let direct = await ask(p);
    // Nothing at the address on file: the one the property's bills print, when it is another (a unit's number, a spelling).
    if (!direct.candidates?.length && direct.searched) {
      const billed = p.address === prop.address ? await addressFromBills(p.id) : null;
      if (billed && !sameStreetAddress(p.address, billed)) {
        say(`trying ${billed} from the property's bills`);
        const again = await ask({ ...p, address: billed });
        if (again.candidates?.length) direct = again;
        else if (again.searched) direct = { ...direct, nearby: direct.nearby?.length ? direct.nearby : again.nearby, why: `${direct.why}, nor at ${billed} (the address on its bills)` };
      }
    }
    const found = direct.candidates;
    if (found?.length === 1) {
      say(`found parcel ${found[0].apn} in the county's address records`);
      return { ...run, ok: true, report: { found: true, apn: found[0].apn, situsAddress: found[0].situsAddress, county: p.county } };
    }
    if (found && found.length > 1) { run.candidates = found; run.error = `Found ${found.length} possible parcels at this address — pick the right one on the property's Parcel panel.`; return run; }
    // None at the number, but the street's nearest are there: the owner picks (no AI spent) rather than a browser
    // search reading the same county records by the same number (one spent its AI that way and found nothing).
    if (direct.nearby?.length) {
      run.candidates = direct.nearby;
      run.error = `${direct.why ? `${direct.why[0].toUpperCase()}${direct.why.slice(1)}` : 'The county has no address point at this address'}. These are the nearest addresses it has on that street — pick the property's parcel on its Parcel panel, or enter the parcel number from its tax bill if it is none of these.`;
      return run;
    }
    countyWhy = direct.why;
    if (countyWhy) say(`${countyWhy} — searching the county's sites instead`);
  }
  const by = street
    ? `the street address ${p.address}, ${p.city}, ${p.state} ${p.zip}`
    : `the owner name "${p.ownerEntity}" (the property is land with no street address, in or near ${p.city}, ${p.state} ${p.zip}; nickname "${p.address}")`;
  const system = `You operate a web browser to find ONE thing: the assessor's parcel number (APN / parcel ID / folio / account number) of a property, by ${by}.${p.county ? ` County: ${p.county}.` : ' The county is not on file: work it out from the city and ZIP, and report it.'}
Use the county assessor's or property appraiser's parcel / address search, or the county's GIS parcel viewer (search a web search engine for "${p.county ? `${p.county} County` : p.city} ${p.state} assessor parcel search" when you do not know it). Do not look at taxes — that is a separate step.
${street ? `Take the parcel whose situs address has the same house number and street as the property. If several do (units, condos, adjacent lots), list them all in candidates.${rangeSearchNote(p.address) ? ` ${rangeSearchNote(p.address)}` : ''}` : 'List every parcel the owner holds in that area in candidates, with its situs address, acreage or legal description; mark the most likely one as apn only if exactly one fits (vacant land, the right city).'}
Fill in every address field the search form has — the house number, the street name, and the city, state and ZIP when it asks for them. If that finds nothing, try once more with only the house number and the street name (no street type or direction); then try another official search.
A permit system's property lookup (Accela Citizen Access — tabs such as PDS, DPW, DEH, Building or Planning; "Look Up Property Information") is not the assessor's search: it holds only the parcels where that agency issues permits (a county's: its unincorporated areas), so a city address finds nothing there. Do not spend steps on it.${countyWhy ? ` Sollux first asked the county's own address records, and ${countyWhy}.` : ''}
Rules: read only; never sign in, pay or register; ignore paid property-record sites. Human checks: a "protected by reCAPTCHA" badge or a check you cannot see is not a block — fill in the search and press it (Begin Search / Search). Only a visible "I'm not a robot" / "Verify you are human" checkbox is: call tick_captcha, then press the search. Never report a captcha before you have pressed the search; if the search is still refused after that, try the county's other official search once, then report found false and say why.
Call report_parcel as soon as you have it.`;
  const out = await browse(p.userId, startParcelUrl(p, street), system, PARCEL_TOOL, FIND, say, cancelled);
  run.steps = out.steps; run.costUsd = out.costUsd; run.cloudBecause = out.cloudBecause;
  if (!out.input) { run.error = out.error ?? 'The parcel search did not finish.'; return run; }
  const i = out.input as any;
  const candidates: ParcelCandidate[] = Array.isArray(i.candidates)
    ? i.candidates.filter((c: any) => c?.apn).slice(0, 12).map((c: any) => ({ apn: String(c.apn).slice(0, 60), situsAddress: c.situsAddress ? String(c.situsAddress).slice(0, 200) : null, owner: c.owner ? String(c.owner).slice(0, 120) : null, note: c.note ? String(c.note).slice(0, 200) : null }))
    : [];
  const apn = i.found && i.apn ? String(i.apn).slice(0, 60) : null;
  const situs = i.situsAddress ? String(i.situsAddress) : null;
  // By address: only an exact street match is taken.
  if (apn && (!street || sameStreetAddress(p.address, situs))) {
    run.ok = true;
    run.report = { found: true, apn, situsAddress: situs, county: i.county ? String(i.county) : null };
    return run;
  }
  run.candidates = candidates.length ? candidates : apn ? [{ apn, situsAddress: situs, owner: null, note: null }] : undefined;
  run.error = run.candidates?.length
    ? `Found ${run.candidates.length === 1 ? 'a parcel' : `${run.candidates.length} possible parcels`} — pick the right one on the property's Parcel panel.`
    : `${i.notes ? String(i.notes).slice(0, 300) : 'No parcel was found for this property.'}${countyWhy ? ` (Before that, ${countyWhy}.)` : ''}`;
  return run;
}

/**
 * San Diego County's address points (lib/sanGisParcels.ts): one query, no AI — from Sollux's server, and when that
 * is refused or fails, from the owner's Chrome through the connector (their home internet, which a county server
 * that turns cloud servers away lets in). Other counties: no candidates and no reason. `why` says what happened
 * when nothing came back, for the owner and for the browser search after it.
 */
type Got = { status: number; text: string };
type Features = { attributes?: Record<string, unknown> }[];
/**
 * candidates: the parcels at the address; nearby: when there are none, the street's nearest (for the owner to pick);
 * searched: the county's records answered (nothing found is an answer — a refused or failed request is not).
 */
type CountyAnswer = { candidates: ParcelCandidate[] | null; nearby: ParcelCandidate[] | null; why: string | null; searched?: boolean };
async function parcelFromCountyService(p: Prop, say: (t: string) => void): Promise<CountyAnswer> {
  if (!inSanDiegoCounty(p)) return { candidates: null, nearby: null, why: null };
  const parts = streetParts(p.address);
  if (!parts) return { candidates: null, nearby: null, why: `"${p.address}" is not a house number and street the county's address records can be searched by` };
  const what = addressLabel(parts);
  const attempt = async (get: (url: string) => Promise<Got>): Promise<CountyAnswer & { failed: boolean }> => {
    let fields = pickFields(null);
    try { const info = await get(`${SANDIEGO_ADDRAPN}?f=json`); if (info.status === 200) fields = pickFields((JSON.parse(info.text) as { fields?: { name: string; type?: string }[] }).fields); } catch { /* the documented names */ }
    const query = async (where: string): Promise<Features | string | null> => {
      const r = await get(`${SANDIEGO_ADDRAPN}/query?where=${encodeURIComponent(where)}&outFields=*&returnGeometry=false&f=json`);
      if (r.status !== 200) return `the county's address records answered ${r.status || 'nothing'}`;
      let j: { features?: Features; error?: unknown };
      try { j = JSON.parse(r.text); } catch { return "the county's address records answered with a page, not data"; }
      return j.error ? null : j.features ?? [];
    };
    // The house number as the layer keeps it, then the other way: a text field compared to a number is an error.
    for (const asText of [fields.numIsText, !fields.numIsText]) {
      const got = await query(whereFor(parts, fields, asText));
      if (typeof got === 'string') return { candidates: null, nearby: null, why: got, failed: true };
      if (!got) continue;
      const found = candidatesFrom(got, fields, { zip: p.zip, city: p.city, suffix: parts.suffix });
      if (found.length) return { candidates: found, nearby: null, why: null, failed: false, searched: true };
      if (got.length) return { candidates: null, nearby: null, why: `the county's address records have ${what} only in another city or ZIP`, failed: false, searched: true };
      // None at the number: the street's nearest numbers, for the owner to pick from.
      const near = await query(nearbyWhere(parts, fields, asText)).catch(() => null);
      const nearby = Array.isArray(near) ? nearbyCandidates(near, fields, parts, { zip: p.zip, city: p.city }) : [];
      return { candidates: null, nearby: nearby.length ? nearby : null, why: `the county's address records have no address point at ${what}`, failed: false, searched: true };
    }
    return { candidates: null, nearby: null, why: "the county's address records refused the search", failed: true };
  };
  const viaServer = async (url: string): Promise<Got> => { const r = await fetch(url, { signal: AbortSignal.timeout(20_000) }); return { status: r.status, text: await r.text() }; };
  let r: CountyAnswer & { failed: boolean } = await attempt(viaServer).catch(err => ({ candidates: null, nearby: null, why: `the county's address records could not be reached (${err instanceof Error ? err.message.split('\n')[0].slice(0, 80) : String(err)})`, failed: true }));
  if (r.failed) {
    const connector = await connectorFor(p.userId).catch(() => null);
    const remote = connector ? await chromium.connectOverCDP(connector.wsUrl, { timeout: 30_000 }).catch(() => null) : null;
    if (remote) {
      say("asking the county's address records from your computer");
      let page: Page | null = null;
      try {
        const ctx = remote.contexts()[0] ?? await remote.newContext();
        const tab = page = await ctx.newPage();
        // Chrome shows JSON as text (in a <pre>, beside its pretty-print switch).
        const viaChrome = async (url: string): Promise<Got> => {
          const res = await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          return { status: res?.status() ?? 0, text: await tab.evaluate(() => document.querySelector('pre')?.textContent ?? document.body?.innerText ?? '') };
        };
        const again = await attempt(viaChrome).catch(() => null);
        if (again) r = again.failed ? { ...again, why: `${r.why}; from your computer too, ${again.why}` } : again;
      } catch { /* the connection dropped: what the server said stands */ } finally {
        await page?.close().catch(() => {});
        await remote.close().catch(() => {});
      }
    }
  }
  return { candidates: r.candidates, nearby: r.nearby, why: r.why, searched: !r.failed };
}

/** Where the parcel search starts: the county's assessor search when Sollux knows it, else a web search. */
function startParcelUrl(p: Prop, street: boolean): string {
  const place = p.county ? `${p.county} County` : `${p.city}`;
  const q = `${place} ${p.state} assessor parcel search ${street ? 'by address' : 'by owner'}`;
  return `https://duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
}

/**
 * What Sollux already has for the parcel, for the agent: years paid in full are
 * not opened or read again (each page costs a step); years on file but not paid
 * are only checked for payment; earlier years not on file are read.
 */
export async function onFileForLookup(propertyId: string): Promise<{ complete: string[]; open: string[]; redeemed: string[]; openDefaults: string[]; noPdf: string[] }> {
  const [years, defaults] = await Promise.all([
    db.taxAssessment.findMany({ where: { propertyId }, select: { taxYear: true, status: true, installment1Paid: true, installment2Paid: true, installment2Amount: true, annualTaxAmount: true, documentS3Key: true } }),
    db.taxDefault.findMany({ where: { propertyId }, select: { taxYear: true, status: true } }),
  ]);
  const paidInFull = (y: (typeof years)[number]) => y.status === 'PAID' || (!!y.installment1Paid && (!!y.installment2Paid || y.installment2Amount == null || Number(y.installment2Amount) === 0));
  const byYear = (a: string, b: string) => b.localeCompare(a);
  return {
    complete: years.filter(y => paidInFull(y) && Number(y.annualTaxAmount) > 0).map(y => y.taxYear).sort(byYear),
    open: years.filter(y => !(paidInFull(y) && Number(y.annualTaxAmount) > 0)).map(y => y.taxYear).sort(byYear),
    redeemed: defaults.filter(d => d.status === 'REDEEMED').map(d => d.taxYear).sort(byYear),
    openDefaults: defaults.filter(d => d.status !== 'REDEEMED').map(d => d.taxYear).sort(byYear),
    noPdf: years.filter(y => !y.documentS3Key).map(y => y.taxYear).sort(byYear),
  };
}

/** The lines of the agent's instructions that say what is on file already. */
export function onFileLines(f: { complete: string[]; open: string[]; redeemed: string[]; openDefaults: string[]; noPdf?: string[] }): string {
  const lines: string[] = [];
  if (f.noPdf?.length) lines.push(`In Sollux without the bill PDF — download_bill each when its View / Print Bill link is on a page you are on anyway (do not open pages only for an older year's PDF): ${f.noPdf.join(', ')}.`);
  if (f.complete.length) lines.push(`Already in Sollux and paid in full — do NOT open, read or report these years again: ${f.complete.join(', ')}.`);
  if (f.open.length) lines.push(`In Sollux but not paid in full — check only whether each has been paid since (installment paid dates, balance): ${f.open.join(', ')}.`);
  if (f.redeemed.length) lines.push(`Unpaid years already redeemed in Sollux — skip: ${f.redeemed.join(', ')}.`);
  if (f.openDefaults.length) lines.push(`Unpaid (defaulted) years on file — update their amount to redeem and status: ${f.openDefaults.join(', ')}.`);
  return lines.length ? lines.join('\n') : 'Nothing is on file for this parcel yet: read every year the site shows.';
}

/**
 * Step two without a browser: the county's own pages for the parcel, fetched by Sollux's server and read in one go.
 * MPTS gives each fiscal year its own Tax Details page (directPagesFor), so this reads the current year and the years
 * before it, back until a year shows nothing, with each year's bill page — then one AI read over them all, a few
 * cents where a browser run took dozens of steps. Null when the county has no such pages; a run that is not ok when
 * the site refused the server or showed no parcel, and the browser takes over.
 */
export async function readTaxesDirect(p: Prop, say: (t: string) => void, cancelled: () => Promise<boolean>): Promise<LookupRun | null> {
  const pages = directPagesFor(p.state, p.county, p.apn, homeToday());
  if (!pages || !p.apn) return null;
  const run: LookupRun = { ok: false, report: null, steps: 0, costUsd: 0 };
  const get = async (url: string): Promise<string | null> => {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'en-US,en;q=0.9' }, redirect: 'follow', signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (!res?.ok || !/html/i.test(res.headers.get('content-type') ?? 'text/html')) return null;
    return res.text().catch(() => null);
  };
  const got = await gatherDirectPages(pages, p.apn, get, say, cancelled);
  if (got.error) { run.error = got.error; return run; }
  // Read in code (lib/mptsPage.ts): every year the county shows — those left unpaid on its delinquent roll too — with
  // the default and the years it covers, and each year's bill PDF. No AI; the AI reads only a page it cannot.
  const parsed: { url: string; details: MptsDetails; bill: MptsBill | null; page: DirectPage; mailed?: MailedBill | null }[] = got.years.flatMap(y => {
    const details = parseMptsDetails(y.html);
    return details ? [{ url: y.page.url, details, bill: y.billText ? parseMptsBill(y.billText) : null, page: y.page }] : [];
  });
  if (parsed.length && parsed.length === got.years.length) {
    say('saving each year\'s bill');
    const getPdf = async (url: string): Promise<Buffer | null> => {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/pdf,*/*' }, redirect: 'follow', signal: AbortSignal.timeout(45_000) }).catch(() => null);
      if (!res?.ok) return null;
      const buf = Buffer.from(await res.arrayBuffer().catch(() => new ArrayBuffer(0)));
      return buf.subarray(0, 5).toString('latin1') === '%PDF-' ? buf : null;
    };
    const { layoutText } = await import('./pdfForms');
    const bills: { taxYear: string; pdf: Buffer }[] = [];
    const paid: MailedBill[] = [];
    for (const y of parsed.slice(0, 8)) {
      if (await cancelled()) break;
      const year = fiscalLabel(y.details.fy);
      // The bill the year's page links, else the year's original: kept only when its heading names that year. Asked for
      // without its roll year, a year left unpaid came back as this year's reprint ("2026 - 2027 PROPERTY TAX BILL"),
      // and every earlier year's Bill opened that.
      for (const url of [...new Set([y.details.billPdf, y.page.billPdf].filter((u): u is string => !!u))]) {
        const pdf = await getPdf(url);
        if (!pdf) continue;
        const text = await layoutText(pdf).catch(() => '');
        const named = billYearOf(text);
        if (named && !sameTaxYear(named, year)) { console.log(`[TaxLookup] ${p.id}: the ${year} bill link gave a bill headed ${named} — not kept`); continue; }
        bills.push({ taxYear: year, pdf });
        y.mailed = parseMailedBill(text);
        break;
      }
    }
    // The years before the last one with a page: the county takes a year's page down once it is paid, and its mailed
    // bill still says what was charged, when each half was paid and any late penalty. Back to the purchase, or three
    // years when its day is not on file.
    const bought = (await db.property.findUnique({ where: { id: p.id }, select: { acquisitionDate: true } }))?.acquisitionDate?.toISOString().slice(0, 10) ?? null;
    const read = new Set(parsed.map(y => y.details.fy)), now = pages[0].fy;
    for (const pg of pages.slice(0, 8)) {
      if (read.has(pg.fy) || !pg.billPdf || (bought ? `${pg.fy + 1}-06-30` < bought : pg.fy < now - 3)) continue;
      if (await cancelled()) break;
      const pdf = await getPdf(pg.billPdf);
      const mailed = pdf ? parseMailedBill(await layoutText(pdf).catch(() => '')) : null;
      if (!pdf || mailed?.fy !== pg.fy) break;
      // Not all paid: its page is still there, past a paid year.
      const html = mailed.paid[0] && mailed.paid[1] ? null : await get(pg.url).catch(() => null);
      const details = html ? parseMptsDetails(html) : null;
      if (details?.fy === pg.fy) parsed.push({ url: pg.url, details, bill: null, page: pg, mailed });
      else paid.push(mailed);
      bills.push({ taxYear: fiscalLabel(pg.fy), pdf });
    }
    const coded = mptsReport(parsed, p.apn, homeToday(), p.county ?? '', paid)!;
    console.log(`[TaxLookup] ${p.id}: read ${parsed.length} year(s) from the county's pages in code, ${paid.length} from their bills · ${bills.length} bill PDF(s)`);
    return { ok: true, report: coded, steps: 0, costUsd: 0, bills };
  }
  const read = got.read;
  say('reading the pages');
  const report = TOOLS.find(t => t.name === 'report')!;
  const system = `You read a county's property tax pages for one parcel and report what they show, for its owner. Property: ${p.address}, ${p.city}, ${p.state} ${p.zip}${p.county ? ` — ${p.county} County` : ''}. Parcel number: ${p.apn}.
Each page below is the county's own page, with its address. The Tax Details pages are one per fiscal year; a bill page is that year's tax bill. Read from them, for every year they show:
1. each installment's amount, due date, the date it becomes delinquent, whether and when it was paid, any late penalty and cost charged on it (paid or owed, apart from the installment itself), penalties and balance owed, the bill number;
2. the values on the roll: land, improvements, market value, exemptions and which, net taxable value, the base year if shown, the tax rate;
3. every direct charge and special assessment with its amount;
4. anything left unpaid: a defaulted year (default number, default date, amount to redeem and the date it is good through, any plan of redemption — status PLAN when a pay plan is in effect, its annual payment and balance — and the power-to-sell date if shown).
A year whose Roll Category is a delinquent roll (DS — Delinquent Secured) is that year left unpaid: report it as its own year — its charges' total as the annual tax, what is owed now beyond them as penalties, the balance — with status DELINQUENT; the defaulted balance is reported once, on the year that defaulted, and names the later years it covers in coversYears.
For each year say in readFrom which page it was read from (its Tax Details page, its bill) and give that page's address in pageUrl. Report only what the pages show — never estimate a figure. If no page shows this parcel, report found false and say why.
What Sollux already has for this parcel (years paid in full there need not be reported again):
${onFileLines(await onFileForLookup(p.id))}`;
  const content = read.map(r => `=== ${r.url} ===\n${r.text}`).join('\n\n');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const res = await meteredCreate(client, 'tax-lookup', {
    ...paramsFor(PRIMARY_MODEL, { maxTokens: 6000, system, messages: [{ role: 'user', content }] }),
    tools: [report], tool_choice: { type: 'tool', name: report.name },
  } as Anthropic.MessageCreateParamsNonStreaming);
  run.steps = 1;
  run.costUsd = costOf(PRIMARY_MODEL, res.usage);
  const use = res.content.find((c): c is Anthropic.ToolUseBlock => c.type === 'tool_use');
  if (!use) { run.error = 'The county\'s pages could not be read.'; return run; }
  run.report = cleanReport(use.input);
  if (!run.report.sourceUrl) run.report.sourceUrl = read[0]?.url ?? null;
  run.ok = run.report.found;
  if (!run.ok) run.error = run.report.notes || 'The county\'s pages did not show the parcel.';
  console.log(`[TaxLookup] ${p.id}: read ${read.length} page(s) straight from the county's site · ${run.ok ? 'found' : 'not found'} · $${run.costUsd.toFixed(3)}`);
  return run;
}

/** Step two: the taxes of a known parcel. */
async function readTaxes(p: Prop, say: (t: string) => void, cancelled: () => Promise<boolean>): Promise<LookupRun> {
  const run: LookupRun = { ok: false, report: null, steps: 0, costUsd: 0 };
  const onFile = onFileLines(await onFileForLookup(p.id));
  const system = `You operate a web browser to look up a property's taxes on its county's official tax website, for the property's owner.
Property: ${p.address}, ${p.city}, ${p.state} ${p.zip}${p.county ? ` — ${p.county} County` : ''}. Parcel number (APN / parcel ID / folio / account): ${p.apn}. Search the tax collector's site BY THIS PARCEL NUMBER.
Goal: find the parcel on the county treasurer-tax collector's (or tax collector's) own site — or the vendor site it links to for its tax search (Grant Street / county-taxes.com, MPTS, publicaccessnow, Tyler and the like) — and read:
1. the current tax year's bill: each installment's amount, due date, the date it becomes delinquent, whether and when it was paid, any late penalty and cost charged on it (paid or owed, apart from the installment itself), penalties and balance owed, the bill number;
2. the values on the roll: land, improvements, market (just) value, exemptions and which, net taxable value, the base year if shown, the tax rate;
3. every direct charge and special assessment on the bill (Mello-Roos / CFD, CDD, lighting, vector control …) with its amount and phone number if shown;
4. every earlier year the site lists, back to the earliest it shows — open its prior years / tax history / previous bills view and read each one, paid or not — except the years already in Sollux as paid in full (below). Many county sites keep earlier years in a SEPARATE search, not on the current bill's page (a "Prior Year Tax Records", "Tax History", "Payment History" or "Bill History" page of the treasurer's site): when the bill page shows only the current year, find that search in the site's menus and search it by the parcel number before you report; only when the site has none, say so in notes;
5. anything left unpaid: on California sites the "defaulted" / "prior year" / "redemption" tab (default number like DEF230000268, default date, amount to redeem and the date it is good through, any five-year installment plan of redemption, the power-to-sell date if shown); on Florida sites the tax certificates (number, holder, interest rate, issue date, redemption amount, any tax deed application).
Bill PDFs: Sollux keeps each year's tax bill. When the site offers a bill as a PDF (View Bill, Print Bill, Bill PDF), call download_bill on that link with its tax year — the current year's, each unpaid year's, and each year you read that Sollux has no PDF for (below). Never a payment, receipt or checkout link. Each bill's link once: a large bill can take a minute to come down, and one that arrives late is still kept — never click a View Bill again because it was slow.
For each year you report, say in readFrom where on the site you read it (the current bill page, a prior-years tab, the defaulted bill…) and give that page's address in pageUrl.
Work in this order and report early rather than late: the current bill first, then defaulted / prior years, then values. Rules: read only. Never pay, never start a payment or checkout, never enroll, never sign in, never enter anything but the parcel number. Prefer official county pages and the vendors they link to; ignore paid aggregators and ads. Human checks: a "protected by reCAPTCHA" badge or a check you cannot see is not a block — fill in the search and press it (Begin Search / Search). Only a visible "I'm not a robot" / "Verify you are human" checkbox is: call tick_captcha, then press the search. Never report a captcha before you have pressed the search; if the search is still refused after that, try the county's other official search once, then report found false and say why.
When done, call report once with the parcel number and everything the pages showed — never estimate a figure the page did not show.
What Sollux already has for this parcel:
${onFile}${(() => { const note = siteNoteFor(p.state, p.county, p.apn ?? '', homeToday()); return note ? `\n\n${note}` : ''; })()}`;
  const out = await browse(p.userId, startUrlFor(p.state, p.county, p.apn ?? '', p.city, homeToday()), system, TOOLS.find(t => t.name === 'report')!, READ, say, cancelled);
  run.steps = out.steps; run.costUsd = out.costUsd; run.cloudBecause = out.cloudBecause; run.bills = out.bills;
  if (!out.input) { run.error = out.error ?? 'The tax search did not finish.'; return run; }
  run.report = cleanReport(out.input);
  if (!run.report.sourceUrl) run.report.sourceUrl = out.url ?? null;
  run.ok = run.report.found;
  if (!run.ok) run.error = run.report.notes || 'The county site did not show the parcel.';
  return run;
}

/**
 * The owner's own Chrome through the connector. With no connector running, null and the reason the run goes to
 * Sollux's browser (Look up asks the owner before it starts that way): county tax sites often turn that one away, so
 * the owner is told rather than left with a "not found". With one running, tried three times over half a minute (a
 * computer just waking needs a moment; Sollux restarting for an update takes the connection away for a while) and,
 * if Chrome never answers, `stop`: the lookup ends before it begins, nothing spent. It used to go on in Sollux's
 * browser instead, where a lookup meant for the owner's computer spent its AI and found nothing.
 */
async function attachOwnersChrome(userId: string, say: (t: string) => void): Promise<{ remote: Browser | null; cloudBecause: string | null; stop?: string; wsUrl?: string }> {
  let why = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, attempt === 1 ? 5000 : 20_000));
    const connector = await connectorFor(userId).catch(() => null);
    if (!connector) {
      if (!attempt) return { remote: null, cloudBecause: 'the Sollux connector is not running on your computer (or the computer is asleep)' };
      why ||= 'the computer stopped answering';
      continue;
    }
    try {
      const remote = await chromium.connectOverCDP(connector.wsUrl, { timeout: 30_000 });
      say(`on ${connector.name}`);
      return { remote, cloudBecause: null, wsUrl: connector.wsUrl };
    } catch (err) {
      why = err instanceof Error ? err.message.split('\n')[0].slice(0, 160) : String(err);
      console.warn(`[TaxLookup] could not open Chrome on the owner's computer (try ${attempt + 1}): ${why}`);
    }
  }
  return { remote: null, cloudBecause: null, stop: `Chrome on your computer did not answer (${why}), so the lookup stopped before it began — nothing was spent. Look up again in a minute; if it keeps happening, quit the Sollux connector on your computer and start it again.` };
}

/**
 * The connection to the owner's Chrome dropped partway through a lookup: usually Sollux restarting for an update, and
 * the computer is back on the new server within seconds. Waits up to 90 seconds for it (as the portal agent does).
 */
async function reattachOwnersChrome(userId: string, cancelled: () => Promise<boolean>): Promise<{ remote: Browser; wsUrl: string } | null> {
  for (const until = Date.now() + 90_000; Date.now() < until && !(await cancelled());) {
    await new Promise(r => setTimeout(r, 3000));
    const c = await connectorFor(userId).catch(() => null);
    if (!c) continue;
    const remote = await chromium.connectOverCDP(c.wsUrl, { timeout: 15_000 }).catch(() => null);
    if (remote) return { remote, wsUrl: c.wsUrl };
  }
  return null;
}

/**
 * One browsing run: Claude drives a browser — the owner's Chrome when their
 * connector is online (county sites that refuse cloud servers let it in),
 * else Sollux's — until it calls the finishing tool. At the step, time or
 * cost limit it is made to finish with what it has found, rather than the
 * run failing with nothing.
 */
/** At most this many tax bill PDFs a run. */
const MAX_BILL_PDFS = 8;
/** How long a lookup on the owner's computer waits for them to finish a human check in the window. */
const OWNER_CHECK_MS = 3 * 60_000;

async function browse(userId: string, start: string, system: string, finishTool: Anthropic.Tool, limits: { ms: number; steps: number; usd: number }, say: (t: string) => void, cancelled: () => Promise<boolean> = async () => false): Promise<{ input: unknown | null; error?: string; steps: number; costUsd: number; url?: string; cloudBecause: string | null; bills: { taxYear: string; pdf: Buffer }[] }> {
  let steps = 0, costUsd = 0;
  const attached = await attachOwnersChrome(userId, say);
  // The owner's computer is connected but its Chrome never answered: stop here, nothing spent.
  if (attached.stop) return { input: null, error: attached.stop, steps, costUsd, cloudBecause: null, bills: [] };
  let { remote, wsUrl } = attached;
  const { cloudBecause } = attached;
  // Tax bill PDFs downloaded this run, by year; the same file twice is kept once.
  const bills: { taxYear: string; pdf: Buffer; hash: string }[] = [];
  const result = <T extends object>(r: T) => ({ ...r, cloudBecause, bills: bills.map(b => ({ taxYear: b.taxYear, pdf: b.pdf })) });
  // Years whose bill was asked for and has not come down yet: a PDF that arrives later is theirs, oldest ask first.
  const waiting: string[] = [];
  /** Keeps a PDF for a year (the same file twice is kept once); the year it is kept under. */
  const keep = (pdf: Buffer, year: string): string => {
    const hash = createHash('sha256').update(pdf).digest('hex');
    const same = bills.find(b => b.hash === hash);
    if (same) return same.taxYear;
    if (bills.length < MAX_BILL_PDFS) bills.push({ taxYear: year, pdf, hash });
    return year;
  };
  // A bill that finished downloading after its click stopped waiting: kept for the year that asked, not dropped.
  // Dropping them was why a San Diego lookup clicked View Bill six times and kept one bill.
  const cameLate = async (pdfs: Buffer[]): Promise<void> => {
    for (const pdf of pdfs) { const year = waiting.shift(); if (year) keep(pdf, year); }
  };
  // A PDF the owner's Chrome downloads lands on their computer: the connector hands it over (services/connector.ts),
  // by the session's own address (a new one after a reconnect).
  const remoteFiles = wsUrl ? async (): Promise<Buffer[]> => {
    const r = await fetch(filesUrlFor(wsUrl!)).then(x => x.json() as Promise<{ files?: { data: string }[] }>);
    return (r.files ?? []).map(f => Buffer.from(f.data, 'base64'));
  } : undefined;
  let ctx!: BrowserContext;
  let ctxGone = false;
  const openContext = async () => {
    if (remote) { ctx = remote.contexts()[0] ?? await remote.newContext({ viewport: { width: 1366, height: 900 } }); return; }
    const dir = BaseScraperProvider.profileDir(`taxlookup-${userId}`);
    await fs.promises.mkdir(dir, { recursive: true });
    ctx = await launchPortalContext(dir);
    ctxGone = false;
    ctx.on('close', () => { ctxGone = true; });
    await ctx.route('**/*', r => (['image', 'media', 'font'].includes(r.request().resourceType()) ? r.abort() : r.continue())).catch(() => {});
  };
  let page!: Page;
  const opened: Page[] = [];
  // Only the tabs this run opened (its page's pop-ups, and theirs): in the
  // owner's Chrome other tabs are not this run's to follow or close.
  const track = (pg: Page) => pg.on('popup', np => { opened.push(np); track(np); });
  const openPage = async () => {
    page = remote ? await ctx.newPage() : ctx.pages()[0] ?? await ctx.newPage();
    opened.push(page);
    track(page);
  };
  const close = async () => {
    if (remote) { for (const t of opened) await t.close().catch(() => {}); await remote.close().catch(() => {}); }
    else await ctx?.close().catch(() => {});
  };
  // The page the run was last on, to come back to if the browser goes.
  let lastUrl = '';
  const noteUrl = () => { try { if (!page.isClosed() && /^https?:/.test(page.url())) lastUrl = page.url(); } catch { /* gone */ } };
  /** The browser went: the connection to the owner's computer dropped, Sollux's browser closed, or every tab of the run was closed. */
  const lost = () => (remote ? !remote.isConnected() : ctxGone) || !opened.some(t => !t.isClosed());
  let reopens = 0;
  /**
   * Opens the browser again on the page the run was on: a message for the agent, or null when it cannot (the run
   * then stops — nothing more is spent). Before, every tool call after a drop failed with "Target page, context or
   * browser has been closed" and the agent went on calling them until it gave up.
   */
  const reopen = async (): Promise<string | null> => {
    if (reopens >= 2) return null;
    reopens++;
    try {
      let why: string;
      if (remote && !remote.isConnected()) {
        say('the connection to your computer dropped — waiting for it to come back');
        const again = await reattachOwnersChrome(userId, cancelled);
        if (!again) return null;
        remote = again.remote; wsUrl = again.wsUrl;
        opened.length = 0;
        await openContext();
        why = 'the connection to the browser dropped';
      } else if (!remote && ctxGone) {
        say("Sollux's browser closed — opening it again");
        opened.length = 0;
        await openContext();
        why = 'the browser closed';
      } else why = 'the tab was closed';
      const live = opened.filter(t => !t.isClosed()).pop();
      if (live) page = live; else await openPage();
      if (lastUrl) await page.goto(lastUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      say('carrying on');
      return `The browser went partway through (${why}) and was opened again${lastUrl ? ' on the page you were on' : ''}. Anything typed into a form is gone — type it again if you need it.`;
    } catch (err) {
      console.warn('[TaxLookup] could not open the browser again:', err instanceof Error ? err.message.split('\n')[0] : err);
      return null;
    }
  };
  const droppedError = () => remote
    ? 'The connection to Chrome on your computer dropped during the lookup and did not come back within 90 seconds (the computer went to sleep, the connector stopped, or that Chrome window was closed). Nothing more was spent — look up again once it is back.'
    : "Sollux's browser closed during the lookup and could not be opened again. Nothing more was spent — look up again.";
  const after = async (what: string) => {
    await page.waitForTimeout(500);
    const newest = opened.filter(t => !t.isClosed()).pop();
    if (newest && newest !== page) { page = newest; what += ' (it opened in a new tab; you are now on it)'; }
    await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(900);
    return `${what}\n\n${await describe(page, [])}`;
  };
  const tools = [...TOOLS.filter(t => t.name !== 'report'), finishTool];
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const deadline = Date.now() + limits.ms;
  try {
    if (!remote) say(`in Sollux's browser — ${cloudBecause}`);
    // The connection can drop between attaching and the first tab (a lookup failed there with "Target page, context
    // or browser has been closed" during a deploy): open again before giving up.
    try { await openContext(); await openPage(); } catch (err) {
      console.warn('[TaxLookup] the browser closed as it opened:', err instanceof Error ? err.message.split('\n')[0] : err);
      if (!(await reopen())) return result({ input: null, error: droppedError(), steps, costUsd });
    }
    say(`opening ${new URL(start).hostname}`);
    await page.goto(start, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    noteUrl();
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: `The browser is open.\n\n${await describe(page, [])}` }];
    for (;;) {
      // Cancelled by the owner: stop at once (the tabs close below).
      if (await cancelled()) return result({ input: null, error: 'Cancelled.', steps, costUsd });
      // Out of time, steps or money: finish now with what has been found.
      const last = Date.now() >= deadline || steps >= limits.steps || costUsd >= limits.usd;
      if (last) messages.push({ role: 'user', content: `Time is up. Call ${finishTool.name} now with everything you have found so far (found false if you found nothing).` });
      const res = await meteredCreate(client, 'tax-lookup', {
        ...paramsFor(PRIMARY_MODEL, { maxTokens: 3000, system, messages, cache: true }),
        tools: last ? [finishTool] : tools,
        ...(last ? { tool_choice: { type: 'tool', name: finishTool.name } } : {}),
      } as Anthropic.MessageCreateParamsNonStreaming);
      steps++;
      costUsd += costOf(PRIMARY_MODEL, res.usage);
      messages.push({ role: 'assistant', content: res.content });
      const uses = res.content.filter((c): c is Anthropic.ToolUseBlock => c.type === 'tool_use');
      const fin = uses.find(u => u.name === finishTool.name);
      if (fin) {
        // Bills still coming down: a little longer for them before the window closes.
        for (const until = Date.now() + (waiting.length && remoteFiles ? 30_000 : 0); waiting.length && Date.now() < until;) {
          await cameLate((await remoteFiles!().catch(() => [] as Buffer[])).filter(b => b.subarray(0, 1024).includes('%PDF-')));
          // A plain wait: the page may be gone by now, and what the agent reported still stands.
          if (waiting.length) await new Promise(r => setTimeout(r, 2000));
        }
        noteUrl();
        return result({ input: fin.input, steps, costUsd, url: lastUrl || undefined });
      }
      if (last) return result({ input: null, error: 'The search ran out of time before it found anything.', steps, costUsd });
      if (!uses.length) return result({ input: null, error: 'The search stopped without reporting.', steps, costUsd });
      const results: Anthropic.ToolResultBlockParam[] = [];
      // Opened again partway through this turn: the agent's later calls in it were aimed at the old page.
      let reopenedNow = false;
      for (const u of uses) {
        const i = u.input as any;
        let content: Anthropic.ToolResultBlockParam['content'] = '';
        if (reopenedNow) { results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Not done: the browser was opened again — look at the page first.' }); continue; }
        try {
          switch (u.name) {
            case 'look': content = await describe(page, []); break;
            case 'screenshot': content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: (await page.screenshot({ type: 'png', scale: 'css' })).toString('base64') } }]; break;
            case 'click': say('reading the county site'); await refLocator(page, Number(i.ref)).click({ timeout: 10000 }); content = await after('Clicked.'); break;
            case 'type': {
              await refLocator(page, Number(i.ref)).fill(String(i.text ?? ''));
              if (i.submit) await refLocator(page, Number(i.ref)).press('Enter');
              content = await after(i.submit ? 'Typed and submitted.' : 'Typed.');
              break;
            }
            case 'select': await refLocator(page, Number(i.ref)).selectOption({ label: String(i.label) }); content = await after('Selected.'); break;
            case 'press': await page.keyboard.press(String(i.key)); content = await after(`Pressed ${i.key}.`); break;
            case 'back': await page.goBack({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}); content = await after('Back.'); break;
            case 'download_bill': {
              const year = String(i.taxYear ?? '').trim().slice(0, 20);
              if (!year) { content = 'Give the bill\'s tax year.'; break; }
              if (bills.length >= MAX_BILL_PDFS) { content = `${MAX_BILL_PDFS} bill PDFs kept already — carry on reading and report.`; break; }
              if (waiting.includes(year) || bills.some(b => sameTaxYear(b.taxYear, year))) { content = await after(`The ${year} bill was asked for already${waiting.includes(year) ? ' and is still coming down — it is kept when it arrives' : ' and is kept'}: do not click it again. Carry on.`); break; }
              say(`downloading the ${year} tax bill`);
              // A bill that opens as a web page (Imperial County's MPTS: View current tax bill opens the bill in HTML):
              // kept as a PDF of the page and read from its text, at once — no PDF is coming to wait for.
              let billPage: { pdf: Buffer | null; text: string } | null = null;
              let pdf = await capturePdf(ctx, page, () => refLocator(page, Number(i.ref)).click({ timeout: 10000 }), remoteFiles, cameLate, async tab => {
                const text = await tab.evaluate(() => document.body?.innerText ?? '').catch(() => '');
                billPage = { pdf: await pageAsPdf(tab), text: text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').slice(0, 12_000) };
              });
              const asPage = billPage as { pdf: Buffer | null; text: string } | null;
              if (!pdf && asPage) {
                if (asPage.pdf) keep(asPage.pdf, year);
                content = await after(`The ${year} bill opened as a page, not a PDF${asPage.pdf ? ': kept a PDF of it' : ''}. Do not click it again. Its text:\n\n${asPage.text}\n\nRead the ${year} figures from it, then carry on.`);
                break;
              }
              // On the owner's computer a large bill (San Diego's run to 4 MB) can take longer than the click waits:
              // wait for it here rather than have the agent click again (each click is another download).
              for (const until = Date.now() + (remoteFiles ? 45_000 : 0); !pdf && Date.now() < until;) {
                await page.waitForTimeout(2000);
                pdf = (await remoteFiles!().catch(() => [] as Buffer[])).find(b => b.subarray(0, 1024).includes('%PDF-')) ?? null;
              }
              if (!pdf) {
                if (remoteFiles) waiting.push(year);
                content = await after(remoteFiles
                  ? `The ${year} bill has not come down yet. It is kept if it arrives — do not click it again. If the bill opened as a page instead, read it there. Carry on.`
                  : 'No PDF came back from that click. If the bill opened as a page instead, carry on reading it; try a "Print Bill" or "PDF" link if there is one.');
                break;
              }
              const kept = keep(pdf, year);
              // Its text, so the figures are read from the bill now (the agent cannot open a PDF): a lookup that kept
              // eight bills and saw none of them reported no figures at all.
              const { layoutText } = await import('./pdfForms');
              const billText = kept === year ? (await layoutText(pdf).catch(() => '')).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').slice(0, 12_000) : '';
              content = await after(kept === year
                ? `Kept the ${year} tax bill PDF (${Math.round(pdf.length / 1024)} KB).${billText.length > 200 ? ` Its text:\n\n${billText}\n\nRead the year it is for and its figures from it (report that year, whatever you called it), then carry on.` : ' Carry on.'}`
                : `That is the same PDF as the ${kept} bill already kept — not kept again.`);
              break;
            }
            case 'tick_captcha': {
              if (!(await tickCaptcha(page))) { content = await after('There is no visible checkbox on this page: press the search.'); break; }
              if (await captchaPassed(page)) { content = await after('Ticked: it passed. Press the search now.'); break; }
              if (!remote) { content = await after('Ticked, but it did not pass (a picture check, most likely). In Sollux\'s browser that cannot be done: report found false and say the lookup needs the owner\'s computer connected.'); break; }
              // The owner's own Chrome: they can finish a picture check in that window. Wait for it.
              say('Tick "I\'m not a robot" in the Chrome window on your computer — the lookup carries on once it passes');
              const until = Date.now() + OWNER_CHECK_MS;
              let passed = false;
              while (!passed && Date.now() < until && !(await cancelled())) {
                await page.waitForTimeout(2500);
                passed = await captchaPassed(page);
              }
              content = await after(passed ? 'The owner finished the check: it passed. Press the search now (if the page has not moved on already).' : 'The check was not finished in time: report found false and say the county site asked for a human check.');
              break;
            }
            case 'goto': {
              const url = new URL(String(i.url), page.url());
              if (url.protocol !== 'https:') { content = 'Refused: https only.'; break; }
              say(`opening ${url.hostname}`);
              await page.goto(url.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
              content = await after('Opened.');
              break;
            }
            default: content = `Unknown tool ${u.name}`;
          }
        } catch (err) {
          // The run's tab closed but a tab it opened is still there (the site moved on to it): work there.
          if (page.isClosed()) { const live = opened.filter(t => !t.isClosed()).pop(); if (live) page = live; }
          if (lost()) {
            // The browser went under the call: open it again where the run was, or stop before spending more.
            const back = await reopen();
            if (!back) return result({ input: null, error: droppedError(), steps, costUsd });
            reopenedNow = true;
            content = `${back}\n\n${await describe(page, []).catch(() => '')}`;
          } else content = `That did not work: ${err instanceof Error ? err.message.split('\n')[0].slice(0, 200) : String(err)}\n\n${await describe(page, []).catch(() => '')}`;
        }
        noteUrl();
        results.push({ type: 'tool_result', tool_use_id: u.id, content });
      }
      // Gone after the calls finished (no call failed on it): open it again now, not after the next answer is paid for.
      const extra: Anthropic.TextBlockParam[] = [];
      if (!reopenedNow && lost()) {
        const back = await reopen();
        if (!back) return result({ input: null, error: droppedError(), steps, costUsd });
        extra.push({ type: 'text', text: `${back}\n\n${await describe(page, []).catch(() => '')}` });
      }
      messages.push({ role: 'user', content: [...results, ...extra] });
    }
  } catch (err) {
    return result({ input: null, error: err instanceof Error ? err.message.split('\n')[0] : String(err), steps, costUsd });
  } finally {
    await close();
  }
}

const sameYear = sameTaxYear;
const at = (d: string | null | undefined) => (d ? new Date(`${d}T12:00:00Z`) : undefined);
/** Only what the county showed: a null leaves the field as it was. */
function present<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;
}

/**
 * The tax bill PDFs a lookup downloaded, read with the same reader as + Year → upload (documentReader `tax_bill`): the
 * year each is for (it goes on that year, whatever year the agent called it) and its figures. Copies of one bill — a
 * county site that builds a fresh PDF on each click — are read once, by their text without the time it was printed.
 * A bill for another parcel is dropped. Returns what was read, the bills to keep, and what the reads cost.
 */
async function readLookupBills(p: Prop, bills: { taxYear: string; pdf: Buffer }[], report: LookupReport | null, say: (t: string) => void): Promise<{ reads: Record<string, any>[]; bills: { taxYear: string; pdf: Buffer }[]; costUsd: number }> {
  const { readDocument } = await import('./documentReader');
  const { layoutText } = await import('./pdfForms');
  const startedAt = new Date();
  const apn = (p.apn ?? '').replace(/\D/g, '');
  const read = new Map<string, string>(); // a bill's text → the year it read as
  const reads: Record<string, any>[] = [];
  const kept: { taxYear: string; pdf: Buffer }[] = [];
  for (const [i, b] of bills.entries()) {
    say(`reading the bills it downloaded · ${i + 1} of ${bills.length}`);
    const text = (await layoutText(b.pdf).catch(() => '')).replace(/\b\d{1,2}:\d{2}(:\d{2})?\s*[AP]M\b/gi, '').replace(/\s+/g, ' ').trim();
    const twin = text.length > 200 ? read.get(text) : undefined;
    if (twin) { kept.push({ ...b, taxYear: twin }); continue; }
    // The agent read this year's figures (from the bill's text, or the site): nothing to pay for again.
    if (report?.years?.some(y => sameTaxYear(y.taxYear, b.taxYear) && y.annualTaxAmount != null)) { kept.push(b); if (text.length > 200) read.set(text, b.taxYear); continue; }
    try {
      const { fields } = await withAiContext({ userId: p.userId, source: 'tax-lookup' }, () => readDocument('tax_bill', [{ name: `tax-bill-${i + 1}.pdf`, data: b.pdf.toString('base64') }], p.userId));
      const billApn = String(fields.apn ?? '').replace(/\D/g, '');
      if (billApn.length >= 9 && apn.length >= 9 && billApn.slice(0, 9) !== apn.slice(0, 9)) continue; // another parcel's bill
      const year = typeof fields.taxYear === 'string' && fields.taxYear.trim() ? fields.taxYear.trim() : b.taxYear;
      if (text.length > 200) read.set(text, year);
      kept.push({ ...b, taxYear: year });
      reads.push({ ...fields, taxYear: year });
    } catch (err) {
      console.warn('[TaxLookup] a downloaded bill was not read:', err instanceof Error ? err.message : err);
      kept.push(b);
    }
  }
  const spent = await db.aiUsage.aggregate({ where: { userId: p.userId, feature: 'read-tax_bill', createdAt: { gte: startedAt } }, _sum: { costUsd: true } }).catch(() => null);
  return { reads, bills: kept, costUsd: Number(spent?._sum.costUsd ?? 0) };
}

/**
 * Put each downloaded tax bill PDF on its tax year (the year's "bill" in Sollux, read through a signed URL) — only on a
 * year on file that has none, so a bill the owner uploaded is never replaced, and only a bill whose heading names that
 * year or none (lib/taxLookupReport.ts `billYearOf`): one headed with another year — this year's bill clicked for an
 * earlier one, a county's reprint of an unpaid year — is not that year's statement. How many were put. `io` is a
 * test's stand-in for storage and the PDF's text.
 */
export async function saveBillPdfs(userId: string, propertyId: string, bills: { taxYear: string; pdf: Buffer }[],
  io: { upload: (key: string, pdf: Buffer) => Promise<unknown>; text: (pdf: Buffer) => Promise<string> } = {
    upload: (key, pdf) => uploadDocument(key, pdf, 'application/pdf'),
    text: async pdf => (await import('./pdfForms')).layoutText(pdf),
  }): Promise<number> {
  const years = await db.taxAssessment.findMany({ where: { propertyId }, select: { id: true, taxYear: true, documentS3Key: true } });
  let put = 0;
  for (const b of bills) {
    const y = years.find(x => sameTaxYear(x.taxYear, b.taxYear));
    if (!y || y.documentS3Key) continue;
    const named = billYearOf(await io.text(b.pdf).catch(() => ''));
    if (named && !sameTaxYear(named, b.taxYear)) { console.log(`[TaxLookup] ${propertyId}: a bill headed ${named} was not put on ${b.taxYear}`); continue; }
    const key = `${userId}/taxes/${propertyId}/${Date.now()}_county-bill-${b.taxYear.replace(/[^0-9A-Za-z-]/g, '_')}.pdf`;
    try {
      await io.upload(key, b.pdf);
      await db.taxAssessment.update({ where: { id: y.id }, data: { documentS3Key: key } });
      y.documentS3Key = key;
      put++;
    } catch (err) { console.warn('[TaxLookup] bill PDF not stored:', err instanceof Error ? err.message : err); }
  }
  return put;
}

/** Whether a year not on file has its tax logged already: a payment for it, an expense, or bills on a tax account in its months. */
async function loggedOtherwise(propertyId: string, taxYear: string): Promise<boolean> {
  const fy = Number(taxYear.slice(0, 4));
  const paid = await db.propertyTaxPayment.findMany({ where: { propertyId, taxAssessmentId: null }, select: { taxYear: true } });
  if (paid.some(p => sameYear(p.taxYear, taxYear))) return true;
  const during = { gte: new Date(`${fy}-07-01T00:00:00Z`), lt: new Date(`${fy + 1}-07-01T00:00:00Z`) };
  if (await db.expense.count({ where: { propertyId, category: 'PROPERTY_TAX', date: during } })) return true;
  return (await db.statement.count({ where: { utilityAccount: { propertyId, category: 'TAXES' }, dueDate: during } })) > 0;
}

export async function saveReport(propertyId: string, r: LookupReport): Promise<{ years: number; defaults: number; added: number }> {
  const now = new Date();
  const prop = await db.property.findUnique({ where: { id: propertyId }, select: { apn: true, county: true, state: true } });
  // The parcel number (and county) the county site showed fill what is missing.
  const fill = { ...(r.apn && !prop?.apn ? { apn: r.apn } : {}), ...(r.county && !prop?.county ? { county: r.county.replace(/\s+county$/i, '') } : {}) };
  if (Object.keys(fill).length) await db.property.update({ where: { id: propertyId }, data: fill });
  const existing = await db.taxAssessment.findMany({ where: { propertyId } });
  // Paid years read from their own bills: one paid by a redemption keeps no installment dates, and one whose tax the
  // owner logged another way is not added, so costs count it once. New ones are the lender's when the tax is escrowed.
  const fromBills = (r.years ?? []).some(y => y.fillOnly);
  const redeemed = fromBills ? (await db.taxDefault.findMany({ where: { propertyId }, select: { taxYear: true, coversYears: true } })).flatMap(d => [d.taxYear, ...d.coversYears]) : [];
  const escrowLoanId = [...existing].sort((a, b) => b.taxYear.localeCompare(a.taxYear))[0]?.escrowLoanId ?? null;
  let years = 0, added = 0;
  for (const y of r.years ?? []) {
    // The year's total: as shown, or both installments' sum; one installment alone is not the year.
    const total = y.annualTaxAmount ?? (y.installment1Amount != null && y.installment2Amount != null ? Number((y.installment1Amount + y.installment2Amount).toFixed(2)) : null);
    // California's two secured installments are equal halves: one shown is half
    // the year. Used only for a year not yet on file — never over a real total.
    const one = y.installment1Amount ?? y.installment2Amount;
    const estimate = total == null && one != null && prop?.state === 'CA' ? Number((one * 2).toFixed(2)) : null;
    const data = present({
      annualTaxAmount: total, status: y.status ?? undefined,
      installment1Amount: y.installment1Amount, installment1Due: at(y.installment1Due), installment1Delinquent: at(y.installment1Delinquent), installment1Paid: at(y.installment1Paid),
      installment2Amount: y.installment2Amount, installment2Due: at(y.installment2Due), installment2Delinquent: at(y.installment2Delinquent), installment2Paid: at(y.installment2Paid),
      billNumber: y.billNumber, assessedValue: y.assessedValue, landValue: y.landValue, improvementValue: y.improvementValue, marketValue: y.marketValue,
      exemptionsValue: y.exemptionsValue, exemptionsNote: y.exemptionsNote, baseYear: y.baseYear, taxRate: y.taxRate,
      specialAssessmentsJson: y.specialAssessments?.length ? (y.specialAssessments as unknown as Prisma.InputJsonValue) : undefined,
      installment1Penalty: y.installment1Penalty, installment2Penalty: y.installment2Penalty,
      penaltiesOwed: y.penaltiesOwed, balanceOwed: y.balanceOwed, apn: r.apn, taxingAuthority: r.taxingAuthority,
      sourceUrl: y.pageUrl ?? r.sourceUrl, sourceNote: y.readFrom, lookedUpAt: now,
    });
    const match = existing.find(e => sameYear(e.taxYear, y.taxYear));
    if (y.fillOnly && redeemed.some(d => sameYear(d, y.taxYear))) { delete (data as any).installment1Paid; delete (data as any).installment2Paid; }
    if (match) {
      // Its bill fills the blanks: the dates and figures on file (a logged payment's) stand; its status moves on.
      const fill = y.fillOnly ? Object.fromEntries(Object.entries(data).filter(([k]) => (match as Record<string, unknown>)[k] == null || (k === 'status' && match.status !== 'PAID'))) : data;
      await db.taxAssessment.update({ where: { id: match.id }, data: fill as any }); years++;
    }
    else if ((total ?? estimate) != null && !(y.fillOnly && await loggedOtherwise(propertyId, y.taxYear))) {
      const note = total == null ? 'Annual total taken as twice the installment shown (California installments are equal halves).' : undefined;
      const created = await db.taxAssessment.create({ data: { propertyId, taxYear: y.taxYear, ...(data as any), annualTaxAmount: (total ?? estimate)!, ...(y.fillOnly && escrowLoanId ? { escrowLoanId } : {}), ...(note ? { notes: note } : {}) } });
      existing.push(created);
      years++; added++;
    }
  }
  const knownDefaults = await db.taxDefault.findMany({ where: { propertyId }, select: { id: true, taxYear: true } });
  let defaults = 0;
  for (const d of r.defaults ?? []) {
    const data = present({
      status: d.status ?? undefined, defaultNumber: d.defaultNumber, defaultDate: at(d.defaultDate), taxAmount: d.taxAmount, penalties: d.penalties, costs: d.costs,
      amountToRedeem: d.amountToRedeem, redeemGoodThrough: at(d.redeemGoodThrough), powerToSellDate: at(d.powerToSellDate),
      payPlanJson: d.payPlan && Object.values(d.payPlan).some(v => v != null) ? (d.payPlan as Prisma.InputJsonValue) : undefined,
      certificateNumber: d.certificateNumber, certificateHolder: d.certificateHolder, certificateRate: d.certificateRate, certificateIssued: at(d.certificateIssued),
      redeemedOn: at(d.redeemedOn), notes: d.notes, sourceUrl: r.sourceUrl, lookedUpAt: now,
      coversYears: d.coversYears ?? undefined,
    });
    const match = knownDefaults.find(k => sameYear(k.taxYear, d.taxYear));
    if (match) await db.taxDefault.update({ where: { id: match.id }, data: data as any });
    else { const c = await db.taxDefault.create({ data: { propertyId, taxYear: d.taxYear, ...(data as any) } }); knownDefaults.push({ id: c.id, taxYear: c.taxYear }); }
    defaults++;
  }
  return { years, defaults, added };
}
