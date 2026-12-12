'use strict';
// Each adapter against the mock marketplaces: auth handshake, paging,
// translation into our NormalizedOrder shape, and stock pushes.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSystem } = require('./helpers');

let sys;
test.before(async () => { sys = await createSystem({ withApi: false }); });
test.after(async () => { await sys.close(); });

const since = () => new Date(Date.now() - 3600_000);

test('amazon: LWA token, orders + order items, normalized', async () => {
  sys.mock.createOrder({ channel: 'amazon', channelSku: 'HP-MUG-OAT', quantity: 2 });
  const { orders, highWatermark } = await sys.adapters.amazon.fetchOrders({ since: since() });
  const o = orders.at(-1);
  assert.equal(o.channel, 'amazon');
  assert.match(o.externalOrderId, /^\d{3}-\d{7}-\d{7}$/);
  assert.equal(o.status, 'open');
  assert.deepEqual(o.lines.map((l) => [l.channelSku, l.quantity, l.unitPriceCents]), [['HP-MUG-OAT', 2, 1800]]);
  assert.equal(o.totalCents, 3600);
  assert.ok(highWatermark instanceof Date);
});

test('amazon: follows NextToken paging', async () => {
  for (let i = 0; i < 60; i++) sys.mock.createOrder({ channel: 'amazon', channelSku: 'HP-LINEN-NAPKIN', enforceStock: false });
  const { orders } = await sys.adapters.amazon.fetchOrders({ since: since() });
  assert.ok(orders.length >= 61, `expected all pages, got ${orders.length}`);
});

test('walmart: client-credentials token, nested order shape, mapped SKU', async () => {
  sys.mock.createOrder({ channel: 'walmart', channelSku: 'WM-THROW-WOOL', quantity: 1 });
  const { orders } = await sys.adapters.walmart.fetchOrders({ since: since() });
  const o = orders.at(-1);
  assert.equal(o.channel, 'walmart');
  assert.equal(o.lines[0].channelSku, 'WM-THROW-WOOL');
  assert.equal(o.lines[0].unitPriceCents, 8900);
});

test('shopify: REST backfill normalizes cancelled and fulfilled orders', async () => {
  const a = sys.mock.createOrder({ channel: 'shopify', channelSku: 'HP-TRAY-BRASS', notify: false });
  const b = sys.mock.createOrder({ channel: 'shopify', channelSku: 'HP-TRAY-BRASS', notify: false });
  sys.mock.touch(a, 'cancelled');
  sys.mock.touch(b, 'shipped');
  const { orders } = await sys.adapters.shopify.fetchOrders({ since: since() });
  const byId = new Map(orders.map((o) => [o.externalOrderId, o]));
  assert.equal(byId.get(a.id).status, 'cancelled');
  assert.equal(byId.get(b.id).status, 'shipped');
});

test('push + read back quantity on every channel', async () => {
  const cases = [
    ['amazon', { channelSku: 'HP-VASE-SAND', externalRef: { productType: 'HOME' } }],
    ['walmart', { channelSku: 'WM-VASE-SAND', externalRef: {} }],
    ['shopify', { channelSku: 'HP-VASE-SAND', externalRef: { inventoryItemId: 'gid://shopify/InventoryItem/8200007' } }],
  ];
  for (const [ch, listing] of cases) {
    await sys.adapters[ch].pushInventory({ listing, quantity: 7, idempotencyKey: 'k' });
    const q = await sys.adapters[ch].getListingQuantities([listing]);
    assert.equal(q.get(listing.channelSku), 7, ch);
  }
});

test('unknown listing is a permanent error (no point retrying)', async () => {
  await assert.rejects(
    sys.adapters.walmart.pushInventory({ listing: { channelSku: 'NOPE', externalRef: {} }, quantity: 1 }),
    { name: 'PermanentError' },
  );
  await assert.rejects(
    sys.adapters.amazon.pushInventory({ listing: { channelSku: 'NOPE', externalRef: {} }, quantity: 1 }),
    { name: 'PermanentError' },
  );
});

test('rate limits and server errors become retryable errors', async () => {
  sys.mock.options.chaosFailRate = 1;
  try {
    await assert.rejects(sys.adapters.walmart.getListingQuantities([{ channelSku: 'WM-MUG-OAT', externalRef: {} }]), { name: 'RetryableError' });
  } finally {
    sys.mock.options.chaosFailRate = 0;
  }
});
