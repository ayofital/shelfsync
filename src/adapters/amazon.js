'use strict';
// Amazon Selling Partner API (SP-API) adapter.
// Request and response shapes follow the Orders API v0 and Listings Items API
// 2021-08-01. Auth follows Login with Amazon (LWA): swap a long-lived refresh
// token for a short-lived access token and send it as x-amz-access-token.
const { ChannelAdapter } = require('./ChannelAdapter');
const { createHttpClient } = require('../lib/httpClient');
const { PermanentError, RetryableError } = require('../lib/errors');
const { toCents } = require('../lib/money');

const STATUS = {
  Pending: 'open', Unshipped: 'open', PartiallyShipped: 'open',
  Shipped: 'shipped', Canceled: 'cancelled', Unfulfillable: 'cancelled',
};

class AmazonAdapter extends ChannelAdapter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.token = null; // { value, expiresAt }
    this.http = createHttpClient({
      baseUrl: cfg.baseUrl,
      headers: async () => ({ 'x-amz-access-token': await this.accessToken() }),
    });
  }

  get code() { return 'amazon'; }

  /** LWA token exchange, cached until a minute before expiry. */
  async accessToken() {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    let res;
    try {
      res = await fetch(this.cfg.authUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: this.cfg.refreshToken,
          client_id: this.cfg.clientId,
          client_secret: this.cfg.clientSecret,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new RetryableError(`amazon LWA network error: ${err.message}`);
    }
    if (res.status >= 500) throw new RetryableError(`amazon LWA ${res.status}`);
    if (!res.ok) throw new PermanentError(`amazon LWA rejected credentials (${res.status})`);
    const body = await res.json();
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return this.token.value;
  }

  async fetchOrders({ since }) {
    const orders = [];
    let highWatermark = null;
    let nextToken;
    for (let page = 0; page < 20; page++) {
      const query = nextToken
        ? { MarketplaceIds: this.cfg.marketplaceId, NextToken: nextToken }
        : { MarketplaceIds: this.cfg.marketplaceId, LastUpdatedAfter: since.toISOString() };
      const { data } = await this.http.get('/orders/v0/orders', { query });
      for (const o of data.payload.Orders) {
        // Order lines live behind a second call in SP-API.
        const items = await this.http.get(`/orders/v0/orders/${encodeURIComponent(o.AmazonOrderId)}/orderItems`);
        orders.push(this.normalize(o, items.data.payload.OrderItems));
        const updated = new Date(o.LastUpdateDate);
        if (!highWatermark || updated > highWatermark) highWatermark = updated;
      }
      nextToken = data.payload.NextToken;
      if (!nextToken) break;
    }
    return { orders, highWatermark };
  }

  normalize(o, items) {
    return {
      channel: 'amazon',
      externalOrderId: o.AmazonOrderId,
      status: STATUS[o.OrderStatus] || 'open',
      orderedAt: o.PurchaseDate,
      updatedAt: o.LastUpdateDate,
      currency: o.OrderTotal?.CurrencyCode || 'USD',
      totalCents: toCents(o.OrderTotal?.Amount),
      lines: items.map((i) => ({
        externalLineId: i.OrderItemId,
        channelSku: i.SellerSKU,
        quantity: i.QuantityOrdered,
        // ItemPrice is the line total in SP-API, so divide for a unit price.
        unitPriceCents: Math.round(toCents(i.ItemPrice?.Amount) / Math.max(1, i.QuantityOrdered)),
      })),
      raw: { order: o, items },
    };
  }

  async pushInventory({ listing, quantity }) {
    const path = `/listings/2021-08-01/items/${this.cfg.sellerId}/${encodeURIComponent(listing.channelSku)}`;
    const { data } = await this.http.patch(path, {
      query: { marketplaceIds: this.cfg.marketplaceId },
      body: {
        productType: listing.externalRef.productType || 'PRODUCT',
        patches: [{
          op: 'replace',
          path: '/attributes/fulfillment_availability',
          value: [{ fulfillment_channel_code: 'DEFAULT', quantity }],
        }],
      },
    });
    if (data.status !== 'ACCEPTED') {
      throw new PermanentError(`amazon rejected listing patch: ${JSON.stringify(data.issues)}`, { body: data });
    }
    return { accepted: true, reference: data.submissionId };
  }

  async getListingQuantities(listings) {
    const out = new Map();
    for (const l of listings) {
      const { data } = await this.http.get(
        `/listings/2021-08-01/items/${this.cfg.sellerId}/${encodeURIComponent(l.channelSku)}`,
        { query: { marketplaceIds: this.cfg.marketplaceId, includedData: 'fulfillmentAvailability' } },
      );
      const fa = (data.fulfillmentAvailability || []).find((f) => f.fulfillmentChannelCode === 'DEFAULT');
      out.set(l.channelSku, fa ? fa.quantity : 0);
    }
    return out;
  }

  async cancelOrder({ externalOrderId, reason }) {
    // Real SP-API: seller-fulfilled orders are cancelled by submitting an order
    // acknowledgement through the Feeds API. The mock exposes a direct endpoint
    // so the demo stays simple; see README "Swapping in the real APIs".
    await this.http.post(`/orders/v0/orders/${encodeURIComponent(externalOrderId)}/cancel`, {
      body: { CancelReason: reason },
    });
  }
}

module.exports = { AmazonAdapter };
