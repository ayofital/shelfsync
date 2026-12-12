'use strict';
// Resolving conflicts. Overselling cannot always be prevented (two channels can
// sell the last unit before either hears about the other), so the system's job
// is to catch it immediately and make the fix one click.
const { withTransaction } = require('../db/pool');
const { HttpError } = require('../lib/errors');
const { tryReserve, cancelLocally } = require('./ingest');

const ACTIONS = ['cancel_order', 'reserve_now', 'dismiss'];

async function resolveConflict(pool, adapters, conflictId, action) {
  if (!ACTIONS.includes(action)) throw new HttpError(400, `action must be one of ${ACTIONS.join(', ')}`);

  const { rows } = await pool.query(
    `SELECT c.*, o.channel, o.external_order_id, o.status AS order_status
       FROM conflicts c LEFT JOIN orders o ON o.id = c.order_id WHERE c.id = $1`,
    [conflictId],
  );
  const conflict = rows[0];
  if (!conflict) throw new HttpError(404, 'conflict not found');
  if (conflict.status !== 'open') throw new HttpError(409, 'conflict is already resolved');

  if (action === 'dismiss') {
    await pool.query(
      `UPDATE conflicts SET status = 'resolved', resolution = 'dismissed', resolved_at = now() WHERE id = $1`,
      [conflictId],
    );
    return { resolved: true, resolution: 'dismissed' };
  }

  if (!conflict.order_id) throw new HttpError(400, 'this conflict has no order to act on');

  if (action === 'cancel_order') {
    // Tell the marketplace first. If that fails, nothing changes locally and
    // the person can try again; we never mark an order cancelled that the buyer
    // still thinks is coming.
    const { rows: lines } = await pool.query(
      'SELECT external_line_id, channel_sku, quantity, unit_price_cents FROM order_lines WHERE order_id = $1',
      [conflict.order_id],
    );
    try {
      await adapters[conflict.channel].cancelOrder({
        externalOrderId: conflict.external_order_id,
        reason: 'out_of_stock',
        lines: lines.map((l) => ({ externalLineId: l.external_line_id, channelSku: l.channel_sku, quantity: l.quantity, unitPriceCents: l.unit_price_cents })),
      });
    } catch (err) {
      throw new HttpError(502, `marketplace refused the cancellation: ${err.message}`);
    }
    await withTransaction(pool, (db) => cancelLocally(db, conflict.order_id, 'oversell_cancelled', 'cancelled_on_channel'));
    return { resolved: true, resolution: 'cancelled_on_channel' };
  }

  // reserve_now: stock arrived (someone raised on_hand), so try again.
  return withTransaction(pool, async (db) => {
    const r = await tryReserve(db, conflict.order_id, conflict.channel);
    if (!r.ok) throw new HttpError(409, 'still not enough stock to reserve this order', { short: r.short });
    await db.query(
      `UPDATE conflicts SET status = 'resolved', resolution = 'reserved_after_restock', resolved_at = now()
        WHERE order_id = $1 AND status = 'open'`,
      [conflict.order_id],
    );
    return { resolved: true, resolution: 'reserved_after_restock' };
  });
}

module.exports = { resolveConflict, ACTIONS };
