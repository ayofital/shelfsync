'use strict';
const catalog = require('./catalog');
const { toCents } = require('../src/lib/money');

const CHANNELS = [
  ['amazon', 'Amazon', 'poll'],
  ['walmart', 'Walmart', 'poll'],
  ['shopify', 'Shopify', 'webhook'],
];

async function seed(db, { safetyBuffer = 1 } = {}) {
  for (const [code, name, mode] of CHANNELS) {
    await db.query('INSERT INTO channels (code, name, ingest_mode) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [code, name, mode]);
  }
  for (const p of catalog.products) {
    const { rows } = await db.query(
      `INSERT INTO products (sku, title, price_cents) VALUES ($1, $2, $3)
       ON CONFLICT (sku) DO UPDATE SET title = EXCLUDED.title RETURNING id`,
      [p.sku, p.title, toCents(p.price)],
    );
    await db.query(
      `INSERT INTO inventory (product_id, on_hand, safety_buffer) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [rows[0].id, p.onHand, safetyBuffer],
    );
  }
  for (const l of catalog.listings) {
    await db.query(
      `INSERT INTO channel_listings (product_id, channel, channel_sku, external_ref)
       SELECT id, $2, $3, $4 FROM products WHERE sku = $1
       ON CONFLICT DO NOTHING`,
      [l.sku, l.channel, l.channelSku, l.externalRef],
    );
  }
  return { channels: CHANNELS.length, products: catalog.products.length, listings: catalog.listings.length };
}

module.exports = { seed };
