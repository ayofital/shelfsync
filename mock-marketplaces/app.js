'use strict';
// Mock marketplaces: one small HTTP server that imitates the parts of the
// Amazon SP-API, Walmart Marketplace API and Shopify Admin API that ShelfSync
// uses. Same paths, same auth handshakes, same JSON shapes (trimmed to the
// fields we read). It keeps its own in-memory listings and orders, so it
// behaves like an outside system: it decrements its own stock when it "sells",
// and only learns our real numbers when we push them.
//
// Extras for demos and tests:
//   - a demo mode that creates random orders every few seconds
//   - "chaos" mode that randomly answers 429 or 500
//   - /_admin endpoints to create orders, edit listings, inspect state
const crypto = require('node:crypto');
const express = require('express');
const catalog = require('../seed/catalog');

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const digits = (n) => Array.from({ length: n }, () => Math.floor(Math.random() * 10)).join('');

function createMockMarketplaces(opts = {}) {
  const options = {
    webhookUrl: opts.webhookUrl ?? 'http://localhost:3000/webhooks/shopify',
    webhookSecret: opts.webhookSecret ?? 'mock-webhook-secret',
    chaosFailRate: opts.chaosFailRate ?? 0,
    sendWebhooks: opts.sendWebhooks ?? true,
  };

  // ---------- state ----------
  const state = { listings: {}, orders: [], tokens: new Set(), pushLog: [] };
  function reset({ withHistory = false } = {}) {
    state.listings = { amazon: {}, walmart: {}, shopify: {} };
    for (const l of catalog.listings) {
      const p = catalog.products.find((x) => x.sku === l.sku);
      state.listings[l.channel][l.channelSku] = { ...l, price: p.price, title: p.title, quantity: p.onHand };
    }
    state.orders = [];
    state.pushLog = [];
    if (withHistory) seedHistory();
  }

  function newOrderId(channel) {
    if (channel === 'amazon') return `11${digits(1)}-${digits(7)}-${digits(7)}`;
    if (channel === 'walmart') return digits(13);
    return String(5_000_000_000_000 + Math.floor(Math.random() * 1e12));
  }

  /** Create an order the way a marketplace would: it sells from its own displayed stock. */
  function createOrder({ channel, channelSku, quantity = 1, at = new Date(), status = 'open', enforceStock = true, notify = true }) {
    const listing = state.listings[channel]?.[channelSku];
    if (!listing) throw Object.assign(new Error(`unknown listing ${channel}/${channelSku}`), { status: 404 });
    if (enforceStock && listing.quantity < quantity) {
      throw Object.assign(new Error(`${channel} shows only ${listing.quantity} of ${channelSku}`), { status: 409 });
    }
    if (status === 'open') listing.quantity = Math.max(0, listing.quantity - quantity);
    const order = {
      channel,
      id: newOrderId(channel),
      number: 1000 + state.orders.filter((o) => o.channel === channel).length + 1,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      status,
      currency: 'USD',
      lines: [{ lineId: channel === 'walmart' ? '1' : digits(12), channelSku, quantity, unitPrice: listing.price }],
    };
    state.orders.push(order);
    if (notify && channel === 'shopify') sendShopifyWebhook('orders/create', order);
    return order;
  }

  function touch(order, status) {
    order.status = status;
    order.updatedAt = new Date().toISOString();
    if (order.channel === 'shopify') sendShopifyWebhook(status === 'cancelled' ? 'orders/cancelled' : 'orders/updated', order);
  }

  /** Two weeks of past (shipped) orders so the sales report has something to show. */
  function seedHistory() {
    const now = Date.now();
    for (let d = 14; d >= 1; d--) {
      const n = 3 + Math.floor(Math.random() * 5);
      for (let i = 0; i < n; i++) {
        const channel = pick(['amazon', 'amazon', 'walmart', 'shopify']);
        const listing = pick(Object.values(state.listings[channel]));
        const at = new Date(now - d * 86400_000 + Math.floor(Math.random() * 86400_000 * 0.9));
        createOrder({ channel, channelSku: listing.channelSku, quantity: 1 + (Math.random() < 0.2 ? 1 : 0), at, status: 'shipped', enforceStock: false, notify: false });
      }
    }
  }

  // ---------- shape renderers ----------
  const amazonStatus = { open: 'Unshipped', shipped: 'Shipped', cancelled: 'Canceled' };
  const orderTotal = (o) => o.lines.reduce((s, l) => s + Number(l.unitPrice) * l.quantity, 0).toFixed(2);

  const renderAmazonOrder = (o) => ({
    AmazonOrderId: o.id,
    PurchaseDate: o.createdAt,
    LastUpdateDate: o.updatedAt,
    OrderStatus: amazonStatus[o.status],
    FulfillmentChannel: 'MFN',
    SalesChannel: 'Amazon.com',
    OrderTotal: { CurrencyCode: o.currency, Amount: orderTotal(o) },
    NumberOfItemsShipped: o.status === 'shipped' ? o.lines.reduce((s, l) => s + l.quantity, 0) : 0,
    NumberOfItemsUnshipped: o.status === 'open' ? o.lines.reduce((s, l) => s + l.quantity, 0) : 0,
    MarketplaceId: 'ATVPDKIKX0DER',
  });

  const walmartStatus = { open: 'Created', shipped: 'Shipped', cancelled: 'Cancelled' };
  const renderWalmartOrder = (o) => ({
    purchaseOrderId: o.id,
    customerOrderId: `20${o.id.slice(0, 11)}`,
    orderDate: Date.parse(o.createdAt),
    lastModified: Date.parse(o.updatedAt),
    orderLines: {
      orderLine: o.lines.map((l) => ({
        lineNumber: l.lineId,
        item: { productName: state.listings.walmart[l.channelSku]?.title, sku: l.channelSku },
        charges: { charge: [{ chargeType: 'PRODUCT', chargeName: 'ItemPrice', chargeAmount: { currency: o.currency, amount: (Number(l.unitPrice) * l.quantity).toFixed(2) } }] },
        orderLineQuantity: { unitOfMeasurement: 'EACH', amount: String(l.quantity) },
        orderLineStatuses: { orderLineStatus: [{ status: walmartStatus[o.status], statusQuantity: { unitOfMeasurement: 'EACH', amount: String(l.quantity) } }] },
      })),
    },
  });

  const renderShopifyOrder = (o) => ({
    id: Number(o.id),
    admin_graphql_api_id: `gid://shopify/Order/${o.id}`,
    name: `#${o.number}`,
    created_at: o.createdAt,
    updated_at: o.updatedAt,
    currency: o.currency,
    total_price: orderTotal(o),
    financial_status: o.status === 'cancelled' ? 'refunded' : 'paid',
    fulfillment_status: o.status === 'shipped' ? 'fulfilled' : null,
    cancelled_at: o.status === 'cancelled' ? o.updatedAt : null,
    line_items: o.lines.map((l) => ({
      id: Number(l.lineId),
      sku: l.channelSku,
      quantity: l.quantity,
      price: l.unitPrice,
      variant_id: Number(state.listings.shopify[l.channelSku]?.externalRef.variantId.split('/').pop()),
      title: state.listings.shopify[l.channelSku]?.title,
    })),
  });

  async function sendShopifyWebhook(topic, order) {
    if (!options.sendWebhooks || !options.webhookUrl) return;
    const body = JSON.stringify(renderShopifyOrder(order));
    const hmac = crypto.createHmac('sha256', options.webhookSecret).update(body).digest('base64');
    try {
      await fetch(options.webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Shopify-Topic': topic,
          'X-Shopify-Hmac-Sha256': hmac,
          'X-Shopify-Shop-Domain': 'harbor-and-pine.myshopify.com',
          'X-Shopify-API-Version': '2025-01',
          'X-Shopify-Webhook-Id': crypto.randomUUID(),
        },
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // Webhook lost. That's realistic, and exactly why ShelfSync also polls.
    }
  }

  // ---------- app ----------
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  // Chaos: randomly fail marketplace calls (not admin or auth calls).
  app.use((req, res, next) => {
    if (req.path.startsWith('/_admin') || req.path.includes('token')) return next();
    if (Math.random() < options.chaosFailRate) {
      if (Math.random() < 0.5) return res.status(429).set('Retry-After', '1').json({ errors: [{ code: 'QuotaExceeded', message: 'You exceeded your quota for the requested resource.' }] });
      return res.status(500).json({ errors: [{ code: 'InternalFailure', message: 'We encountered an internal error. Please try again.' }] });
    }
    return next();
  });

  const issueToken = () => {
    const t = `mock-${crypto.randomBytes(12).toString('hex')}`;
    state.tokens.add(t);
    return t;
  };

  // ===== Amazon SP-API =====
  const amazon = express.Router();
  amazon.post('/auth/o2/token', (req, res) => {
    if (req.body.grant_type !== 'refresh_token' || !req.body.refresh_token) return res.status(400).json({ error: 'invalid_grant' });
    return res.json({ access_token: issueToken(), token_type: 'bearer', expires_in: 3600 });
  });
  amazon.use((req, res, next) => {
    if (!state.tokens.has(req.get('x-amz-access-token'))) {
      return res.status(403).json({ errors: [{ code: 'Unauthorized', message: 'Access to requested resource is denied.' }] });
    }
    return next();
  });
  amazon.get('/orders/v0/orders', (req, res) => {
    let offset = 0;
    let after;
    if (req.query.NextToken) {
      ({ offset, after } = JSON.parse(Buffer.from(req.query.NextToken, 'base64url').toString()));
    } else {
      if (!req.query.MarketplaceIds) return res.status(400).json({ errors: [{ code: 'InvalidInput', message: 'MarketplaceIds is required' }] });
      after = req.query.LastUpdatedAfter || req.query.CreatedAfter;
      if (!after) return res.status(400).json({ errors: [{ code: 'InvalidInput', message: 'CreatedAfter or LastUpdatedAfter is required' }] });
    }
    const all = state.orders.filter((o) => o.channel === 'amazon' && o.updatedAt >= after)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const page = all.slice(offset, offset + 50);
    const more = offset + 50 < all.length;
    res.json({
      payload: {
        Orders: page.map(renderAmazonOrder),
        NextToken: more ? Buffer.from(JSON.stringify({ offset: offset + 50, after })).toString('base64url') : undefined,
        LastUpdatedBefore: new Date().toISOString(),
      },
    });
  });
  amazon.get('/orders/v0/orders/:id/orderItems', (req, res) => {
    const o = state.orders.find((x) => x.channel === 'amazon' && x.id === req.params.id);
    if (!o) return res.status(404).json({ errors: [{ code: 'NotFound', message: 'Order not found' }] });
    return res.json({
      payload: {
        AmazonOrderId: o.id,
        OrderItems: o.lines.map((l) => ({
          ASIN: state.listings.amazon[l.channelSku]?.externalRef.asin,
          SellerSKU: l.channelSku,
          OrderItemId: l.lineId,
          Title: state.listings.amazon[l.channelSku]?.title,
          QuantityOrdered: l.quantity,
          QuantityShipped: o.status === 'shipped' ? l.quantity : 0,
          ItemPrice: { CurrencyCode: o.currency, Amount: (Number(l.unitPrice) * l.quantity).toFixed(2) },
        })),
      },
    });
  });
  amazon.post('/orders/v0/orders/:id/cancel', (req, res) => {
    const o = state.orders.find((x) => x.channel === 'amazon' && x.id === req.params.id);
    if (!o) return res.status(404).json({ errors: [{ code: 'NotFound' }] });
    touch(o, 'cancelled');
    return res.json({ payload: { AmazonOrderId: o.id, OrderStatus: 'Canceled' } });
  });
  amazon.patch('/listings/2021-08-01/items/:sellerId/:sku', (req, res) => {
    const listing = state.listings.amazon[req.params.sku];
    const patch = req.body?.patches?.find((p) => p.path === '/attributes/fulfillment_availability');
    const qty = patch?.value?.[0]?.quantity;
    if (!listing || !Number.isInteger(qty) || qty < 0) {
      return res.json({ sku: req.params.sku, status: 'INVALID', submissionId: crypto.randomUUID(), issues: [{ code: '90220', message: listing ? 'quantity must be a non-negative integer' : 'SKU not found', severity: 'ERROR' }] });
    }
    listing.quantity = qty;
    state.pushLog.push({ channel: 'amazon', channelSku: req.params.sku, quantity: qty, at: new Date().toISOString() });
    return res.json({ sku: req.params.sku, status: 'ACCEPTED', submissionId: crypto.randomUUID(), issues: [] });
  });
  amazon.get('/listings/2021-08-01/items/:sellerId/:sku', (req, res) => {
    const listing = state.listings.amazon[req.params.sku];
    if (!listing) return res.status(404).json({ errors: [{ code: 'NOT_FOUND', message: 'SKU not found' }] });
    return res.json({
      sku: req.params.sku,
      summaries: [{ marketplaceId: 'ATVPDKIKX0DER', asin: listing.externalRef.asin, itemName: listing.title, status: ['BUYABLE'] }],
      fulfillmentAvailability: [{ fulfillmentChannelCode: 'DEFAULT', quantity: listing.quantity }],
    });
  });
  app.use('/amazon', amazon);

  // ===== Walmart Marketplace v3 =====
  const walmart = express.Router();
  walmart.post('/v3/token', (req, res) => {
    const auth = req.get('authorization') || '';
    if (!auth.startsWith('Basic ') || req.body.grant_type !== 'client_credentials') {
      return res.status(401).json({ error: [{ code: 'UNAUTHORIZED.GMP_GATEWAY_API', description: 'Unauthorized' }] });
    }
    return res.json({ access_token: issueToken(), token_type: 'Bearer', expires_in: 900 });
  });
  walmart.use((req, res, next) => {
    if (!state.tokens.has(req.get('WM_SEC.ACCESS_TOKEN'))) {
      return res.status(401).json({ error: [{ code: 'UNAUTHORIZED.GMP_GATEWAY_API', description: 'Unauthorized' }] });
    }
    if (!req.get('WM_QOS.CORRELATION_ID')) return res.status(400).json({ error: [{ code: 'MISSING_HEADER', description: 'WM_QOS.CORRELATION_ID is required' }] });
    return next();
  });
  walmart.get('/v3/orders', (req, res) => {
    const limit = Math.min(200, Number(req.query.limit) || 100);
    const offset = Number(req.query.offset) || 0;
    const since = req.query.lastModifiedStartDate || req.query.createdStartDate || '1970-01-01T00:00:00Z';
    const all = state.orders.filter((o) => o.channel === 'walmart' && o.updatedAt >= new Date(since).toISOString())
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const page = all.slice(offset, offset + limit);
    const more = offset + limit < all.length;
    res.json({
      list: {
        meta: {
          totalCount: all.length,
          limit,
          nextCursor: more ? `?limit=${limit}&offset=${offset + limit}&lastModifiedStartDate=${encodeURIComponent(since)}&hasMoreElements=true` : null,
        },
        elements: { order: page.map(renderWalmartOrder) },
      },
    });
  });
  walmart.post('/v3/orders/:id/cancel', (req, res) => {
    const o = state.orders.find((x) => x.channel === 'walmart' && x.id === req.params.id);
    if (!o) return res.status(404).json({ error: [{ code: 'CONTENT_NOT_FOUND.GMP_ORDER_API' }] });
    touch(o, 'cancelled');
    return res.json({ order: renderWalmartOrder(o) });
  });
  walmart.put('/v3/inventory', (req, res) => {
    const sku = req.query.sku;
    const listing = state.listings.walmart[sku];
    const amount = req.body?.quantity?.amount;
    if (!listing) return res.status(404).json({ error: [{ code: 'CONTENT_NOT_FOUND.GMP_INVENTORY_API', description: `sku ${sku} not found` }] });
    if (!Number.isInteger(amount) || amount < 0) return res.status(400).json({ error: [{ code: 'INVALID_REQUEST_CONTENT.GMP_INVENTORY_API' }] });
    listing.quantity = amount;
    state.pushLog.push({ channel: 'walmart', channelSku: sku, quantity: amount, at: new Date().toISOString() });
    return res.json({ sku, quantity: { unit: 'EACH', amount } });
  });
  walmart.get('/v3/inventory', (req, res) => {
    const listing = state.listings.walmart[req.query.sku];
    if (!listing) return res.status(404).json({ error: [{ code: 'CONTENT_NOT_FOUND.GMP_INVENTORY_API' }] });
    return res.json({ sku: req.query.sku, quantity: { unit: 'EACH', amount: listing.quantity } });
  });
  app.use('/walmart', walmart);

  // ===== Shopify Admin API =====
  const shopify = express.Router();
  shopify.use((req, res, next) => {
    if (!req.get('X-Shopify-Access-Token')) return res.status(401).json({ errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' });
    return next();
  });
  shopify.get('/admin/api/:version/orders.json', (req, res) => {
    const since = req.query.updated_at_min || '1970-01-01T00:00:00Z';
    const orders = state.orders.filter((o) => o.channel === 'shopify' && o.updatedAt >= new Date(since).toISOString());
    res.json({ orders: orders.slice(0, Number(req.query.limit) || 50).map(renderShopifyOrder) });
  });
  shopify.post('/admin/api/:version/graphql.json', (req, res) => {
    const { query = '', variables = {} } = req.body || {};
    const byItemId = (id) => Object.values(state.listings.shopify).find((l) => l.externalRef.inventoryItemId === id);

    if (query.includes('inventorySetQuantities')) {
      const userErrors = [];
      for (const q of variables.input?.quantities || []) {
        const listing = byItemId(q.inventoryItemId);
        if (!listing) { userErrors.push({ field: ['input', 'quantities'], message: `The specified inventory item could not be found.` }); continue; }
        listing.quantity = q.quantity;
        state.pushLog.push({ channel: 'shopify', channelSku: listing.channelSku, quantity: q.quantity, at: new Date().toISOString() });
      }
      return res.json({ data: { inventorySetQuantities: { inventoryAdjustmentGroup: userErrors.length ? null : { reason: 'correction' }, userErrors } } });
    }
    if (query.includes('inventoryItem(')) {
      const listing = byItemId(variables.id);
      return res.json({ data: { inventoryItem: listing ? { inventoryLevel: { quantities: [{ name: 'available', quantity: listing.quantity }] } } : null } });
    }
    if (query.includes('orderCancel')) {
      const id = String(variables.orderId || '').split('/').pop();
      const o = state.orders.find((x) => x.channel === 'shopify' && x.id === id);
      if (!o) return res.json({ data: { orderCancel: { orderCancelUserErrors: [{ message: 'Order does not exist' }] } } });
      touch(o, 'cancelled');
      return res.json({ data: { orderCancel: { orderCancelUserErrors: [] } } });
    }
    return res.json({ errors: [{ message: 'This mock only supports inventorySetQuantities, inventoryItem and orderCancel' }] });
  });
  app.use('/shopify', shopify);

  // ===== admin (not part of any real API) =====
  const admin = express.Router();
  admin.get('/state', (_req, res) => {
    const listings = {};
    for (const [ch, m] of Object.entries(state.listings)) listings[ch] = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.quantity]));
    res.json({ listings, orders: state.orders.length, openOrders: state.orders.filter((o) => o.status === 'open').length, chaosFailRate: options.chaosFailRate, recentPushes: state.pushLog.slice(-20) });
  });
  admin.post('/orders', (req, res) => {
    try {
      const o = createOrder({ channel: req.body.channel, channelSku: req.body.channelSku, quantity: req.body.quantity ?? 1, enforceStock: req.body.enforceStock !== false });
      res.status(201).json({ channel: o.channel, id: o.id });
    } catch (err) {
      res.status(err.status || 400).json({ error: err.message });
    }
  });
  admin.post('/orders/:channel/:id/status', (req, res) => {
    const o = state.orders.find((x) => x.channel === req.params.channel && x.id === req.params.id);
    if (!o) return res.status(404).json({ error: 'not found' });
    touch(o, req.body.status);
    return res.json({ ok: true });
  });
  admin.post('/listings/:channel/:sku', (req, res) => {
    const l = state.listings[req.params.channel]?.[req.params.sku];
    if (!l) return res.status(404).json({ error: 'not found' });
    l.quantity = req.body.quantity;
    return res.json({ ok: true });
  });
  admin.post('/chaos', (req, res) => {
    options.chaosFailRate = Number(req.body.failRate) || 0;
    res.json({ chaosFailRate: options.chaosFailRate });
  });
  admin.post('/reset', (req, res) => {
    reset({ withHistory: !!req.body?.withHistory });
    res.json({ ok: true });
  });
  app.use('/_admin', admin);

  // ---------- demo traffic ----------
  let demoTimer = null;
  function demoTick() {
    // Occasionally ship or cancel an older open order, like a real seller account.
    const open = state.orders.filter((o) => o.status === 'open' && Date.now() - Date.parse(o.createdAt) > 90_000);
    if (open.length && Math.random() < 0.5) touch(pick(open), Math.random() < 0.85 ? 'shipped' : 'cancelled');

    const channel = pick(['amazon', 'amazon', 'walmart', 'shopify', 'shopify']);
    const inStock = Object.values(state.listings[channel]).filter((l) => l.quantity > 0);
    if (!inStock.length) return;
    const listing = pick(inStock);
    createOrder({ channel, channelSku: listing.channelSku, quantity: Math.min(listing.quantity, Math.random() < 0.15 ? 2 : 1) });
  }

  reset({ withHistory: opts.history ?? false });

  return {
    app,
    state,
    options,
    createOrder,
    touch,
    reset,
    startDemo(everyMs) { demoTimer = setInterval(demoTick, everyMs); },
    stopDemo() { clearInterval(demoTimer); },
  };
}

module.exports = { createMockMarketplaces };
