'use strict';
const { Router } = require('express');
const { z } = require('zod');

const salesQuery = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  groupBy: z.enum(['channel', 'day', 'sku']).default('channel'),
});

// Only orders that actually count as sales.
const SOLD = `o.status IN ('reserved', 'shipped')`;

module.exports = function reports({ pool, config }, wrap) {
  const r = Router();

  // GET /api/reports/sales?groupBy=channel|day|sku&from=2026-12-01&to=2026-12-31
  r.get('/sales', wrap(async (req, res) => {
    const q = salesQuery.parse(req.query);
    const from = q.from ?? new Date(Date.now() - 30 * 86400_000);
    const to = q.to ?? new Date();
    const key = { channel: 'o.channel', day: `to_char(date_trunc('day', o.ordered_at), 'YYYY-MM-DD')`, sku: 'p.sku' }[q.groupBy];
    const { rows } = await pool.query(
      `SELECT ${key} AS key,
              count(DISTINCT o.id)::int AS orders,
              COALESCE(SUM(l.quantity), 0)::int AS units,
              COALESCE(SUM(l.quantity * l.unit_price_cents), 0)::bigint AS revenue_cents
         FROM orders o
         JOIN order_lines l ON l.order_id = o.id
         LEFT JOIN products p ON p.id = l.product_id
        WHERE ${SOLD} AND o.ordered_at >= $1 AND o.ordered_at < $2
        GROUP BY 1 ORDER BY ${q.groupBy === 'day' ? '1' : 'revenue_cents DESC'}`,
      [from, to],
    );
    res.json({ data: rows.map((x) => ({ ...x, revenue_cents: Number(x.revenue_cents) })), from, to, groupBy: q.groupBy });
  }));

  r.get('/low-stock', wrap(async (req, res) => {
    const threshold = z.coerce.number().int().min(0).default(config.lowStockThreshold).parse(req.query.threshold);
    const { rows } = await pool.query(
      `SELECT p.sku, p.title, i.on_hand, i.reserved,
              GREATEST(0, i.on_hand - i.reserved - i.safety_buffer) AS available_to_sell
         FROM products p JOIN inventory i ON i.product_id = p.id
        WHERE i.on_hand - i.reserved - i.safety_buffer <= $1
        ORDER BY available_to_sell, p.sku`,
      [threshold],
    );
    res.json({ data: rows, threshold });
  }));

  // KPIs for the dashboard header.
  r.get('/summary', wrap(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT
         (SELECT COALESCE(SUM(l.quantity * l.unit_price_cents), 0) FROM orders o JOIN order_lines l ON l.order_id = o.id
           WHERE ${SOLD} AND o.ordered_at > now() - interval '7 days')::bigint AS revenue_7d_cents,
         (SELECT COALESCE(SUM(l.quantity), 0) FROM orders o JOIN order_lines l ON l.order_id = o.id
           WHERE ${SOLD} AND o.ordered_at > now() - interval '7 days')::int AS units_7d,
         (SELECT count(*) FROM orders WHERE ordered_at > now() - interval '7 days')::int AS orders_7d,
         (SELECT count(*) FROM conflicts WHERE status = 'open')::int AS open_conflicts,
         (SELECT count(*) FROM jobs WHERE status = 'dead')::int AS dead_jobs,
         (SELECT count(*) FROM jobs WHERE status IN ('pending', 'running'))::int AS queued_jobs,
         (SELECT count(*) FROM inventory WHERE on_hand - reserved - safety_buffer <= $1)::int AS low_stock`,
      [config.lowStockThreshold],
    );
    const s = rows[0];
    res.json({ data: { ...s, revenue_7d_cents: Number(s.revenue_7d_cents) } });
  }));

  return r;
};
