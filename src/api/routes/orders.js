'use strict';
const { Router } = require('express');
const { z } = require('zod');
const { withTransaction } = require('../../db/pool');
const { shipLocally } = require('../../engine/ingest');
const { HttpError } = require('../../lib/errors');

const listQuery = z.object({
  status: z.enum(['reserved', 'needs_review', 'shipped', 'cancelled']).optional(),
  channel: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

module.exports = function orders({ pool }, wrap) {
  const r = Router();

  r.get('/', wrap(async (req, res) => {
    const q = listQuery.parse(req.query);
    const { rows } = await pool.query(
      `SELECT o.id, o.channel, o.external_order_id, o.status, o.currency, o.total_cents, o.ordered_at,
              COALESCE(SUM(l.quantity), 0)::int AS units,
              string_agg(DISTINCT p.sku, ', ') AS skus
         FROM orders o
         LEFT JOIN order_lines l ON l.order_id = o.id
         LEFT JOIN products p ON p.id = l.product_id
        WHERE ($1::text IS NULL OR o.status = $1) AND ($2::text IS NULL OR o.channel = $2)
        GROUP BY o.id
        ORDER BY o.ordered_at DESC
        LIMIT $3 OFFSET $4`,
      [q.status ?? null, q.channel ?? null, q.limit, q.offset],
    );
    res.json({ data: rows, limit: q.limit, offset: q.offset });
  }));

  r.get('/:id', wrap(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const { rows } = await pool.query('SELECT id, channel, external_order_id, status, currency, total_cents, ordered_at, ingested_at FROM orders WHERE id = $1', [id]);
    if (!rows.length) throw new HttpError(404, 'order not found');
    const lines = await pool.query(
      `SELECT l.channel_sku, p.sku, l.quantity, l.unit_price_cents, l.reserved
         FROM order_lines l LEFT JOIN products p ON p.id = l.product_id WHERE l.order_id = $1`,
      [id],
    );
    res.json({ data: { ...rows[0], lines: lines.rows } });
  }));

  // Mark an order shipped from our side (a warehouse scan, for example).
  r.post('/:id/ship', wrap(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    await withTransaction(pool, async (db) => {
      const { rows } = await db.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [id]);
      if (!rows.length) throw new HttpError(404, 'order not found');
      if (rows[0].status !== 'reserved') throw new HttpError(409, `only reserved orders can ship (this one is ${rows[0].status})`);
      await shipLocally(db, id);
    });
    res.json({ data: { id, status: 'shipped' } });
  }));

  return r;
};
