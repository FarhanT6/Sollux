// Offline. Node 22.18+ with built-in TypeScript support.
import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveConsumer, createDrain } from '../src/workers/inlineDrain.ts';
import { redisTransport } from '../src/workers/redisTransport.ts';
import { errorHandler } from '../src/middleware/errorHandler.ts';
import { compareReceipts, indexReceipts } from '../src/lib/cardReconcile.ts';

test('shutdown starts every close once and waits for the last active consumer', async () => {
  const group = createDrain();
  const gate = Promise.withResolvers();
  let calls = 0;
  let done = false;
  group.register({ close() { calls++; return gate.promise; } }, { async close() { calls++; } });
  const first = group.stop();
  assert.equal(group.stop(), first);
  first.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(done, false);
  gate.resolve();
  await first;
  assert.equal(done, true);
});

test('one failing consumer cannot prevent the archive loop from draining', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  let stopped = false;
  let busy = true;
  const group = createDrain();
  group.register({ close() { throw new Error('private'); } },
    archiveConsumer({ stop() { stopped = true; }, busy: () => busy }));
  const stopping = group.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(stopped);
  assert.equal(warn.mock.callCount(), 0);
  busy = false;
  await stopping;
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls[0].arguments), /private/);
});

test('Redis TLS verifies certificates with system or custom trust roots', () => {
  assert.deepEqual(redisTransport('redis://localhost'), {});
  assert.deepEqual(redisTransport('rediss://127.0.0.1'), {tls:{rejectUnauthorized:true}});
  assert.deepEqual(redisTransport('rediss://example.test'), {tls:{servername:'example.test',rejectUnauthorized:true}});
  assert.deepEqual(redisTransport('rediss://example.test', 'a\\nb'),
    {tls:{servername:'example.test',rejectUnauthorized:true, ca:'a\nb'}});
});

test('production errors correlate with logs without query, body or database details', t => {
  const log = t.mock.method(console, 'error', () => {});
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; });
  for (const [fields, expected] of [
    [{name:'PrismaClientKnownRequestError',code:'P9999'},500],
    [{name:'PrismaClientKnownRequestError',code:'P2002'},409],
    [{status:502},502], [{type:'entity.parse.failed',status:400},400],
    [{status:400.1},500], [{name:'ZodError',issues:[]},400], [{},500],
  ]) {
    let id, status;
    const res = { setHeader(name, value) { assert.equal(name,'X-Error-Id'); id = value; },
      status(value) { status = value; return this; }, json(value) { return value; } };
    const result = errorHandler(Object.assign(new Error('private'), fields),
      { originalUrl:'/x?private', method:'GET', route:{path:'/x'} }, res);
    assert.equal(status,expected);
    assert.ok(id);
    const entry = log.mock.calls.at(-1).arguments;
    assert.equal(entry[1].requestId,id);
    assert.doesNotMatch(JSON.stringify({entry,result}), /private/);
  }
});

test('indexed evidence preserves ambiguous matches, card boundaries, order and suffix', () => {
  const receipt = {cardId:'a',suffix:'1234',amount:10,day:'2026-01-02',issuer:'test'};
  const rows = [receipt,{...receipt,cardId:'b'},{...receipt,suffix:'2345'},{...receipt,day:'2026-01-03'}];
  const lookup = indexReceipts(rows);
  assert.deepEqual(lookup('a','1234'),[rows[0],rows[3]]);
  assert.deepEqual(lookup('b','1234'),[rows[1]]);
  assert.deepEqual(lookup('c','1234'),[]);
  assert.deepEqual(lookup('a',null),[]);
  const matches = compareReceipts([{date:new Date(receipt.day),pending:false,amount:10}],lookup('a','1234'));
  assert.deepEqual(matches.map(m=>m.state),['Review overlaps','Review overlaps']);
});

test('a streaming response already in progress is delegated once', () => {
  const error = new Error('stream');
  let calls = 0;
  errorHandler(error, {}, {headersSent:true}, err => { assert.equal(err,error); calls++; });
  assert.equal(calls,1);
});

test('receipt indexing reads each card ID once across a large synthetic month', () => {
  let reads = 0;
  const rows = Array.from({length:10000}, (_, i) => ({
    get cardId() { reads++; return String(i % 500); }, suffix:'1234',
    day:'2026-01-01', issuer:'test', amount:i,
  }));
  const lookup = indexReceipts(rows);
  for (let i=0; i<500; i++) assert.equal(lookup(String(i),'1234').length,20);
  assert.equal(reads,rows.length);
});
