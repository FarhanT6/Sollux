/**
 * The pure parts of "Search providers" (services/providerSuggest.ts): ranking the owner's own providers
 * and the catalog against what was typed, the county's tax collector for the property, a category for a
 * name found on the map, and reading the map searches' answers.
 */
import { PROVIDER_CATALOG, foldName, type CatalogCategory } from './providerCatalog';

export type SuggestSource = 'yours' | 'catalog' | 'county' | 'nearby';

export interface ProviderSuggestion {
  name: string;
  category: CatalogCategory;
  source: SuggestSource;
  /** Where it is, or what else it is called: "Vista, CA", "also SCE". */
  detail?: string;
  /** The owner's own: the slug their accounts use. */
  slug?: string;
}

export interface Near { city?: string | null; county?: string | null; state?: string | null }

/** How well a name (and the names it goes by) matches the words typed: 0 when it does not. */
export function matchScore(query: string, name: string, aka: string[] = []): number {
  const q = foldName(query);
  if (!q) return 0;
  const words = q.split(' ');
  let best = 0;
  for (const [i, n] of [name, ...aka].entries()) {
    const f = foldName(n);
    const squashed = f.replace(/ /g, '');
    const hay = ` ${f} `;
    let s = 0;
    if (f === q || squashed === q.replace(/ /g, '')) s = 100;
    else if (f.startsWith(q) || squashed.startsWith(q.replace(/ /g, ''))) s = 80;
    else if (words.every(w => hay.includes(` ${w}`))) s = 60;          // every word starts a word of the name
    else if (words.every(w => f.includes(w))) s = 35;                  // every word inside it
    if (s && i > 0) s -= 5;                                            // a name it goes by, not its own
    best = Math.max(best, s);
  }
  return best;
}

/** The county's tax collector, said the way that state's counties say it. */
export function countyTaxCollector(county: string | null | undefined, state: string | null | undefined): string | null {
  const c = (county ?? '').replace(/\s+county$/i, '').trim();
  if (!c) return null;
  const st = (state ?? '').toUpperCase();
  if (st === 'CA') return `${c} County Treasurer-Tax Collector`;
  if (st === 'TX') return `${c} County Tax Assessor-Collector`;
  if (st === 'AZ') return `${c} County Treasurer`;
  return `${c} County Tax Collector`;
}

/** The owner's providers and the catalog's, ranked for what was typed; the property's state first. */
export function rankProviders(query: string, own: { name: string; category: string; slug?: string | null }[], near: Near, limit = 10): ProviderSuggestion[] {
  const state = (near.state ?? '').toUpperCase();
  const scored: { s: ProviderSuggestion; score: number }[] = [];
  const seen = new Set<string>();
  for (const o of own) {
    const key = foldName(o.name);
    if (!key || seen.has(key)) continue;
    const m = matchScore(query, o.name);
    if (!m) continue;
    seen.add(key);
    scored.push({ s: { name: o.name, category: o.category as CatalogCategory, source: 'yours', ...(o.slug ? { slug: o.slug } : {}) }, score: m + 30 });
  }
  for (const e of PROVIDER_CATALOG) {
    const m = matchScore(query, e.name, e.aka);
    if (!m) continue;
    // One of the owner's under the same name, or a name the catalog knows it by, is already listed.
    if ([e.name, ...(e.aka ?? [])].some(n => seen.has(foldName(n)))) continue;
    seen.add(foldName(e.name));
    const here = !e.states || (state && e.states.includes(state));
    const elsewhere = !!e.states && !!state && !e.states.includes(state);
    const aka = e.aka?.find(a => matchScore(query, a) > matchScore(query, e.name));
    scored.push({
      s: { name: e.name, category: e.category, source: 'catalog', ...(aka ? { detail: `also ${aka}` } : e.states && e.states.length <= 3 ? { detail: e.states.join(', ') } : {}) },
      score: m + (e.states && here ? 12 : 0) - (elsewhere ? 25 : 0),
    });
  }
  const taxer = countyTaxCollector(near.county, near.state);
  if (taxer && !seen.has(foldName(taxer))) {
    const m = Math.max(matchScore(query, taxer), /\b(tax|treasur|collector|county)/i.test(query) ? 40 : 0);
    if (m) scored.push({ s: { name: taxer, category: 'TAXES', source: 'county' }, score: m + 10 });
  }
  return scored.sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name)).slice(0, limit).map(x => x.s);
}

