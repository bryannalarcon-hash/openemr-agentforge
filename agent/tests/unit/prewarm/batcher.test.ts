/**
 * Unit tests for runBatch: BATCH_SIZE=5 cap, deferred items, error
 * isolation, parallel execution semantics.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { BATCH_SIZE, runBatch } from '../../../src/prewarm/batcher.ts';

test('BATCH_SIZE constant is 5 per ARCHITECTURE §4.8', () => {
  assert.equal(BATCH_SIZE, 5);
});

test('runBatch processes only the first batchSize items', async () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const seen: number[] = [];
  const result = await runBatch(items, BATCH_SIZE, async (n) => {
    seen.push(n);
    return n * 2;
  });
  assert.equal(result.processed.length, 5);
  assert.deepEqual(seen.sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.deepEqual([...result.deferred], [6, 7, 8, 9, 10]);
});

test('runBatch returns deferred items in original order', async () => {
  const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const result = await runBatch(items, 3, async (s) => s.toUpperCase());
  assert.deepEqual([...result.deferred], ['d', 'e', 'f', 'g']);
});

test('runBatch records fulfilled outcomes with values', async () => {
  const result = await runBatch([1, 2, 3], 5, async (n) => `n=${n}`);
  for (const o of result.processed) {
    assert.equal(o.status, 'fulfilled');
  }
  assert.equal(result.processed[0]?.value, 'n=1');
  assert.equal(result.processed[1]?.value, 'n=2');
  assert.equal(result.processed[2]?.value, 'n=3');
});

test('runBatch isolates per-item rejections (one throw does not abort batch)', async () => {
  const result = await runBatch([1, 2, 3, 4, 5], BATCH_SIZE, async (n) => {
    if (n === 3) throw new Error('boom');
    return n;
  });
  const statuses = result.processed.map((o) => o.status);
  assert.deepEqual(statuses, ['fulfilled', 'fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  const rejection = result.processed.find((o) => o.status === 'rejected');
  assert.ok(rejection);
  assert.equal((rejection.reason as Error).message, 'boom');
});

test('runBatch runs items in parallel (concurrent observable)', async () => {
  let inFlight = 0;
  let observedMax = 0;
  const items = [1, 2, 3, 4, 5];
  await runBatch(items, BATCH_SIZE, async (n) => {
    inFlight += 1;
    observedMax = Math.max(observedMax, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight -= 1;
    return n;
  });
  assert.equal(observedMax, items.length);
});

test('runBatch with empty items returns empty processed + empty deferred', async () => {
  const result = await runBatch([], BATCH_SIZE, async (n: number) => n);
  assert.equal(result.processed.length, 0);
  assert.equal(result.deferred.length, 0);
});

test('runBatch throws RangeError on batchSize <= 0', async () => {
  await assert.rejects(
    () => runBatch([1], 0, async (n) => n),
    /batchSize must be > 0/,
  );
});
