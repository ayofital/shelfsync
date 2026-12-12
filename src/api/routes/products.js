'use strict';
const { Router } = require('express');
const { z } = require('zod');
const { adjustStock } = require('../../engine/inventory');
const { HttpError } = require('../../lib/errors');

const PRODUCT_SQL = `
  SELECT p.id, p.sku, p.title, p.price_cents,
         i.on_hand, i.reserved, i.safety_buffer,
         GREATEST(0, i.on_hand - i.reserved - i.safety_buffer) AS available_to_sell,
         i.updated_at,
         COALESCE(jsonb_object_agg(cl.channel, jsonb_build_object(
           'channelSku', cl.channel_sku, 'lastPushedQty', cl.last_pushed_qty, 'lastPushedAt', cl.last_pushed_at
         )) FILTER (WHERE cl.id IS NOT NULL), '{}'::jsonb) AS channels
    FROM products p
    JOIN inventory i ON i.product_id = p.id
    LEFT JOIN channel_listings cl ON cl.product_id = p.id`;

function products({ pool }, wrap) {
  const r = Router();

  r.get('/', wrap(async (_req, res) => {
    const { rows } = await pool.query(`${PRODUCT_SQL} GROUP BY p.id, i.product_id ORDER BY p.sku`);
    res.json({ data: rows });
  }));

  r.get('/:sku', wrap(async (req, res) => {
    const { rows } = await pool.query(`${PRODUCT_SQL} WHERE p.sku = $1 GROUP BY p.id, i.product_id`, [req.params.sku]);
    if (!rows.length) throw new HttpError(404, 'product not found');
    const movements = await pool.query(
      `SELECT delta_on_hand, delta_reserved, reason, ref_type, ref_id, created_at
         FROM inventory_movements WHERE product_id = $1 ORDER BY id DESC LIMIT 50`,
      [rows[0].id],
    );
    res.json({ data: { ...rows[0], movements: movements.rows } });
  }));

  return r;
}

const adjustBody = z.object({
  onHand: z.number().int().min(0).optional(),
  delta: z.number().int().optional(),
  safetyBuffer: z.number().int().min(0).max(1000).optional(),
  reason: z.string().min(1).max(64).optional(),
}).refine((b) => !(b.onHand !== undefined && b.delta !== undefined), { message: 'send onHand or delta, not both' })
  .refine((b) => b.onHand !== undefined || b.delta !== undefined || b.safetyBuffer !== undefined, { message: 'nothing to change' });

products.inventoryRouter = function inventoryRouter({ pool }, wrap) {
  const r = Router();
  // PATCH /api/inventory/:sku  { "onHand": 40 } | { "delta": -2, "reason": "damaged" } | { "safetyBuffer": 2 }
  r.patch('/:sku', wrap(async (req, res) => {
    const body = adjustBody.parse(req.body);
    const updated = await adjustStock(pool, req.params.sku, body);
    res.json({ data: updated });
  }));
  return r;
};

module.exports = products;