/** A category for a name found on the map, from its own words and the map's tags; OTHER when neither says. */
export function guessCategory(name: string, tags: string[] = []): CatalogCategory {
  const n = name.toLowerCase();
  const t = tags.map(x => x.toLowerCase()).join(' ');
  if (/irrigation|water|\bmwd\b|\bpud\b|aqueduct/.test(n) || /water_utility|water_works/.test(t)) return 'WATER';
  if (/sanitation|sewer|wastewater/.test(n)) return 'SEWER';
  if (/waste|disposal|recycl|trash|refuse|garbage|rubbish/.test(n) || /waste_disposal|recycling/.test(t)) return 'TRASH';
  if (/solar/.test(n)) return 'SOLAR';
  if (/\bgas\b|propane/.test(n)) return 'GAS';
  if (/electric|power|energy/.test(n) || /energy_supplier|electricity/.test(t)) return 'ELECTRIC';
  if (/insurance|insurer|assurance|underwrit/.test(n) || /insurance/.test(t)) return 'INSURANCE';
  if (/\bhoa\b|homeowners?\s*assoc|community assoc|owners assoc|property management|\bmanagement\b/.test(n)) return 'HOA';
  if (/tax collector|treasurer|assessor/.test(n)) return 'TAXES';
  if (/wireless|mobile|cellular/.test(n)) return 'PHONE';
  if (/internet|broadband|fiber|cable|communications|telecom/.test(n) || /telecommunication|internet_service/.test(t)) return 'INTERNET';
  if (/credit union|bank|mortgage|lending|loan|financ|servic(ing|er)/.test(n) || /\bbank\b|financial|credit_union|mortgage/.test(t)) return 'LOAN';
  if (/^city of |^county of |utilit/.test(n) || /government|townhall|city_hall/.test(t)) return 'WATER';
  return 'OTHER';
}

/** Map tags that are places to live or roads, never a company to pay. */
const NOT_A_COMPANY = new Set(['place', 'highway', 'boundary', 'landuse', 'natural', 'railway', 'waterway', 'route', 'leisure', 'tourism', 'historic', 'aeroway', 'man_made']);

/** Photon (OpenStreetMap) features that are organizations: their name, where, and a category. */
export function fromPhotonPlaces(features: { properties?: Record<string, unknown> }[]): ProviderSuggestion[] {
  const out: ProviderSuggestion[] = [];
  const seen = new Set<string>();
  for (const f of features) {
    const p = f.properties ?? {};
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    const key = String(p.osm_key ?? '');
    if (!name || NOT_A_COMPANY.has(key) || String(p.countrycode ?? 'US').toUpperCase() !== 'US') continue;
    if (key === 'building' && !/office|commercial|government|civic/.test(String(p.osm_value ?? ''))) continue;
    const fold = foldName(name);
    if (seen.has(fold)) continue;
    seen.add(fold);
    const where = [p.city, p.state].filter(x => typeof x === 'string' && x).join(', ');
    out.push({ name, category: guessCategory(name, [key, String(p.osm_value ?? '')]), source: 'nearby', ...(where ? { detail: where } : {}) });
  }
  return out;
}

/** Google Places autocomplete predictions that are establishments (not an address or a town). */
export function fromGooglePlaces(suggestions: { placePrediction?: { structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } }; text?: { text?: string }; types?: string[] } }[]): ProviderSuggestion[] {
  const out: ProviderSuggestion[] = [];
  const seen = new Set<string>();
  for (const s of suggestions) {
    const p = s.placePrediction;
    if (!p) continue;
    const types = p.types ?? [];
    if (!types.includes('establishment') && !types.some(t => /insurance|bank|finance|local_government|utility|moving|storage|point_of_interest/.test(t))) continue;
    const name = (p.structuredFormat?.mainText?.text ?? p.text?.text ?? '').trim();
    const fold = foldName(name);
    if (!name || seen.has(fold)) continue;
    seen.add(fold);
    const where = (p.structuredFormat?.secondaryText?.text ?? '').replace(/,?\s*USA$/, '').split(',').slice(-2).join(',').trim();
    out.push({ name, category: guessCategory(name, types), source: 'nearby', ...(where ? { detail: where } : {}) });
  }
  return out;
}

/** The ranked list and the map's finds as one: a map find already listed under its name is left out. */
export function mergeNearby(ranked: ProviderSuggestion[], nearby: ProviderSuggestion[], limit = 12): ProviderSuggestion[] {
  const seen = new Set(ranked.map(r => foldName(r.name)));
  const extra = nearby.filter(n => {
    const f = foldName(n.name);
    if (seen.has(f) || [...seen].some(s => s.length > 3 && (f.startsWith(`${s} `) || f === s))) return false;
    seen.add(f);
    return true;
  });
  // The catalog's and the owner's first, then up to five nearby, then the rest of the catalog's.
  const strong = ranked.slice(0, 6);
  return [...strong, ...extra.slice(0, 5), ...ranked.slice(6)].slice(0, limit);
}
