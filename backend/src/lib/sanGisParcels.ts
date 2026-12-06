/**
 * A San Diego County parcel number from a street address, by the county's public address points (SanGIS ADDRAPN:
 * every situs address in the county — the 18 cities and the unincorporated areas — with its APN). The county
 * assessor no longer searches by address online, and its permit site (Accela, "Look Up Property Information")
 * only holds unincorporated parcels: a city address such as one in Oceanside finds nothing there, which is where
 * the browser search ended up when this lookup came back empty. Pure parts here; the request is
 * services/propertyTaxLookup.ts.
 *
 * The layer's own field list decides which fields to use (`pickFields`), rather than names assumed from its
 * documentation; a house number kept as text is compared as text; a point whose ZIP differs is still the property's
 * when its community is the property's city (a ZIP on file can be a mailing ZIP).
 */

export const SANDIEGO_ADDRAPN = 'https://gis-public.sandiegocounty.gov/arcgis/rest/services/sdep_warehouse/ADDRAPN/MapServer/0';

const SD_PLACES = /^(san diego|oceanside|escondido|carlsbad|vista|san marcos|chula vista|el cajon|la mesa|santee|poway|encinitas|national city|imperial beach|lemon grove|coronado|del mar|solana beach|fallbrook|ramona|valley center|alpine|lakeside|spring valley|bonita|jamul|julian|borrego springs|la jolla|rancho bernardo|rancho santa fe|cardiff|leucadia|bonsall|pauma valley|pine valley|campo|descanso|potrero|dulzura|boulevard|jacumba|ranchita|warner springs|santa ysabel|rancho san diego)$/i;

/** In San Diego County, by the county on file or the city. */
export function inSanDiegoCounty(p: { state: string; county?: string | null; city: string }): boolean {
  return String(p.state).toUpperCase() === 'CA' && (/^san diego$/i.test(String(p.county ?? '').replace(/\s+county$/i, '').trim()) || SD_PLACES.test(p.city.trim()));
}

const SUFFIX: Record<string, string> = { STREET: 'ST', AVENUE: 'AVE', ROAD: 'RD', DRIVE: 'DR', LANE: 'LN', COURT: 'CT', PLACE: 'PL', BOULEVARD: 'BLVD', CIRCLE: 'CIR', TERRACE: 'TER', PARKWAY: 'PKWY', HIGHWAY: 'HWY', TRAIL: 'TRL', POINT: 'PT', GLEN: 'GLN', SQUARE: 'SQ' };

/**
 * A street address's house number, direction, name and type ("1200 N Elm Grove Ln #4" → 1200, N, ELM GROVE, LN).
 * A building over several numbers ("1200-1202 Elm Grove Ln", a duplex) gives the range: `num` to `numTo` — the
 * county's address point can be at either, and reading only one found nothing.
 */
