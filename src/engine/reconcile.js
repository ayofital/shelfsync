'use strict';
// Reconciliation: trust, but verify.
// Pushes can be lost (a marketplace accepts then drops an update, someone edits
// stock by hand in Seller Central). On a schedule we read what each channel is
// showing and re-push any listing that has drifted from our number.
const { availableToSell, enqueuePushes } = require('./inventory');

async function reconcileChannel(pool, adapter) {
  const channel = adapter.code;
  const run = await pool.query(`INSERT INTO sync_runs (channel, kind) VALUES ($1, 'reconcile') RETURNING id`, [channel]);
  const runId = run.rows[0].id;
  try {
    const { rows } = await pool.query(
      `SELECT cl.product_id, cl.channel_sku, cl.external_ref, p.sku, i.on_hand, i.reserved, i.safety_buffer
         FROM channel_listings cl
         JOIN inventory i ON i.product_id = cl.product_id
         JOIN products p ON p.id = cl.product_id
        WHERE cl.channel = $1`,
      [channel],
    );
    const shown = await adapter.getListingQuantities(rows.map((r) => ({ channelSku: r.channel_sku, externalRef: r.external_ref })));
    const drifted = rows
      .filter((r) => shown.get(r.channel_sku) !== availableToSell(r))
      .map((r) => ({ sku: r.sku, productId: r.product_id, channelShows: shown.get(r.channel_sku), expected: availableToSell(r) }));

    // force: re-push even though last_pushed_qty "looks" right, because the channel disagrees.
    await enqueuePushes(pool, drifted.map((d) => d.productId), { force: true });
    const stats = { checked: rows.length, drifted: drifted.length, items: drifted.slice(0, 20) };
    await pool.query(`UPDATE sync_runs SET finished_at = now(), ok = true, stats = $2 WHERE id = $1`, [runId, stats]);
    return stats;
  } catch (err) {
    await pool.query(`UPDATE sync_runs SET finished_at = now(), ok = false, error = $2 WHERE id = $1`, [runId, err.message]);
    throw err;
  }
}

module.exports = { reconcileChannel };
