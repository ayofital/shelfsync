'use strict';
// Job handler: push one listing's sellable quantity to its marketplace.
const { withTransaction } = require('../db/pool');
const { availableToSell } = require('./inventory');

/**
 * The push runs while holding a per-listing advisory lock, and reads the stock
 * *inside* that lock. So if two pushes for the same listing overlap, the second
 * waits, then reads the newer number, and the marketplace can never be left
 * showing an older quantity than the latest one we sent.
 * (Trade-off: a network call happens inside a short transaction. Fine at this
 * scale; at high volume you would lock with a lease column instead.)
 */
function createPushHandler(pool, adapters) {
  return async function pushInventory({ listingId, force = false }) {
    return withTransaction(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`push:listing:${listingId}`]);
      const { rows } = await db.query(
        `SELECT cl.*, i.on_hand, i.reserved, i.safety_buffer, i.version
           FROM channel_listings cl JOIN inventory i ON i.product_id = cl.product_id
          WHERE cl.id = $1`,
        [listingId],
      );
      if (!rows.length) return { skipped: 'listing_gone' };
      const listing = rows[0];
      const quantity = availableToSell(listing);
      if (!force && listing.last_pushed_qty === quantity) return { skipped: 'unchanged', quantity };

      const adapter = adapters[listing.channel];
      await adapter.pushInventory({
        listing: { channelSku: listing.channel_sku, externalRef: listing.external_ref },
        quantity,
        idempotencyKey: `${listing.id}:${listing.version}:${quantity}`,
      });
      await db.query(
        'UPDATE channel_listings SET last_pushed_qty = $2, last_pushed_at = now() WHERE id = $1',
        [listing.id, quantity],
      );
      return { pushed: quantity };
    });
  };
}

module.exports = { createPushHandler };
