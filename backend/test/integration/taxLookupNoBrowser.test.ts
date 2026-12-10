/**
 * Tax lookups with the owner's computer off: a property whose county Sollux reads with no browser (Imperial, MPTS)
 * goes ahead on the server alone; one whose county needs a browser still asks for the computer or "anyway". Made-up
 * properties and parcels; nothing is fetched (no worker runs in the test API).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const post = (path: string, body: unknown) => fetch(`${api.url}/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } as any });
  const prop = (address: string, county: string, apn: string | null) => db.property.create({ data: { userId: me.id, address, city: 'Sample City', state: 'CA', zip: '92000', county, apn, type: 'RESIDENTIAL_SINGLE' } });
  ids.imperial = (await prop('1200 Elm Grove Ln', 'Imperial', '012-345-678-000')).id;
  ids.sd = (await prop('77 Sample Ave', 'San Diego', '123-456-78-00')).id;
});
after(async () => { if (!skip) await api.stop(); });

test('the computer off: Imperial is read with no browser; San Diego still asks', { skip }, async () => {
  const imp = await post('/taxes/lookup', { propertyId: ids.imperial });
  assert.equal(imp.status, 202, await imp.clone().text());
  assert.deepEqual(await imp.json(), { queued: true, noBrowser: true });
  const s = (await api.db.property.findUnique({ where: { id: ids.imperial } }))!.taxLookupJson as any;
  assert.equal(s.status, 'queued');

  const sd = await post('/taxes/lookup', { propertyId: ids.sd });
  assert.equal(sd.status, 409);
  assert.equal(((await sd.json()) as any).needsConnector, true);
  // Told to go ahead anyway: Sollux's own browser.
  const anyway = await post('/taxes/lookup', { propertyId: ids.sd, anyway: true });
  assert.equal(anyway.status, 202);
  assert.equal(((await anyway.json()) as any).noBrowser, false);
});

test('Look up all with the computer off reads the counties it can and says how many need the computer', { skip }, async () => {
  await api.db.property.updateMany({ where: { id: { in: [ids.imperial, ids.sd] } }, data: { taxLookupJson: null as any } });
  const r = await post('/taxes/lookup-all', {});
  assert.equal(r.status, 200, await r.clone().text());
  const body = await r.json() as any;
  assert.deepEqual([body.queued, body.needComputer, body.first], [1, 1, null]);
});
