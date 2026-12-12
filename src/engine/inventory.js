'use strict';
const { withTransaction } = require('../db/pool');
const { HttpError } = require('../lib/errors');

/**
 * Units physically free to promise to a new order.
 * The safety buffer does NOT block real orders: the units exist.
 */
const freeToReserve = (inv) => inv.on_hand - inv.reserved;

/**
 * The number we advertise to marketplaces. Holding back a small buffer means a
 * burst of orders on two channels before the next push is less likely to sell
 * stock we don't have.
 */
const availableToSell = (inv) => Math.max(0, inv.on_hand - inv.reserved - inv.safety_buffer);

/**
 * Queue a stock push to every channel listing of the given products.
 * Uses the coalescing index: if a push for that listing is already pending,
 * nothing new is added, and the pending one will read the latest numbers.
 */
async function enqueuePushes(db, productIds, { force = false } = {}) {
  if (!productIds.length) return 0;
  const { rowCount } = await db.query(
    `INSERT INTO jobs (type, payload, dedupe_key)
     SELECT 'push_inventory', jsonb_build_object('listingId', cl.id, 'force', $2::boolean), 'push:listing:' || cl.id
       FROM channel_listings cl
       JOIN channels c ON c.code = cl.channel AND c.enabled
      WHERE cl.product_id = ANY($1::int[])
     ON CONFLICT (dedupe_key) WHERE status = 'pending' DO NOTHING`,
    [productIds, force],
  );
  return rowCount;
}

async function recordMovement(db, productId, { dOnHand = 0, dReserved = 0, reason, refType = null, refId = null }) {
  await db.query(
    `INSERT INTO inventory_movements (product_id, delta_on_hand, delta_reserved, reason, ref_type, ref_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [productId, dOnHand, dReserved, reason, refType, refId === null ? null : String(refId)],
  );
}

/**
 * Apply a stock change to one product row (already locked by the caller) and
 * bump its version so pushes can tell old numbers from new ones.
 */
async function applyDelta(db, productId, { dOnHand = 0, dReserved = 0 }) {
  const { rows } = await db.query(
    `UPDATE inventory
        SET on_hand = on_hand + $2, reserved = reserved + $3, version = version + 1, updated_at = now()
      WHERE product_id = $1
      RETURNING *`,
    [productId, dOnHand, dReserved],
  );
  return rows[0];
}

/** Manual stock adjustment from the API (stock count, delivery arrived, damage...). */
async function adjustStock(pool, sku, { onHand, delta, safetyBuffer, reason = 'manual_adjustment' }) {
  return withTransaction(pool, async (db) => {
    const { rows } = await db.query(
      `SELECT i.* FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = $1 FOR UPDATE OF i`,
      [sku],
    );
    if (!rows.length) throw new HttpError(404, `unknown sku ${sku}`);
    const inv = rows[0];
    let dOnHand = 0;
    if (onHand !== undefined) dOnHand = onHand - inv.on_hand;
    else if (delta !== undefined) dOnHand = delta;
    if (inv.on_hand + dOnHand < inv.reserved) {
      throw new HttpError(409, `on_hand cannot go below reserved (${inv.reserved}) units`, { reserved: inv.reserved });
    }
    let updated = await applyDelta(db, inv.product_id, { dOnHand });
    if (safetyBuffer !== undefined) {
      updated = (await db.query(
        'UPDATE inventory SET safety_buffer = $2, version = version + 1 WHERE product_id = $1 RETURNING *',
        [inv.product_id, safetyBuffer],
      )).rows[0];
    }
    if (dOnHand !== 0) await recordMovement(db, inv.product_id, { dOnHand, reason, refType: 'api' });
    await enqueuePushes(db, [inv.product_id]);
    return { ...updated, available_to_sell: availableToSell(updated) };
  });
}

module.exports = { freeToReserve, availableToSell, enqueuePushes, recordMovement, applyDelta, adjustStock };
