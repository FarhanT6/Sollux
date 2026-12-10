/**
 * A county's tax pages read with no browser: MPTS gives each parcel a Tax Details page per fiscal year at its own
 * address, so Sollux's server reads the current year and the years before it — a lookup from a phone with the
 * owner's computer off sat "Waiting for a browser". Made-up parcel and pages.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directPagesFor, pageText, looksLikeTaxPage, billLinksIn, gatherDirectPages } from '../../src/lib/taxLookupReport';

const APN = '012-345-678-000';
const page = (fy: number, extra = '') => `<html><head><script>var x = 1;</script><style>td{}</style></head><body>
  <h2>Tax Details</h2><table><tr><td>Assessment</td><td>012-345-678-000</td></tr><tr><td>Tax Year</td><td>${fy}-${fy + 1}</td></tr>
  <tr><td>1st Installment</td><td>$1,000.00</td><td>Paid 12/01/${fy}</td></tr></table>
  <a href="/MBC/imperial/tax/RollCatCS.aspx?year=${fy}&amp;asmt=012345678000">VIEW CURRENT TAX BILL</a>${extra}</body></html>`;

test("Imperial's pages are read straight, the current fiscal year first and each year before", () => {
  const pages = directPagesFor('CA', 'Imperial County', APN, '2026-12-10', 3)!;
  assert.deepEqual(pages.map(p => p.fy), [2026, 2025, 2024]);
  assert.equal(pages[1].url, 'https://common2.mptsweb.com/MBC/imperial/tax/main/012345678000/2025/0000');
  assert.equal(directPagesFor('CA', 'San Diego', '123-456-78-00', '2026-12-10'), null, 'a county that needs a browser');
  assert.equal(directPagesFor('CA', 'Imperial', null, '2026-12-10'), null, 'no parcel number');
});

test("a page's words, a refusal told from the parcel's page, the bill's link", () => {
  const t = pageText(page(2026));
  assert.match(t, /1st Installment \| \$1,000\.00 \| Paid 12\/01\/2026/);
  assert.doesNotMatch(t, /var x|td\{\}/);
  assert.equal(looksLikeTaxPage(t, APN), true);
  assert.equal(looksLikeTaxPage('Access denied. Reference #18.2f', APN), false);
  assert.equal(looksLikeTaxPage(pageText(page(2026)).replace(/\$/g, ''), APN), false, 'no figures: a search form');
  assert.deepEqual(billLinksIn(page(2026), 'https://common2.mptsweb.com/MBC/imperial/tax/main/012345678000/2026/0000'),
    ['https://common2.mptsweb.com/MBC/imperial/tax/RollCatCS.aspx?year=2026&asmt=012345678000']);
});

test('every year back until one shows nothing, each with its bill; a refused site goes to the browser', async () => {
  const pages = directPagesFor('CA', 'Imperial', APN, '2026-12-10', 6)!;
  const asked: string[] = [];
  const site = async (url: string) => {
    asked.push(url);
    if (url.includes('RollCatCS')) return `<html><body>Secured tax bill ${url.match(/year=(\d+)/)![1]} · Total $2,000.00</body></html>`;
    const fy = Number(url.match(/\/(\d{4})\/0000$/)![1]);
    return fy >= 2023 ? page(fy) : '<html><body>No records found.</body></html>';
  };
  const got = await gatherDirectPages(pages, APN, site);
  assert.equal(got.error, undefined);
  assert.deepEqual(got.read.map(r => (r.url.match(/\/(\d{4})\/0000$/) ?? r.url.match(/year=(\d{4})/))![1]), ['2026', '2026', '2025', '2025', '2024', '2024', '2023', '2023']);
  assert.ok(!asked.some(u => u.includes('/2020/')), 'stops at the first year with nothing');

  // A site that ignores the year in the address reprints the current year: read once.
  const same = await gatherDirectPages(pages, APN, async url => (url.includes('RollCat') ? null : page(2026, '<p>Printed 10:15:02 AM</p>')));
  assert.equal(same.read.length, 1);

  // Refused, or no such parcel: nothing read, and the browser takes over.
  const refused = await gatherDirectPages(pages, APN, async () => '<html><body>Please enable JavaScript and cookies</body></html>');
  assert.match(refused.error!, /did not show parcel 012-345-678-000/);
  const offline = await gatherDirectPages(pages, APN, async () => null);
  assert.equal(offline.read.length, 0);
});
