/**
 * The billing software behind a provider's portal. Most utilities do not build their own portal: they run
 * one of a handful of vendors' (VertexOne's WaterSmart, Paymentus, InvoiceCloud, Tyler, NISC SmartHub,
 * KUBRA…), each laid out the same way for every utility on it. What Sollux learns on one (how the statement
 * PDF is reached, services/portalPlaybooks.ts) is kept by vendor, so a fix found on one utility's portal
 * serves every utility on the same software. Known by the site's address, else by what the page prints
 * ("Powered by Paymentus", "© VertexOne"). A portal of no known vendor is its own: `site:<domain>`.
 */
export interface PortalVendor { key: string; name: string }

const VENDORS: { key: string; name: string; host: RegExp; text?: RegExp }[] = [
  { key: 'watersmart', name: 'WaterSmart (VertexOne)', host: /(^|\.)watersmart\.com$/i, text: /\bvertexone\b|\bwatersmart\b/i },
  { key: 'paymentus', name: 'Paymentus', host: /(^|\.)paymentus\.com$/i, text: /powered by paymentus|\bpaymentus\b/i },
  { key: 'invoicecloud', name: 'InvoiceCloud', host: /(^|\.)invoicecloud\.(com|net)$/i, text: /\binvoice ?cloud\b/i },
  { key: 'tyler-munis', name: 'Tyler Munis self service', host: /(^|\.)munisselfservice\.com$/i, text: /\bmunis\b.*self service|tyler technologies/i },
  { key: 'smarthub', name: 'NISC SmartHub', host: /(^|\.)smarthub\.coop$/i, text: /\bsmarthub\b/i },
  { key: 'kubra', name: 'KUBRA', host: /(^|\.)(kubra\.io|kubra\.com|ipn\d*\.paymentus\.com)$/i, text: /\bkubra\b/i },
  { key: 'xpressbillpay', name: 'Xpress Bill Pay', host: /(^|\.)xpressbillpay\.com$/i },
  { key: 'municipal-online-payments', name: 'Municipal Online Payments', host: /(^|\.)municipalonlinepayments\.com$/i },
  { key: 'papergov', name: 'Papergov', host: /(^|\.)papergov\.com$/i },
  { key: 'govpaynow', name: 'GovPayNow', host: /(^|\.)govpaynow\.com$/i },
  { key: 'doxo', name: 'doxo', host: /(^|\.)doxo\.com$/i },
  { key: 'billerpayments', name: 'Biller Payments', host: /(^|\.)billerpayments\.com$/i },
  { key: 'smartbill', name: 'SmartBill', host: /(^|\.)smartbill\.com$/i },
  { key: 'ebillcity', name: 'eBill City', host: /(^|\.)ebillcity\.com$/i },
  { key: 'nexbillpay', name: 'NexBillPay', host: /(^|\.)nexbillpay\.com$/i },
];

const rootOf = (host: string) => host.toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');

/**
 * The vendor behind a portal: by its address first, else by what its page prints; else the site itself.
 * A page's wording is only trusted near the edges (the vendor's name in a footer or header), so an
 * electric company's bill mentioning a "smart hub" thermostat does not pass for SmartHub.
 */
export function vendorOf(host: string | null | undefined, pageText?: string | null): PortalVendor | null {
  const h = (host ?? '').toLowerCase();
  if (!h) return null;
  const byHost = VENDORS.find(v => v.host.test(h));
  if (byHost) return { key: byHost.key, name: byHost.name };
  const text = pageText ? `${pageText.slice(0, 1500)}\n${pageText.slice(-2500)}` : '';
  const byText = text ? VENDORS.find(v => v.text && v.text.test(text)) : undefined;
  if (byText) return { key: byText.key, name: byText.name };
  const root = rootOf(h);
  return { key: `site:${root}`, name: root };
}

/**
 * The link texts of a route through a portal, safe to keep and share between owners: no digits (account and
 * street numbers), no addresses, emails or names in greetings, nothing long; repeats dropped.
 */
export function routeLabels(labels: (string | null | undefined)[]): string[] {
  const out: string[] = [];
  for (const raw of labels) {
    const l = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (!l || l.length > 40 || /\d|@|,|^(hi|hello|welcome)\b/i.test(l)) continue;
    if (/^(log ?in|sign ?in|submit|continue|next|ok|close|accept|i agree|got it|dismiss|no thanks)$/i.test(l)) continue;
    if (out[out.length - 1]?.toLowerCase() === l.toLowerCase()) continue;
    out.push(l);
  }
  return out.slice(-8);
}
