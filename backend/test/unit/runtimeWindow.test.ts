import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntimeWindow } from '../../src/lib/runtimeWindow';

test('API sample records a close once, excludes interrupted timings and expires', () => {
  let time = 0;
  const window = createRuntimeWindow(() => time);
  const closed = window.begin();
  const completed = window.begin();
  assert.equal(window.snapshot().active, 2);
  time = 7;
  completed(503);
  completed(503, true);
  time = 200;
  closed(500, true);
  const stats = window.snapshot();
  assert.equal(stats.active, 0);
  assert.equal(stats.completed, 1);
  assert.equal(stats.serverErrors, 1);
  assert.equal(stats.aborted, 1);
  assert.equal(stats.p95Ms, 7);
  time += 900000;
  assert.equal(window.snapshot().p50Ms, null);
  assert.equal(window.snapshot().aborted, 0);
});

test('sample keeps only the newest 512 and uses nearest-rank percentiles', () => {
  let time = 0;
  const window = createRuntimeWindow(() => time);
  window.begin()(500);
  for (let i = 1; i <= 512; i++) {
    const finish = window.begin();
    time += i;
    finish(200);
  }
  const stats = window.snapshot();
  assert.equal(stats.completed, 512);
  assert.equal(stats.serverErrors, 0);
  assert.equal(stats.p50Ms, 256);
  assert.equal(stats.p95Ms, 487);
});
