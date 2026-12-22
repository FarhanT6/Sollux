/**
 * The worker keeps the API awake: it pings the address the API noted at start, keeps each stretch the API did not
 * answer with what it answered, and closes it on the next answer. The network is stubbed; the address is made up.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApi, skip, TEST_DB, type TestApi } from './server';

let api: TestApi;
const realFetch = globalThis.fetch;

before(async () => {
  if (skip) return;
  api = await startApi();
  process.env.DATABASE_URL = TEST_DB;
});

after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.RENDER_EXTERNAL_URL;
  if (!skip) await api.stop();
});

test('pings the noted address, keeps a 503 run as one outage, closes it on an answer', { skip }, async () => {
  const { noteApiUrl, pingApi, readAwake } = await import('../../src/services/apiAwake');
  await api.db.appSetting.deleteMany({ where: { key: { in: ['api-url', 'api-awake'] } } });
  assert.equal(await pingApi(), null, 'no address known: nothing pinged');

  process.env.RENDER_EXTERNAL_URL = 'https://api.example.test';
  await noteApiUrl();
  const asked: string[] = [];
  const answers = [503, 503, 200];
  globalThis.fetch = (async (url: string | URL) => {
    asked.push(String(url));
    const status = answers.shift() ?? 200;
    return new Response(status === 200 ? '{"status":"ok"}' : 'down', { status, statusText: status === 503 ? 'Service Unavailable' : 'OK' });
  }) as typeof fetch;

  const t = (min: number) => () => new Date(Date.UTC(2026, 11, 20, 20, min));
  await pingApi(t(50));
  await pingApi(t(55));
  let rec = await readAwake();
  assert.deepEqual(asked, ['https://api.example.test/health', 'https://api.example.test/health']);
  assert.equal(rec.outages.length, 1);
  assert.equal(rec.outages[0].status, '503 Service Unavailable');
  assert.equal(rec.outages[0].pings, 2);
  assert.equal(rec.outages[0].to, null);

  await pingApi(t(59));
  rec = await readAwake();
  assert.equal(rec.outages[0].to, t(59)().toISOString());
  assert.equal(rec.lastOk, t(59)().toISOString());

  globalThis.fetch = (async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as typeof fetch;
  rec = (await pingApi(t(60)))!;
  assert.equal(rec.outages[1].status, 'ECONNREFUSED');
});
