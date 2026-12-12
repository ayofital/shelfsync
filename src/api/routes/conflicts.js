'use strict';
const { Router } = require('express');
const { z } = require('zod');
const { resolveConflict, ACTIONS } = require('../../engine/conflicts');

module.exports = function conflicts({ pool, adapters }, wrap) {
  const r = Router();

  r.get('/', wrap(async (req, res) => {
    const status = z.enum(['open', 'resolved', 'all']).default('open').parse(req.query.status);
    const { rows } = await pool.query(
      `SELECT c.id, c.type, c.status, c.details, c.resolution, c.created_at, c.resolved_at,
              o.id AS order_id, o.channel, o.external_order_id, p.sku
         FROM conflicts c
         LEFT JOIN orders o ON o.id = c.order_id
         LEFT JOIN products p ON p.id = c.product_id
        WHERE ($1 = 'all' OR c.status = $1)
        ORDER BY c.created_at DESC LIMIT 100`,
      [status],
    );
    res.json({ data: rows });
  }));

  r.post('/:id/resolve', wrap(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    const { action } = z.object({ action: z.enum(ACTIONS) }).parse(req.body);
    res.json({ data: await resolveConflict(pool, adapters, id, action) });
  }));

  return r;
};
