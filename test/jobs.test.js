'use strict';
// The job queue: coalescing, retries with backoff, dead letters and replay.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSystem } = require('./helpers');
const jobQueue = require('../src/engine/jobQueue');
const { adjustStock } = require('../src/engine/inventory');
const { RetryableError, PermanentError } = require('../src/lib/errors');

let sys;
test.before(async () => { sys = await createSystem({ withApi: false }); });
test.after(async () => { await sys.close(); });

test('ten quick stock changes coalesce into one pending push per listing', async () => {
  await sys.engine.drain();
  for (let i = 0; i < 10; i++) await adjustStock(sys.pool, 'HP-MUG-OAT', { delta: 1 });
  const { rows } = await sys.pool.query(
    `SELECT count(*)::int AS n FROM jobs j JOIN channel_listings cl ON cl.id = (j.payload->>'listingId')::int
       JOIN products p ON p.id = cl.product_id WHERE j.status = 'pending' AND p.sku = 'HP-MUG-OAT'`);
  assert.equal(rows[0].n, 3, 'one per channel');
  await sys.engine.drain();
  const inv = await sys.inventory('HP-MUG-OAT');
  const expected = inv.on_hand - inv.reserved - inv.safety_buffer;
  assert.equal(sys.mock.state.listings.amazon['HP-MUG-OAT'].quantity, expected);
  assert.equal(sys.mock.state.listings.walmart['WM-MUG-OAT'].quantity, expected);
  assert.equal(sys.mock.state.listings.shopify['HP-MUG-OAT'].quantity, expected);
});

test('an unchanged quantity is not pushed again', async () => {
  const before = sys.mock.state.pushLog.length;
  await adjustStock(sys.pool, 'HP-MUG-OAT', { delta: 0, safetyBuffer: 1 });
  await sys.engine.drain();
  assert.equal(sys.mock.state.pushLog.length, before);
});

test('retryable failures go back to the queue with a delay', async () => {
  const id = await jobQueue.enqueue(sys.pool, { type: 'flaky', dedupeKey: 'flaky:1' });
  const handlers = { flaky: async () => { throw new RetryableError('429', { retryAfterMs: 30_000 }); } };
  const s = await jobQueue.workOnce(sys.pool, handlers);
  assert.equal(s.retried, 1);
  const { rows } = await sys.pool.query('SELECT status, attempts, run_at > now() + interval \'20 seconds\' AS delayed FROM jobs WHERE id = $1', [id]);
  assert.deepEqual(rows[0], { status: 'pending', attempts: 1, delayed: true });
});

test('permanent failures go straight to dead and can be replayed', async () => {
  const id = await jobQueue.enqueue(sys.pool, { type: 'broken' });
  const s = await jobQueue.workOnce(sys.pool, { broken: async () => { throw new PermanentError('400 bad sku'); } });
  assert.equal(s.dead, 1);
  assert.equal(await jobQueue.replay(sys.pool, id), true);
  const s2 = await jobQueue.workOnce(sys.pool, { broken: async () => {} });
  assert.equal(s2.done, 1);
});

test('retries stop after max_attempts', async () => {
  const id = await jobQueue.enqueue(sys.pool, { type: 'always429', maxAttempts: 2 });
  const handlers = { always429: async () => { throw new RetryableError('429'); } };
  await jobQueue.workOnce(sys.pool, handlers);
  await sys.pool.query('UPDATE jobs SET run_at = now() WHERE id = $1', [id]);
  await jobQueue.workOnce(sys.pool, handlers);
  const { rows } = await sys.pool.query('SELECT status, attempts FROM jobs WHERE id = $1', [id]);
  assert.deepEqual(rows[0], { status: 'dead', attempts: 2 });
});

test('two workers never claim the same job', async () => {
  for (let i = 0; i < 30; i++) await jobQueue.enqueue(sys.pool, { type: 'noop', dedupeKey: `noop:${i}` });
  const [a, b] = await Promise.all([jobQueue.claim(sys.pool, 'A', 30), jobQueue.claim(sys.pool, 'B', 30)]);
  const ids = [...a, ...b].map((j) => j.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.length, 30);
});

test('pushes survive a flaky marketplace (50% of calls fail)', async () => {
  await sys.engine.drain();
  sys.mock.options.chaosFailRate = 0.5;
  try {
    await adjustStock(sys.pool, 'HP-TRAY-BRASS', { onHand: 30 });
    for (let i = 0; i < 25; i++) {
      await sys.pool.query(`UPDATE jobs SET run_at = now() WHERE status = 'pending'`);
      await sys.engine.drain(1);
    }
  } finally {
    sys.mock.options.chaosFailRate = 0;
  }
  await sys.pool.query(`UPDATE jobs SET run_at = now() WHERE status = 'pending'`);
  await sys.engine.drain();
  const inv = await sys.inventory('HP-TRAY-BRASS');
  const expected = inv.on_hand - inv.reserved - inv.safety_buffer;
  assert.equal(sys.mock.state.listings.walmart['WM-TRAY-BRASS'].quantity, expected);
  assert.equal(sys.mock.state.listings.amazon['HP-TRAY-BRASS'].quantity, expected);
});
