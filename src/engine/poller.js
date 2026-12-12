'use strict';
// Polling ingestion with a cursor (high-watermark) per channel.
const { ingestOrder } = require('./ingest');
const log = require('../lib/logger');

/**
 * Fetch orders updated since the last high-watermark, minus an overlap window.
 * The overlap re-reads a little history on purpose: marketplaces are
 * eventually consistent and an order can appear a bit after its timestamp.
 * Re-reading is safe because ingestion is idempotent.
 */
async function pollChannel(pool, adapter, { overlapMs = 120_000, firstRunLookbackMs = 24 * 3600_000 } = {}) {
  const channel = adapter.code;
  const { rows } = await pool.query('SELECT * FROM sync_cursors WHERE channel = $1', [channel]);
  const cursor = rows[0];
  const since = cursor?.high_watermark
    ? new Date(new Date(cursor.high_watermark).getTime() - overlapMs)
    : new Date(Date.now() - firstRunLookbackMs);

  const run = await pool.query(
    `INSERT INTO sync_runs (channel, kind) VALUES ($1, 'poll_orders') RETURNING id`,
    [channel],
  );
  const runId = run.rows[0].id;
  const stats = { fetched: 0, created: 0, updated: 0, duplicate: 0, needsReview: 0 };

  try {
    const { orders, highWatermark } = await adapter.fetchOrders({ since });
    // Oldest first, so the earlier buyer wins the last unit.
    orders.sort((a, b) => new Date(a.orderedAt) - new Date(b.orderedAt));
    for (const order of orders) {
      const r = await ingestOrder(pool, order);
      stats.fetched++;
      stats[r.outcome]++;
      if (r.status === 'needs_review' && r.outcome === 'created') stats.needsReview++;
    }
    await pool.query(
      `INSERT INTO sync_cursors (channel, high_watermark, last_success_at, last_run_at, last_error)
       VALUES ($1, $2, now(), now(), NULL)
       ON CONFLICT (channel) DO UPDATE
         SET high_watermark = GREATEST(sync_cursors.high_watermark, EXCLUDED.high_watermark),
             last_success_at = now(), last_run_at = now(), last_error = NULL`,
      [channel, highWatermark ?? cursor?.high_watermark ?? null],
    );
    await pool.query(`UPDATE sync_runs SET finished_at = now(), ok = true, stats = $2 WHERE id = $1`, [runId, stats]);
    if (stats.created || stats.updated) log.info('poll', { channel, ...stats });
    return stats;
  } catch (err) {
    await pool.query(
      `INSERT INTO sync_cursors (channel, last_run_at, last_error) VALUES ($1, now(), $2)
       ON CONFLICT (channel) DO UPDATE SET last_run_at = now(), last_error = EXCLUDED.last_error`,
      [channel, err.message],
    );
    await pool.query(`UPDATE sync_runs SET finished_at = now(), ok = false, stats = $2, error = $3 WHERE id = $1`, [runId, stats, err.message]);
    throw err;
  }
}

module.exports = { pollChannel };
