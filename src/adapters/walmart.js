'use strict';
// Walmart Marketplace API (v3) adapter.
// Auth: OAuth client credentials. Every call carries WM_SEC.ACCESS_TOKEN,
// WM_SVC.NAME and a unique WM_QOS.CORRELATION_ID header.
const crypto = require('node:crypto');
const { ChannelAdapter } = require('./ChannelAdapter');
const { createHttpClient } = require('../lib/httpClient');
const { PermanentError, RetryableError } = require('../lib/errors');
const { toCents } = require('../lib/money');

const STATUS = { Created: 'open', Acknowledged: 'open', Shipped: 'shipped', Delivered: 'shipped', Cancelled: 'cancelled' };

class WalmartAdapter extends ChannelAdapter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.token = null;
    this.http = createHttpClient({
      baseUrl: cfg.baseUrl,
      headers: async () => ({
        'WM_SEC.ACCESS_TOKEN': await this.accessToken(),
        'WM_SVC.NAME': 'ShelfSync',
        'WM_QOS.CORRELATION_ID': crypto.randomUUID(),
      }),
    });
  }

  get code() { return 'walmart'; }

  async accessToken() {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64');
    let res;
    try {
      res = await fetch(`${this.cfg.baseUrl}/v3/token`, {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          'WM_SVC.NAME': 'ShelfSync',
          'WM_QOS.CORRELATION_ID': crypto.randomUUID(),
        },
        body: new URLSearchParams({ grant_type: 'client_credentials' }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new RetryableError(`walmart token network error: ${err.message}`);
    }
    if (res.status >= 500) throw new RetryableError(`walmart token ${res.status}`);
    if (!res.ok) throw new PermanentError(`walmart rejected credentials (${res.status})`);
    const body = await res.json();
    this.token = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
    return this.token.value;
  }

  async fetchOrders({ since }) {
    const orders = [];
    let highWatermark = null;
    let path = '/v3/orders';
    let query = { lastModifiedStartDate: since.toISOString(), limit: 100 };
    for (let page = 0; page < 20; page++) {
      const { data } = await this.http.get(path, { query });
      for (const o of data.list.elements.order) {
        const n = this.normalize(o);
        orders.push(n);
        const updated = new Date(n.updatedAt);
        if (!highWatermark || updated > highWatermark) highWatermark = updated;
      }
      // Walmart returns the next page as a ready-made query string.
      const next = data.list.meta.nextCursor;
      if (!next) break;
      query = Object.fromEntries(new URLSearchParams(next.replace(/^\?/, '')));
      path = '/v3/orders';
    }
    return { orders, highWatermark };
  }

  normalize(o) {
    const lines = o.orderLines.orderLine;
    const statuses = lines.map((l) => l.orderLineStatuses.orderLineStatus[0].status);
    let status = 'open';
    if (statuses.every((s) => STATUS[s] === 'cancelled')) status = 'cancelled';
    else if (statuses.every((s) => STATUS[s] === 'shipped' || STATUS[s] === 'cancelled')) status = 'shipped';
    const normLines = lines.map((l) => {
      const product = l.charges.charge.find((c) => c.chargeType === 'PRODUCT');
      const qty = Number(l.orderLineQuantity.amount);
      return {
        externalLineId: String(l.lineNumber),
        channelSku: l.item.sku,
        quantity: qty,
        unitPriceCents: Math.round(toCents(product?.chargeAmount.amount) / Math.max(1, qty)),
      };
    });
    return {
      channel: 'walmart',
      externalOrderId: o.purchaseOrderId,
      status,
      orderedAt: new Date(o.orderDate).toISOString(),
      updatedAt: new Date(o.lastModified ?? o.orderDate).toISOString(),
      currency: lines[0]?.charges.charge[0]?.chargeAmount.currency || 'USD',
      totalCents: normLines.reduce((s, l) => s + l.unitPriceCents * l.quantity, 0),
      lines: normLines,
      raw: o,
    };
  }

  async pushInventory({ listing, quantity }) {
    await this.http.put('/v3/inventory', {
      query: { sku: listing.channelSku },
      body: { sku: listing.channelSku, quantity: { unit: 'EACH', amount: quantity } },
    });
    return { accepted: true };
  }

  async getListingQuantities(listings) {
    const out = new Map();
    for (const l of listings) {
      const { data } = await this.http.get('/v3/inventory', { query: { sku: l.channelSku } });
      out.set(l.channelSku, Number(data.quantity.amount));
    }
    return out;
  }

  async cancelOrder({ externalOrderId, lines }) {
    await this.http.post(`/v3/orders/${encodeURIComponent(externalOrderId)}/cancel`, {
      body: {
        orderCancellation: {
          orderLines: {
            orderLine: lines.map((l) => ({
              lineNumber: l.externalLineId,
              orderLineStatuses: {
                orderLineStatus: [{
                  status: 'Cancelled',
                  cancellationReason: 'CANCEL_BY_SELLER',
                  statusQuantity: { unitOfMeasurement: 'EACH', amount: String(l.quantity) },
                }],
              },
            })),
          },
        },
      },
    });
  }
}

module.exports = { WalmartAdapter };
