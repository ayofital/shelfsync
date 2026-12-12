'use strict';
// Shopify webhook receiver.
// 1. Verify the HMAC signature against the raw body (reject forgeries with 401).
// 2. De-duplicate on X-Shopify-Webhook-Id: Shopify delivers "at least once".
// 3. Ingest through the same idempotent path the poller uses.
const express = require('express');
const { Router } = require('express');
const { ingestOrder } = require('../../engine/ingest');
const log = require('../../lib/logger');

const ORDER_TOPICS = new Set(['orders/create', 'orders/updated', 'orders/cancelled', 'orders/fulfilled']);

module.exports = function webhooks({ pool, adapters }, wrap) {
  const r = Router();

  r.post('/shopify', express.raw({ type: '*/*', limit: '1mb' }), wrap(async (req, res) => {
    const shopify = adapters.shopify;
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!shopify.verifyWebhook(raw, req.get('X-Shopify-Hmac-Sha256'))) {
      return res.status(401).json({ error: 'invalid_signature' });
    }
    const topic = req.get('X-Shopify-Topic') || 'unknown';
    const eventId = req.get('X-Shopify-Webhook-Id');
    if (!eventId) return res.status(400).json({ error: 'missing webhook id' });

    const ins = await pool.query(
      `INSERT INTO webhook_events (channel, external_event_id, topic) VALUES ('shopify', $1, $2)
       ON CONFLICT (channel, external_event_id) DO NOTHING RETURNING id`,
      [eventId, topic],
    );
    if (!ins.rowCount) return res.status(200).json({ duplicate: true });

    if (!ORDER_TOPICS.has(topic)) {
      await pool.query('UPDATE webhook_events SET processed_at = now() WHERE id = $1', [ins.rows[0].id]);
      return res.status(200).json({ ignored: topic });
    }

    try {
      const payload = JSON.parse(raw.toString('utf8'));
      const result = await ingestOrder(pool, shopify.normalize(payload));
      await pool.query('UPDATE webhook_events SET processed_at = now() WHERE id = $1', [ins.rows[0].id]);
      return res.status(200).json(result);
    } catch (err) {
      // Forget the event so Shopify's retry is processed, and answer 500 so it retries.
      await pool.query('DELETE FROM webhook_events WHERE id = $1', [ins.rows[0].id]);
      log.error('shopify webhook failed', { topic, eventId, message: err.message });
      return res.status(500).json({ error: 'processing_failed' });
    }
  }));

  return r;
};
