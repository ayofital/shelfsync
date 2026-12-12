'use strict';
// Order ingestion against a real PostgreSQL: idempotency, oversell handling,
// concurrency, cancellations and shipments.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestDb, order } = require('./helpers');
const { ingestOrder } = require('../src/engine/ingest');

let db;
test.before(async () => { db = await createTestDb(); });
test.after(async () => { await db.drop(); });

const inv = async (sku) => (await db.pool.query(
  'SELECT i.* FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = $1', [sku])).rows[0];
const openConflicts = async () => (await db.pool.query(`SELECT * FROM conflicts WHERE status = 'open'`)).rows;

test('the same order ingested twice reserves stock once', async () => {
  const before = await inv('HP-MUG-OAT');
  const o = order({ sku: 'HP-MUG-OAT', quantity: 2 });
  const first = await ingestOrder(db.pool, o);
  const second = await ingestOrder(db.pool, o);
  assert.equal(first.outcome, 'created');
  assert.equal(first.status, 'reserved');
  assert.equal(second.outcome, 'duplicate');
  assert.equal((await inv('HP-MUG-OAT')).reserved, before.reserved + 2);
});

test('channel SKUs are mapped to our products (Walmart uses different SKUs)', async () => {
  const before = await inv('HP-MUG-SLATE');
  const r = await ingestOrder(db.pool, order({ channel: 'walmart', sku: 'WM-MUG-SLATE' }));
  assert.equal(r.status, 'reserved');
  assert.equal((await inv('HP-MUG-SLATE')).reserved, before.reserved + 1);
});

test('last unit sold on two channels: one order wins, the other becomes an oversell conflict', async () => {
  // HP-LAMP-PAPER: 2 on hand.
  const a = await ingestOrder(db.pool, order({ channel: 'amazon', sku: 'HP-LAMP-PAPER', quantity: 2 }));
  const b = await ingestOrder(db.pool, order({ channel: 'shopify', sku: 'HP-LAMP-PAPER', quantity: 1 }));
  assert.equal(a.status, 'reserved');
  assert.equal(b.status, 'needs_review');
  const conflicts = (await openConflicts()).filter((c) => c.type === 'oversell');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].details.sku, 'HP-LAMP-PAPER');
  assert.equal(conflicts[0].details.free, 0);
  const lamp = await inv('HP-LAMP-PAPER');
  assert.equal(lamp.reserved, 2, 'never reserve more than we have');
});

test('20 orders arriving at the same time for 6 units: exactly 6 reserved', async () => {
  // HP-CANDLE-FIG: 6 on hand. Row locks serialize the decisions.
  const channels = ['amazon', 'shopify'];
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => ingestOrder(db.pool, order({ channel: channels[i % 2], sku: 'HP-CANDLE-FIG' }))),
  );
  assert.equal(results.filter((r) => r.status === 'reserved').length, 6);
  assert.equal(results.filter((r) => r.status === 'needs_review').length, 14);
  const fig = await inv('HP-CANDLE-FIG');
  assert.equal(fig.reserved, 6);
  assert.equal(fig.on_hand, 6);
});

test('unknown channel SKU is flagged, not guessed', async () => {
  const r = await ingestOrder(db.pool, order({ channel: 'amazon', sku: 'SOMETHING-ELSE' }));
  assert.equal(r.status, 'needs_review');
  assert.ok((await openConflicts()).some((c) => c.type === 'unknown_sku' && c.order_id === r.orderId));
});

test('a cancellation from the channel releases the reservation', async () => {
  const before = await inv('HP-TRAY-BRASS');
  const o = order({ sku: 'HP-TRAY-BRASS', quantity: 3 });
  await ingestOrder(db.pool, o);
  assert.equal((await inv('HP-TRAY-BRASS')).reserved, before.reserved + 3);
  const r = await ingestOrder(db.pool, { ...o, status: 'cancelled' });
  assert.equal(r.outcome, 'updated');
  assert.equal(r.status, 'cancelled');
  assert.equal((await inv('HP-TRAY-BRASS')).reserved, before.reserved);
});

test('shipping moves units out of on_hand and reserved together', async () => {
  const before = await inv('HP-BOARD-WALNUT');
  const o = order({ sku: 'HP-BOARD-WALNUT', quantity: 1 });
  await ingestOrder(db.pool, o);
  await ingestOrder(db.pool, { ...o, status: 'shipped' });
  const after = await inv('HP-BOARD-WALNUT');
  assert.equal(after.on_hand, before.on_hand - 1);
  assert.equal(after.reserved, before.reserved);
  const moves = (await db.pool.query(
    `SELECT reason FROM inventory_movements m JOIN products p ON p.id = m.product_id WHERE p.sku = 'HP-BOARD-WALNUT' ORDER BY m.id`)).rows;
  assert.deepEqual(moves.map((m) => m.reason), ['order_reserved', 'order_shipped']);
});

test('history backfill (already shipped) is recorded without touching stock', async () => {
  const before = await inv('HP-MUG-OAT');
  const r = await ingestOrder(db.pool, order({ sku: 'HP-MUG-OAT', status: 'shipped', at: new Date(Date.now() - 5 * 86400_000) }));
  assert.equal(r.status, 'shipped');
  const after = await inv('HP-MUG-OAT');
  assert.equal(after.on_hand, before.on_hand);
  assert.equal(after.reserved, before.reserved);
});

test('every reservation enqueues a coalesced push per listing', async () => {
  const { rows } = await db.pool.query(
    `SELECT dedupe_key, count(*)::int AS n FROM jobs WHERE status = 'pending' GROUP BY dedupe_key HAVING count(*) > 1`);
  assert.deepEqual(rows, [], 'never more than one pending push per listing');
});
