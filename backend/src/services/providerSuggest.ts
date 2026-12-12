/**
 * "Provider" on the add-account form suggests companies as the owner types, the way the address field
 * suggests addresses (services/addressSuggest.ts): the owner's own providers, the catalog
 * (lib/providerCatalog.ts, the property's state first), the property's county tax collector, and
 * organizations near the property from the same map search the address field uses — Google Places when
 * its key is set, else Photon (OpenStreetMap). The map is asked for the name and the property's town
 * only; a map that is down or slow leaves the rest.
 */
import { db } from '../config/db';
import { findProvider } from '../lib/providerDirectory';
import { rankProviders, fromGooglePlaces, fromPhotonPlaces, mergeNearby, type Near, type ProviderSuggestion } from '../lib/providerSuggest';

const googleKey = () => process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_MAPS_API_KEY || '';

const cache = new Map<string, { at: number; value: ProviderSuggestion[] }>();
const TTL = 10 * 60_000;

export async function nearbyOrganizations(q: string, near: Near): Promise<ProviderSuggestion[]> {
  const town = [near.city, near.state].filter(Boolean).join(' ');
  const text = `${q} ${town}`.trim();
  const key = `${googleKey() ? 'g' : 'p'}:${text.toLowerCase()}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value;
  let value: ProviderSuggestion[] = [];
  if (googleKey()) {
    const r = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': googleKey() },
      body: JSON.stringify({ input: text, includedRegionCodes: ['us'] }),
      signal: AbortSignal.timeout(3500),
    });
    if (!r.ok) throw new Error(`Provider search failed (${r.status})`);
    value = fromGooglePlaces(((await r.json()) as { suggestions?: [] }).suggestions ?? []);
  } else {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(text)}&limit=12&lang=en&bbox=-180,15,-60,72`;
    const r = await fetch(url, { headers: { 'User-Agent': 'Sollux provider search' }, signal: AbortSignal.timeout(3500) });
    if (!r.ok) throw new Error(`Provider search failed (${r.status})`);
    value = fromPhotonPlaces(((await r.json()) as { features?: [] }).features ?? []);
  }
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 2000) cache.delete(cache.keys().next().value as string);
  return value;
}

export async function suggestProviders(userId: string, q: string, propertyId?: string): Promise<(ProviderSuggestion & { site?: string })[]> {
  const text = q.trim().replace(/\s+/g, ' ');
  if (!text) return [];
  const [property, accounts] = await Promise.all([
    propertyId ? db.property.findFirst({ where: { id: propertyId, userId }, select: { city: true, county: true, state: true } }) : null,
    db.utilityAccount.findMany({
      where: { property: { userId } },
      select: { providerName: true, providerSlug: true, category: true },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    }),
  ]);
  const near: Near = property ?? {};
  const own = accounts.map(a => ({ name: a.providerName, category: a.category, slug: a.providerSlug }));
  const ranked = rankProviders(text, own, near);
  // The map only for a name long enough to look for, and never holding the rest up: an answer slower
  // than 1.5 s is left out of this list but still kept for the next letter typed.
  const asked = text.length >= 3 ? nearbyOrganizations(text, near).catch(() => [] as ProviderSuggestion[]) : null;
  const nearby = asked ? (await Promise.race([asked, new Promise<null>(r => setTimeout(() => r(null), 1500))])) ?? [] : [];
  return mergeNearby(ranked, nearby).map(s => {
    const site = findProvider(s.name)?.login ?? findProvider(s.name)?.site;
    return site ? { ...s, site } : s;
  });
}
