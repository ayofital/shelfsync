'use strict';
// Shopify adapter.
// New orders arrive by webhook (orders/create, orders/updated, orders/cancelled),
// verified with an HMAC-SHA256 signature. A REST backfill poll catches any
// webhook that was missed. Stock is set with the GraphQL Admin API mutation
// inventorySetQuantities, which is what Shopify recommends for new apps.
const crypto = require('node:crypto');
const { ChannelAdapter } = require('./ChannelAdapter');
const { createHttpClient } = require('../lib/httpClient');
const { PermanentError } = require('../lib/errors');
const { toCents } = require('../lib/money');

class ShopifyAdapter extends ChannelAdapter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.http = createHttpClient({
      baseUrl: `${cfg.baseUrl}/admin/api/${cfg.apiVersion}`,
      headers: async () => ({ 'X-Shopify-Access-Token': cfg.accessToken }),
    });
  }

  get code() { return 'shopify'; }

  /**
   * Check a webhook really came from Shopify. The signature is the base64
   * HMAC-SHA256 of the *raw* request body, keyed with the app's secret.
   * timingSafeEqual avoids leaking how many characters matched.
   */
  verifyWebhook(rawBody, hmacHeader) {
    if (!hmacHeader) return false;
    const expected = crypto.createHmac('sha256', this.cfg.webhookSecret).update(rawBody).digest();
    const given = Buffer.from(hmacHeader, 'base64');
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  }

  normalize(o) {
    let status = 'open';
    if (o.cancelled_at) status = 'cancelled';
    else if (o.fulfillment_status === 'fulfilled') status = 'shipped';
    return {
      channel: 'shopify',
      externalOrderId: String(o.id),
      status,
      orderedAt: o.created_at,
      updatedAt: o.updated_at || o.created_at,
      currency: o.currency || 'USD',
      totalCents: toCents(o.total_price),
      lines: o.line_items.map((li) => ({
        externalLineId: String(li.id),
        channelSku: li.sku,
        quantity: li.quantity,
        unitPriceCents: toCents(li.price),
      })),
      raw: o,
    };
  }

  async fetchOrders({ since }) {
    const { data } = await this.http.get('/orders.json', {
      query: { updated_at_min: since.toISOString(), status: 'any', limit: 250 },
    });
    let highWatermark = null;
    const orders = data.orders.map((o) => {
      const n = this.normalize(o);
      const updated = new Date(n.updatedAt);
      if (!highWatermark || updated > highWatermark) highWatermark = updated;
      return n;
    });
    return { orders, highWatermark };
  }

  async graphql(query, variables) {
    const { data } = await this.http.post('/graphql.json', { body: { query, variables } });
    if (data.errors?.length) throw new PermanentError(`shopify graphql: ${data.errors[0].message}`, { body: data });
    return data.data;
  }

  async pushInventory({ listing, quantity, idempotencyKey }) {
    const result = await this.graphql(
      `mutation SetQty($input: InventorySetQuantitiesInput!) {
        inventorySetQuantities(input: $input) {
          inventoryAdjustmentGroup { reason }
          userErrors { field message }
        }
      }`,
      {
        input: {
          name: 'available',
          reason: 'correction',
          referenceDocumentUri: `shelfsync://push/${idempotencyKey}`,
          ignoreCompareQuantity: true,
          quantities: [{
            inventoryItemId: listing.externalRef.inventoryItemId,
            locationId: this.cfg.locationId,
            quantity,
          }],
        },
      },
    );
    const errs = result.inventorySetQuantities.userErrors;
    if (errs.length) throw new PermanentError(`shopify userErrors: ${errs.map((e) => e.message).join('; ')}`);
    return { accepted: true };
  }

  async getListingQuantities(listings) {
    const out = new Map();
    for (const l of listings) {
      const data = await this.graphql(
        `query Level($id: ID!, $loc: ID!) {
          inventoryItem(id: $id) {
            inventoryLevel(locationId: $loc) { quantities(names: ["available"]) { name quantity } }
          }
        }`,
        { id: l.externalRef.inventoryItemId, loc: this.cfg.locationId },
      );
      const q = data.inventoryItem?.inventoryLevel?.quantities?.[0]?.quantity ?? 0;
      out.set(l.channelSku, q);
    }
    return out;
  }

  async cancelOrder({ externalOrderId, reason }) {
    const data = await this.graphql(
      `mutation Cancel($orderId: ID!, $reason: OrderCancelReason!) {
        orderCancel(orderId: $orderId, reason: $reason, refund: true, restock: false, notifyCustomer: true) {
          orderCancelUserErrors { message }
        }
      }`,
      { orderId: `gid://shopify/Order/${externalOrderId}`, reason: reason === 'out_of_stock' ? 'INVENTORY' : 'OTHER' },
    );
    const errs = data.orderCancel.orderCancelUserErrors;
    if (errs.length) throw new PermanentError(`shopify cancel: ${errs[0].message}`);
  }
}

module.exports = { ShopifyAdapter };
