'use strict';
// End to end through the HTTP API: polling, webhooks, oversell resolution,
// reconciliation and reports.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createSystem } = require('./helpers');

let sys;
test.before(async () => { sys = await createSystem({ withApi: true }); });
test.after(async () => { await sys.close(); });

const sign = (body, secret = 'mock-webhook-secret') => crypto.createHmac('sha256', secret).update(body).digest('base64');

async function postWebhook(body, { hmac, id = crypto.randomUUID(), topic = 'orders/create' } = {}) {
  const res = await fetch(`${sys.url}/webhooks/shopify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Shopify-Topic': topic, 'X-Shopify-Hmac-Sha256': hmac ?? sign(body), 'X-Shopify-Webhook-Id': id },
    body,
  });
  return { status: res.status, body: await res.json() };
}

test('health', async () => {
  const r = await sys.api('GET', '/health');
  assert.equal(r.status, 200);
});

test('poll -> reserve -> push the new number to every channel', async () => {
  sys.mock.createOrder({ channel: 'amazon', channelSku: 'HP-THROW-WOOL', quantity: 2 });
  const r = await sys.api('POST', '/api/sync/run');
  assert.equal(r.status, 200);
  assert.equal(r.body.data.polled.amazon.created, 1);
  const p = (await sys.api('GET', '/api/products/HP-THROW-WOOL')).body.data;
  assert.equal(p.reserved, 2);
  assert.equal(p.available_to_sell, 12 - 2 - 1);
  for (const [ch, sku] of [['amazon', 'HP-THROW-WOOL'], ['walmart', 'WM-THROW-WOOL'], ['shopify', 'HP-THROW-WOOL']]) {
    assert.equal(sys.mock.state.listings[ch][sku].quantity, 9, ch);
  }
});

test('polling again is harmless (overlap window + idempotency)', async () => {
  const r = await sys.api('POST', '/api/sync/run');
  assert.equal(r.body.data.polled.amazon.created, 0);
  const p = (await sys.api('GET', '/api/products/HP-THROW-WOOL')).body.data;
  assert.equal(p.reserved, 2);
});

test('shopify webhook: signed request is ingested, duplicate delivery ignored, forgery rejected', async () => {
  const o = sys.mock.createOrder({ channel: 'shopify', channelSku: 'HP-BOARD-WALNUT', notify: false });
  const body = JSON.stringify({
    id: Number(o.id), created_at: o.createdAt, updated_at: o.updatedAt, currency: 'USD', total_price: '46.00',
    fulfillment_status: null, cancelled_at: null,
    line_items: [{ id: 1, sku: 'HP-BOARD-WALNUT', quantity: 1, price: '46.00' }],
  });
  const id = crypto.randomUUID();
  const first = await postWebhook(body, { id });
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'reserved');
  const again = await postWebhook(body, { id });
  assert.deepEqual(again.body, { duplicate: true });
  const forged = await postWebhook(body.replace('"quantity":1', '"quantity":9'), { hmac: sign(body) });
  assert.equal(forged.status, 401);
  // A later poll sees the same order and must not double count it.
  await sys.api('POST', '/api/sync/run');
  assert.equal((await sys.inventory('HP-BOARD-WALNUT')).reserved, 1);
});

test('oversell across channels is caught, then resolved by cancelling on the marketplace', async () => {
  // HP-VASE-SAND: 3 on hand, buffer 1 -> each channel shows 2.
  await sys.api('POST', '/api/sync/run');
  const a = sys.mock.createOrder({ channel: 'amazon', channelSku: 'HP-VASE-SAND', quantity: 2 });
  const w = sys.mock.createOrder({ channel: 'walmart', channelSku: 'WM-VASE-SAND', quantity: 2 });
  await sys.api('POST', '/api/sync/run');

  const conflicts = (await sys.api('GET', '/api/conflicts')).body.data.filter((c) => c.sku === 'HP-VASE-SAND');
  assert.equal(conflicts.length, 1);
  const conflict = conflicts[0];
  assert.equal(conflict.type, 'oversell');
  // Whoever lost, every channel now shows 0 so it can't get worse.
  for (const [ch, sku] of [['amazon', 'HP-VASE-SAND'], ['walmart', 'WM-VASE-SAND'], ['shopify', 'HP-VASE-SAND']]) {
    assert.equal(sys.mock.state.listings[ch][sku].quantity, 0, ch);
  }

  const res = await sys.api('POST', `/api/conflicts/${conflict.id}/resolve`, { action: 'cancel_order' });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.resolution, 'cancelled_on_channel');
  const loser = [a, w].find((o) => o.id === conflict.external_order_id);
  assert.equal(loser.status, 'cancelled', 'the marketplace order was cancelled');
  const order = (await sys.api('GET', `/api/orders/${conflict.order_id}`)).body.data;
  assert.equal(order.status, 'cancelled');
  assert.equal((await sys.api('GET', '/api/conflicts')).body.data.filter((c) => c.sku === 'HP-VASE-SAND').length, 0);
});

test('oversell resolved by restocking and reserving', async () => {
  await sys.api('POST', '/api/sync/run');
  sys.mock.createOrder({ channel: 'shopify', channelSku: 'HP-LAMP-PAPER', quantity: 1, notify: false });
  sys.mock.createOrder({ channel: 'amazon', channelSku: 'HP-LAMP-PAPER', quantity: 1 });
  sys.mock.state.listings.walmart['WM-LAMP-PAPER'].quantity = 1; // stale number on Walmart
  sys.mock.createOrder({ channel: 'walmart', channelSku: 'WM-LAMP-PAPER', quantity: 1 });
  await sys.api('POST', '/api/sync/run');
  const c = (await sys.api('GET', '/api/conflicts')).body.data.find((x) => x.sku === 'HP-LAMP-PAPER');
  assert.ok(c, 'third lamp order is an oversell');

  const tooSoon = await sys.api('POST', `/api/conflicts/${c.id}/resolve`, { action: 'reserve_now' });
  assert.equal(tooSoon.status, 409);
  const restock = await sys.api('PATCH', '/api/inventory/HP-LAMP-PAPER', { delta: 4, reason: 'delivery_received' });
  assert.equal(restock.status, 200);
  const ok = await sys.api('POST', `/api/conflicts/${c.id}/resolve`, { action: 'reserve_now' });
  assert.equal(ok.status, 200);
  assert.equal((await sys.inventory('HP-LAMP-PAPER')).reserved, 3);
});

test('reconciliation repairs a channel that drifted', async () => {
  await sys.api('POST', '/api/sync/reconcile'); // first run lines every listing up
  sys.mock.state.listings.walmart['WM-MUG-SLATE'].quantity = 999; // someone edited it by hand
  const r = await sys.api('POST', '/api/sync/reconcile');
  assert.equal(r.body.data.reconciled.walmart.drifted, 1);
  assert.equal(r.body.data.reconciled.walmart.items[0].sku, 'HP-MUG-SLATE');
  assert.equal(r.body.data.reconciled.amazon.drifted, 0);
  const inv = await sys.inventory('HP-MUG-SLATE');
  assert.equal(sys.mock.state.listings.walmart['WM-MUG-SLATE'].quantity, inv.on_hand - inv.reserved - inv.safety_buffer);
});

test('stock adjustments are validated', async () => {
  assert.equal((await sys.api('PATCH', '/api/inventory/HP-MUG-OAT', { onHand: -1 })).status, 400);
  assert.equal((await sys.api('PATCH', '/api/inventory/HP-MUG-OAT', {})).status, 400);
  assert.equal((await sys.api('PATCH', '/api/inventory/NOPE', { delta: 1 })).status, 404);
  // can't count below what is already promised to customers
  assert.equal((await sys.api('PATCH', '/api/inventory/HP-THROW-WOOL', { onHand: 1 })).status, 409);
});

test('shipping an order from the API', async () => {
  const reserved = (await sys.api('GET', '/api/orders?status=reserved')).body.data[0];
  const r = await sys.api('POST', `/api/orders/${reserved.id}/ship`);
  assert.equal(r.status, 200);
  assert.equal((await sys.api('POST', `/api/orders/${reserved.id}/ship`)).status, 409);
});

test('reports: sales by channel, day and sku; low stock; summary', async () => {
  const byChannel = (await sys.api('GET', '/api/reports/sales?groupBy=channel')).body.data;
  assert.ok(byChannel.find((r) => r.key === 'amazon').units >= 1);
  const byDay = (await sys.api('GET', '/api/reports/sales?groupBy=day')).body.data;
  assert.match(byDay[0].key, /^\d{4}-\d{2}-\d{2}$/);
  const bySku = (await sys.api('GET', '/api/reports/sales?groupBy=sku')).body.data;
  assert.ok(bySku.every((r) => typeof r.revenue_cents === 'number'));
  const low = (await sys.api('GET', '/api/reports/low-stock')).body.data;
  assert.ok(low.some((r) => r.sku === 'HP-VASE-SAND'));
  const summary = (await sys.api('GET', '/api/reports/summary')).body.data;
  assert.ok(summary.orders_7d > 0);
  assert.equal(summary.dead_jobs, 0);
});

test('sync status shows each channel and the queue', async () => {
  const s = (await sys.api('GET', '/api/sync/status')).body.data;
  assert.deepEqual(s.channels.map((c) => c.code), ['amazon', 'shopify', 'walmart']);
  assert.ok(s.channels.every((c) => c.last_error === null));
});