export function streetParts(address: string): { num: number; numTo: number | null; dir: string | null; name: string; suffix: string | null } | null {
  const m = address.toUpperCase().replace(/,.*$/, '').match(/^\s*(\d+)(?:\s*[-–&]\s*(\d+))?\s+(?:(N|S|E|W|NORTH|SOUTH|EAST|WEST)\.?\s+)?([A-Z0-9' ]+?)(?:\s+(ST|STREET|AVE|AVENUE|RD|ROAD|DR|DRIVE|LN|LANE|WAY|CT|COURT|PL|PLACE|BLVD|BOULEVARD|CIR|CIRCLE|TER|TERRACE|PKWY|PARKWAY|HWY|HIGHWAY|TRL|TRAIL|PT|POINT|LOOP|ROW|GLN|GLEN|SQ|SQUARE))?\.?(?:\s+(?:#|APT|UNIT|STE|SUITE)\s*\S+)?\s*$/);
  if (!m) return null;
  const num = Number(m[1]);
  const to = m[2] ? Number(m[2]) : null;
  const dir = m[3] ? m[3][0] : null;
  const suffix = m[5] ? SUFFIX[m[5]] ?? m[5] : null;
  return { num, numTo: to != null && to > num && to - num <= MAX_RANGE ? to : null, dir, name: m[4].trim(), suffix };
}

/** The widest house-number range read as one building's; wider is not a building ("2-1200" is something else). */
const MAX_RANGE = 40;

/** "1200 ELM GROVE", or "1200-1202 ELM GROVE" for a range: what the search was for, in a sentence. */
export function addressLabel(parts: { num: number; numTo?: number | null; name: string }): string {
  return `${parts.num}${parts.numTo ? `-${parts.numTo}` : ''} ${parts.name}`;
}

export interface LayerFields { num: string; numIsText: boolean; name: string; suffix: string | null; apn: string; zip: string | null; community: string | null }

/** The layer's fields for the house number, street name, type, APN, ZIP and community, from its own field list. */
export function pickFields(fields: { name: string; type?: string }[] | null | undefined): LayerFields {
  const list = Array.isArray(fields) ? fields : [];
  const find = (exact: string, like: RegExp) => list.find(f => f.name.toUpperCase() === exact) ?? list.find(f => like.test(f.name));
  const num = find('ADDRNMBR', /^(ADDR|ADD|HOUSE|STREET|ST)_?(NO|NUM|NMBR|NUMBER)$/i);
  const name = find('ADDRNAME', /^(ADDR|STREET|ST)_?NAME$/i);
  const suffix = find('ADDRSFX', /^(ADDR|STREET|ST)_?(SFX|SUFFIX|TYPE)$/i);
  const apn = find('APN', /^APN|^PARCEL_?(NO|NUM|ID)?$/i);
  const zip = find('ADDRZIP', /ZIP/i);
  const community = find('COMMUNITY', /^(COMMUNITY|ADDRCITY|CITY|MUNICIPAL|JURIS)/i);
  return {
    num: num?.name ?? 'ADDRNMBR', numIsText: /string/i.test(num?.type ?? ''), name: name?.name ?? 'ADDRNAME',
    suffix: suffix?.name ?? null, apn: apn?.name ?? 'APN', zip: zip?.name ?? null, community: community?.name ?? null,
  };
}

/** The query's where clause: the house number (or any number of its range) and the street name's start. */
export function whereFor(parts: { num: number; numTo?: number | null; name: string }, f: LayerFields, numAsText = f.numIsText): string {
  return `${numberClause(f, parts.num, parts.numTo ?? parts.num, numAsText)} AND UPPER(${f.name}) LIKE '${parts.name.replace(/'/g, "''")}%'`;
}

/** The house numbers from `lo` to `hi`: a range for a number field, each number listed for a text one (text compares '998' > '1000'). */
function numberClause(f: LayerFields, lo: number, hi: number, numAsText: boolean): string {
  if (lo === hi) return `${f.num}=${numAsText ? `'${lo}'` : lo}`;
  if (!numAsText) return `${f.num}>=${lo} AND ${f.num}<=${hi}`;
  const each: string[] = [];
  for (let n = lo; n <= hi; n++) each.push(`'${n}'`);
  return `${f.num} IN (${each.join(',')})`;
}

/** How far either side of the number the nearest addresses on the street are looked for. */
export const NEARBY_SPAN = 12;

/** The same street's address points near the number: asked only when there is none at the number itself. */
export function nearbyWhere(parts: { num: number; numTo?: number | null; name: string }, f: LayerFields, numAsText = f.numIsText): string {
  const lo = Math.max(1, parts.num - NEARBY_SPAN), hi = (parts.numTo ?? parts.num) + NEARBY_SPAN;
  return `${numberClause(f, lo, hi, numAsText)} AND UPPER(${f.name}) LIKE '${parts.name.replace(/'/g, "''")}%'`;
}

/**
 * The parcels of the nearest address points on the street, on the same side (odd or even numbers), closest first —
 * for the owner to pick from when the county has no point at the property's own number (an address written another
 * way, a unit's number that is not the parcel's). Each says it is near, not at, the number.
 */
export function nearbyCandidates(features: { attributes?: Record<string, unknown> }[], f: LayerFields, parts: { num: number; numTo?: number | null; name: string; suffix: string | null }, p: { zip: string; city: string }, max = 6): ParcelPoint[] {
  const lo = parts.num, hi = parts.numTo ?? parts.num;
  const numOf = (x: { attributes?: Record<string, unknown> }) => Number(String(x.attributes?.[f.num] ?? '').replace(/\D/g, ''));
  const off = (n: number) => (n < lo ? lo - n : n > hi ? n - hi : 0);
  const near = features
    .filter(x => { const n = numOf(x); return Number.isFinite(n) && n > 0 && off(n) > 0 && n % 2 === lo % 2; })
    .sort((a, b) => off(numOf(a)) - off(numOf(b)));
  const note = `Nearby — not at ${addressLabel(parts)}`;
  return candidatesFrom(near, f, { ...p, suffix: parts.suffix }).slice(0, max).map(c => ({ ...c, note }));
}

export interface ParcelPoint { apn: string; situsAddress: string | null; owner: null; note: string | null }

/**
 * The parcels the address points name, one per APN, printed as the county does (123-456-78-00). A point in another
 * ZIP is another street of the same name unless its community is the property's city; where the layer gives the
 * street type, a point of another type (Elm Ct beside Elm St) is left out when one of the right type is there.
 */
export function candidatesFrom(features: { attributes?: Record<string, unknown> }[], f: LayerFields, p: { zip: string; city: string; suffix: string | null }): ParcelPoint[] {
  const zip = String(p.zip ?? '').slice(0, 5);
  const city = p.city.trim().toUpperCase();
  const rows = features.map(x => x.attributes ?? {}).filter(a => {
    const z = f.zip ? String(a[f.zip] ?? '').slice(0, 5) : '';
    if (!z || !zip || z === zip) return true;
    const c = f.community ? String(a[f.community] ?? '').trim().toUpperCase() : '';
    return !!c && !!city && (c === city || c.includes(city) || city.includes(c));
  });
  const ofType = p.suffix && f.suffix ? rows.filter(a => String(a[f.suffix!] ?? '').toUpperCase() === p.suffix) : [];
  const use = ofType.length ? ofType : rows;
  const out = new Map<string, ParcelPoint>();
  for (const a of use) {
    const apn = String(a[f.apn] ?? '').replace(/\D/g, '');
    if (!/^\d{8,10}$/.test(apn)) continue;
    const situs = [a[f.num], a.ADDRPDIR, a[f.name], f.suffix ? a[f.suffix] : null, f.community ? a[f.community] : null].filter(v => v != null && String(v).trim()).join(' ');
    const pretty = apn.length === 10 ? `${apn.slice(0, 3)}-${apn.slice(3, 6)}-${apn.slice(6, 8)}-${apn.slice(8)}` : apn;
    if (!out.has(pretty)) out.set(pretty, { apn: pretty, situsAddress: situs || null, owner: null, note: null });
  }
  return [...out.values()];
}
