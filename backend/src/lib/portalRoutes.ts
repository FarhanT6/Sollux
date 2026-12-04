/**
 * What Sollux knows about particular customer portals that their pages do not say.
 *
 * City of Oceanside's water portal (VertexOne's WaterSmart, `oceanside.watersmart.com`): Billing → View
 * Bill shows only the amount and due date. The agent took that page for the bill and saved it as the
 * statement — a screenshot in place of the statement PDF, with no charges or usage — because nothing on
 * the page pointed to the PDF. The statement is behind Pay Bill: the payment page offers to view the bill
 * itself, as a PDF to download.
 *
 * A portal listed here with `givesPdfs` is one whose saved pages are stand-ins (services/pageSaved.ts):
 * the PDF is fetched for them and replaces them, and the agent is refused a page for an older bill.
 */
export interface PortalRoute {
  match: RegExp;
  name: string;
  /** The portal gives statement PDFs, even where its bill page does not show the way to them. */
  givesPdfs: boolean;
  /** How to reach the statements, told to the agent. */
  route: string;
}

export const PORTAL_ROUTES: PortalRoute[] = [
  {
    match: /(^|\.)watersmart\.com$/i,
    name: 'WaterSmart (VertexOne)',
    givesPdfs: true,
    route: 'Billing → View Bill shows only the amount due and due date: it is NOT the statement, so never save it with save_page_as_statement. '
      + 'The statement PDF is behind Pay Bill: click Pay Bill (it may open the payment site in a new tab or another site — carry on there), '
      + 'and on the bill it shows use the link to view the bill / statement / invoice, which opens the statement PDF; download it with download_statement. '
      + 'Past bills: the payment site\'s bill or invoice history (or View Bill → "Recent Invoice and Payment History" / "Closed Invoices") lists them, each with its own view link. '
      + 'Never pay: do not choose an amount or a payment method, and do not press anything that submits a payment.',
  },
];

/** What Sollux knows about the portal at this host, if anything. */
export function routeFor(host: string | null | undefined): PortalRoute | null {
  if (!host) return null;
  return PORTAL_ROUTES.find(r => r.match.test(host)) ?? null;
}

/** A portal known to give statement PDFs, whatever has been fetched from it so far. */
export const knownPdfPortal = (host: string | null | undefined): boolean => !!routeFor(host)?.givesPdfs;
