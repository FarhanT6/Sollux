/** Presets on a 3-day notice: who signs and who the rent is paid to, kept under a name; a property's next notice starts with the one its last used. Made-up details. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, OWNER, type TestApi } from './server';

let api: TestApi;
const ids: Record<string, string> = {};
const send = (method: string, path: string, body?: unknown) => fetch(`${api.url}/api${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
const json = async (r: Promise<Response>) => (await r).json() as Promise<any>;

const ALEX = { signer: 'Alex Morgan', payable: { name: 'Alex Morgan', phone: '(555) 010-2200', address: '400 Harbor View Dr, Oceanside, CA 92054', email: 'rent@example.com', hours: 'Weekdays 9 to 5' } };
const OFFICE = { signer: 'Dana Whitfield', payable: { name: 'Morgan Desert Rentals LLC', phone: '(555) 010-4410', address: '75 Palm Plaza, El Centro, CA 92243', email: '', hours: 'Saturdays 10 to 4' } };
const notice = (leaseId: string, d: typeof ALEX) => send('POST', '/notices', { leaseId, content: { to: 'Sam Rivera', premises: '1200 Elm Grove Ln', lines: [{ amount: 900, dueDate: '2026-12-01' }], noticeDate: '2027-01-02', ...d } });
const draft = async (leaseId: string) => { const c = (await json(send('GET', `/notices/draft/${leaseId}`))).content; return { signer: c.signer, payable: c.payable }; };

before(async () => {
  if (skip) return;
  api = await startApi();
  const { db } = api;
  const me = await db.user.create({ data: { ...OWNER, trialEndsAt: new Date(Date.now() + 10 * 86_400_000) } });
  const other = await db.user.create({ data: { clerkUserId: 'user_other', email: 'other@example.com', fullName: 'Someone Else' } });
  for (const k of ['elm', 'oak']) {
    const p = await db.property.create({ data: { userId: me.id, address: `${k} 1200 Grove Ln`, city: 'Riverside', state: 'CA', zip: '92501', type: 'RENTAL' } });
    const u = await db.unit.create({ data: { propertyId: p.id, unitLabel: 'A' } });
    ids[k] = (await db.lease.create({ data: { unitId: u.id, rentAmount: 900, startDate: new Date('2026-01-01'), status: 'ACTIVE' } as any })).id;
  }
  ids.theirs = (await db.payablePreset.create({ data: { userId: other.id, label: 'Not yours', name: 'Someone Else' } })).id;
});
after(async () => { if (!skip) await api.stop(); });

test('saved under a name, changed, renamed and deleted; names are not repeated; only the owner’s own', { skip }, async () => {
  const a = await json(send('POST', '/notices/presets', { label: 'Alex', ...ALEX }));
  const o = await json(send('POST', '/notices/presets', { label: 'Desert office', ...OFFICE }));
  assert.deepEqual(a.payable, ALEX.payable);
  assert.equal((await send('POST', '/notices/presets', { label: ' alex ', ...OFFICE })).status, 409);
  assert.equal((await send('PATCH', `/notices/presets/${o.id}`, { label: 'Alex' })).status, 409);
  assert.equal((await send('POST', '/notices/presets', { label: '  ', ...ALEX })).status, 400);
  const changed = await json(send('PATCH', `/notices/presets/${o.id}`, { details: { ...OFFICE, payable: { ...OFFICE.payable, phone: '(555) 010-4411' } } }));
  assert.deepEqual([changed.label, changed.payable.phone, changed.signer], ['Desert office', '(555) 010-4411', 'Dana Whitfield']);
  await send('PATCH', `/notices/presets/${o.id}`, { label: 'Office', details: OFFICE });
  assert.deepEqual((await json(send('GET', '/notices/presets'))).presets.map((p: any) => p.label), ['Alex', 'Office']);
  for (const r of [send('PATCH', `/notices/presets/${ids.theirs}`, { label: 'Mine' }), send('DELETE', `/notices/presets/${ids.theirs}`)]) assert.equal((await r).status, 404);
  const extra = await json(send('POST', '/notices/presets', { label: 'Extra', ...ALEX, signer: 'Lee' }));
  assert.equal((await send('DELETE', `/notices/presets/${extra.id}`)).status, 204);
});

test('each property’s next notice starts with the preset its last one used', { skip }, async () => {
  assert.equal((await notice(ids.elm, ALEX)).status, 201);
  // Typed with other capitals and spaces: still the office's preset.
  assert.equal((await notice(ids.oak, { ...OFFICE, payable: { ...OFFICE.payable, name: 'morgan desert  rentals llc', phone: '555-010-4410' } })).status, 201);
  assert.deepEqual(await draft(ids.elm), ALEX, 'not the account’s last, which is the office’s');
  assert.deepEqual(await draft(ids.oak), OFFICE);
  // Another signer on the next one: no preset has it, so the property follows the last notice again, and it is offered.
  const lee = { ...ALEX, signer: 'Lee Park' };
  await notice(ids.elm, lee);
  assert.deepEqual(await draft(ids.elm), lee);
  const r = await json(send('GET', '/notices/presets'));
  assert.deepEqual(r.used, [lee]);
  assert.equal(r.presets.length, 2);
});
