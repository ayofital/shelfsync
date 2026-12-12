'use strict';
// Order ingestion: the heart of the system.
//
// Guarantees:
//  1. Idempotent. The same order arriving twice (webhook + poll, or a retry)
//     is stored once and reserves stock once. Enforced by the unique key
//     (channel, external_order_id), not by "check then insert" code.
//  2. No silent overselling. Stock rows are locked (SELECT ... FOR UPDATE) for
//     the length of the transaction, so two orders for the last unit, even
//     arriving at the same instant from two channels, are decided one after
//     the other. The loser becomes an "oversell" conflict for a person to resolve.
//  3. All-or-nothing. An order either reserves every line or none.
const { withTransaction } = require('../db/pool');
const { freeToReserve, enqueuePushes, recordMovement, applyDelta } = require('./inventory');

/**
 * @param {import('pg').Pool} pool
 * @param {import('../adapters/ChannelAdapter').NormalizedOrder} order
 * @returns {Promise<{ outcome: 'created'|'duplicate'|'updated', orderId: number, status: string }>}
 */
async function ingestOrder(pool, order) {
  return withTransaction(pool, async (db) => {
    const initialStatus = order.status === 'cancelled' ? 'cancelled' : order.status === 'shipped' ? 'shipped' : 'reserved';
    const inserted = await db.query(
      `INSERT INTO orders (channel, external_order_id, status, currency, total_cents, ordered_at, raw)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (channel, external_order_id) DO NOTHING
       RETURNING id`,
      [order.channel, order.externalOrderId, initialStatus, order.currency, order.totalCents, order.orderedAt, order.raw ?? null],
    );

    if (!inserted.rowCount) return applyStatusChange(db, order);

    const orderId = inserted.rows[0].id;
    const lines = await mapLines(db, order);
    for (const l of lines) {
      await db.query(
        `INSERT INTO order_lines (order_id, product_id, external_line_id, channel_sku, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, l.productId, l.externalLineId, l.channelSku, l.quantity, l.unitPriceCents],
      );
    }

    // Orders that arrive already shipped or cancelled (history backfill) do not touch stock.
    if (initialStatus !== 'reserved') return { outcome: 'created', orderId, status: initialStatus };

    const unknown = lines.filter((l) => l.productId === null);
    if (unknown.length) {
      await db.query(`UPDATE orders SET status = 'needs_review' WHERE id = $1`, [orderId]);
      await db.query(
        `INSERT INTO conflicts (type, order_id, details) VALUES ('unknown_sku', $1, $2)`,
        [orderId, { channel: order.channel, channelSkus: unknown.map((l) => l.channelSku) }],
      );
      return { outcome: 'created', orderId, status: 'needs_review' };
    }

    const result = await tryReserve(db, orderId, order.channel);
    return { outcome: 'created', orderId, status: result.ok ? 'reserved' : 'needs_review' };
  });
}

/** Translate channel SKUs to our products via channel_listings. */
async function mapLines(db, order) {
  const skus = order.lines.map((l) => l.channelSku);
  const { rows } = await db.query(
    `SELECT channel_sku, product_id FROM channel_listings WHERE channel = $1 AND channel_sku = ANY($2::text[])`,
    [order.channel, skus],
  );
  const bySku = new Map(rows.map((r) => [r.channel_sku, r.product_id]));
  return order.lines.map((l) => ({ ...l, productId: bySku.get(l.channelSku) ?? null }));
}

/**
 * Try to reserve stock for every line of an order. Locks the inventory rows in
 * product_id order: taking locks in a fixed order is what prevents deadlocks
 * when two orders touch the same two products.
 * Exported because resolving a conflict ("stock arrived, reserve it now") reuses it.
 */
async function tryReserve(db, orderId, channel) {
  const { rows: lines } = await db.query(
    'SELECT id, product_id, quantity FROM order_lines WHERE order_id = $1',
    [orderId],
  );
  const need = new Map();
  for (const l of lines) need.set(l.product_id, (need.get(l.product_id) || 0) + l.quantity);
  const productIds = [...need.keys()].sort((a, b) => a - b);

  const { rows: invRows } = await db.query(
    `SELECT i.*, p.sku FROM inventory i JOIN products p ON p.id = i.product_id
      WHERE i.product_id = ANY($1::int[]) ORDER BY i.product_id FOR UPDATE OF i`,
    [productIds],
  );
  const short = invRows
    .filter((inv) => freeToReserve(inv) < need.get(inv.product_id))
    .map((inv) => ({ sku: inv.sku, productId: inv.product_id, requested: need.get(inv.product_id), free: freeToReserve(inv) }));

  if (short.length) {
    await db.query(`UPDATE orders SET status = 'needs_review', updated_at = now() WHERE id = $1`, [orderId]);
    for (const s of short) {
      const existing = await db.query(
        `SELECT 1 FROM conflicts WHERE order_id = $1 AND product_id = $2 AND type = 'oversell' AND status = 'open'`,
        [orderId, s.productId],
      );
      if (!existing.rowCount) {
        await db.query(
          `INSERT INTO conflicts (type, order_id, product_id, details) VALUES ('oversell', $1, $2, $3)`,
          [orderId, s.productId, { channel, sku: s.sku, requested: s.requested, free: s.free }],
        );
      }
    }
    // Make sure every channel immediately shows what is really left (probably 0).
    await enqueuePushes(db, productIds);
    return { ok: false, short };
  }

  for (const pid of productIds) {
    await applyDelta(db, pid, { dReserved: need.get(pid) });
    await recordMovement(db, pid, { dReserved: need.get(pid), reason: 'order_reserved', refType: 'order', refId: orderId });
  }
  await db.query('UPDATE order_lines SET reserved = true WHERE order_id = $1', [orderId]);
  await db.query(`UPDATE orders SET status = 'reserved', updated_at = now() WHERE id = $1`, [orderId]);
  await enqueuePushes(db, productIds);
  return { ok: true };
}

/** A known order came in again: apply cancellations or shipments, ignore the rest. */
async function applyStatusChange(db, order) {
  const { rows } = await db.query(
    'SELECT id, status FROM orders WHERE channel = $1 AND external_order_id = $2 FOR UPDATE',
    [order.channel, order.externalOrderId],
  );
  const current = rows[0];
  if (order.status === 'cancelled' && current.status !== 'cancelled') {
    await cancelLocally(db, current.id, 'order_cancelled');
    return { outcome: 'updated', orderId: current.id, status: 'cancelled' };
  }
  if (order.status === 'shipped' && current.status === 'reserved') {
    await shipLocally(db, current.id);
    return { outcome: 'updated', orderId: current.id, status: 'shipped' };
  }
  return { outcome: 'duplicate', orderId: current.id, status: current.status };
}

/** Release any reserved units, close open conflicts, mark cancelled. */
async function cancelLocally(db, orderId, reason, resolution = 'order_cancelled') {
  const { rows: lines } = await db.query(
    'SELECT product_id, quantity FROM order_lines WHERE order_id = $1 AND reserved ORDER BY product_id',
    [orderId],
  );
  const touched = [];
  for (const l of lines) {
    await db.query('SELECT 1 FROM inventory WHERE product_id = $1 FOR UPDATE', [l.product_id]);
    await applyDelta(db, l.product_id, { dReserved: -l.quantity });
    await recordMovement(db, l.product_id, { dReserved: -l.quantity, reason, refType: 'order', refId: orderId });
    touched.push(l.product_id);
  }
  await db.query('UPDATE order_lines SET reserved = false WHERE order_id = $1', [orderId]);
  await db.query(`UPDATE orders SET status = 'cancelled', updated_at = now() WHERE id = $1`, [orderId]);
  await db.query(
    `UPDATE conflicts SET status = 'resolved', resolution = $2, resolved_at = now() WHERE order_id = $1 AND status = 'open'`,
    [orderId, resolution],
  );
  await enqueuePushes(db, touched);
}

/** Units leave the warehouse: on_hand and reserved both drop, so availability is unchanged. */
async function shipLocally(db, orderId) {
  const { rows: lines } = await db.query(
    'SELECT product_id, quantity FROM order_lines WHERE order_id = $1 AND reserved ORDER BY product_id',
    [orderId],
  );
  for (const l of lines) {
    await db.query('SELECT 1 FROM inventory WHERE product_id = $1 FOR UPDATE', [l.product_id]);
    await applyDelta(db, l.product_id, { dOnHand: -l.quantity, dReserved: -l.quantity });
    await recordMovement(db, l.product_id, { dOnHand: -l.quantity, dReserved: -l.quantity, reason: 'order_shipped', refType: 'order', refId: orderId });
  }
  await db.query('UPDATE order_lines SET reserved = false WHERE order_id = $1', [orderId]);
  await db.query(`UPDATE orders SET status = 'shipped', updated_at = now() WHERE id = $1`, [orderId]);
}

module.exports = { ingestOrder, tryReserve, cancelLocally, shipLocally };
