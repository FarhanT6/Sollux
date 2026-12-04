/**
 * What Sollux learns about each kind of billing portal, and tells the agent at the start of every run on it.
 *
 * A fix used to be written by hand for one provider at a time (City of Oceanside's PDF behind Pay Bill,
 * lib/portalRoutes.ts) after the owner noticed something wrong. Now each run teaches the playbook of the
 * portal's software (lib/portalVendors.ts — shared by every utility on that software, every owner):
 *  - a run that downloaded the statement PDF records the links it took to get there (`pdfRoute`), and the
 *    next run on any portal of that software is told to go that way first;
 *  - a run that ended with only the bill's page saved records the links it opened (`triedNoPdf`), and the
 *    next run is told the PDF is likely behind another link, and to try the others before saving a page;
 *  - after three page-only runs and never a PDF, the software is taken to give none (`givesPdfs` false),
 *    and its pages are saved without the extra look. A portal known to give PDFs is never set so.
 * Only link texts are kept — no digits, addresses or names (`routeLabels`).
 */
import { Prisma } from '@prisma/client';
import { db } from '../config/db';
import { routeLabels, vendorOf, type PortalVendor } from '../lib/portalVendors';
import { knownPdfPortal } from '../lib/portalRoutes';

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export interface Playbook { key: string; name: string; givesPdfs: boolean | null; pdfRoute: string[]; triedNoPdf: string[]; pdfRuns: number; pageRuns: number; failedRuns: number }

export async function playbookFor(vendor: PortalVendor | null): Promise<Playbook | null> {
  if (!vendor) return null;
  const row = await db.portalPlaybook.findUnique({ where: { key: vendor.key } }).catch(() => null);
  if (!row) return null;
  return { key: row.key, name: row.name, givesPdfs: row.givesPdfs, pdfRoute: asList(row.pdfRoute), triedNoPdf: asList(row.triedNoPdf), pdfRuns: row.pdfRuns, pageRuns: row.pageRuns, failedRuns: row.failedRuns };
}

/** What the agent is told about this portal's software at the start of a run, or null when nothing is known. */
export function playbookNote(pb: Playbook | null): string | null {
  if (!pb) return null;
  const what = pb.key.startsWith('site:') ? 'On this site' : `On this portal software (${pb.name}, which many utilities use)`;
  if (pb.pdfRoute.length) return `${what}, an earlier run reached the statement PDF through: ${pb.pdfRoute.join(' → ')}. Go that way first.`;
  if (pb.givesPdfs === false) return `${what}, earlier runs found no statement PDFs: the bill's own page is the statement.`;
  if (pb.triedNoPdf.length) return `${what}, earlier runs found only the bill's page after opening: ${pb.triedNoPdf.join(', ')}. The statement PDF is likely behind another link: try the billing links not in that list first (Pay Bill, Statements, Bill History, Documents, Paperless, View Bill PDF) before saving a page.`;
  return null;
}

/** Whether a page should not be saved yet in this run: the portal may give a PDF the run has not looked for. */
export function exploreBeforePage(pb: Playbook | null): boolean {
  return !pb || (pb.givesPdfs !== false && pb.pageRuns < 3);
}

/** A portal's software known (or learned) to give statement PDFs (services/pageSaved.ts accountGivesPdfs). */
export async function softwareGivesPdfs(host: string | null | undefined): Promise<boolean> {
  if (!host) return false;
  if (knownPdfPortal(host)) return true;
  const v = vendorOf(host);
  if (!v || v.key.startsWith('site:')) return false;
  return (await db.portalPlaybook.findUnique({ where: { key: v.key }, select: { givesPdfs: true } }).catch(() => null))?.givesPdfs === true;
}

/** What one run taught the playbook. */
export async function learnFromRun(vendor: PortalVendor | null, run: { gotPdf: boolean; pageOnly: boolean; failed: boolean; code: string; toPdf: string[] | null; clicked: string[] }, host?: string | null): Promise<void> {
  if (!vendor) return;
  const prev = await db.portalPlaybook.findUnique({ where: { key: vendor.key } }).catch(() => null);
  const toPdf = run.toPdf ? routeLabels(run.toPdf) : [];
  const clicked = routeLabels(run.clicked);
  const tried = run.pageOnly ? [...new Set([...asList(prev?.triedNoPdf), ...clicked])].slice(-20) : asList(prev?.triedNoPdf);
  const pdfRuns = (prev?.pdfRuns ?? 0) + (run.gotPdf ? 1 : 0);
  const pageRuns = (prev?.pageRuns ?? 0) + (run.pageOnly ? 1 : 0);
  const givesPdfs = run.gotPdf ? true
    : prev?.givesPdfs === true ? true
    : pdfRuns === 0 && pageRuns >= 3 && !knownPdfPortal(host) ? false
    : prev?.givesPdfs ?? null;
  const data = {
    name: vendor.name, givesPdfs,
    pdfRoute: (toPdf.length ? toPdf : asList(prev?.pdfRoute)) as unknown as Prisma.InputJsonValue,
    triedNoPdf: tried as unknown as Prisma.InputJsonValue,
    pdfRuns, pageRuns, failedRuns: (prev?.failedRuns ?? 0) + (run.failed ? 1 : 0), lastCode: run.code,
  };
  await db.portalPlaybook.upsert({ where: { key: vendor.key }, create: { key: vendor.key, ...data }, update: data }).catch(err => console.warn('[Playbook] not saved:', err instanceof Error ? err.message : err));
}
