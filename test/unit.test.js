'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { backoffMs } = require('../src/lib/backoff');
const { toCents } = require('../src/lib/money');
const { parseRetryAfter } = require('../src/lib/httpClient');
const { availableToSell, freeToReserve } = require('../src/engine/inventory');
const { ShopifyAdapter } = require('../src/adapters/shopify');

test('backoff grows exponentially, is capped, and is jittered', () => {
  const max = (attempt) => backoffMs(attempt, { random: () => 0.999999 });
  assert.ok(max(1) < 2000);
  assert.ok(max(3) < 8000 && max(3) > 7000);
  assert.ok(max(30) <= 5 * 60_000);
  assert.equal(backoffMs(5, { random: () => 0 }), 0);
});

test('money parsing avoids floating point errors', () => {
  assert.equal(toCents('19.99'), 1999);
  assert.equal(toCents('0.1'), 10);
  assert.equal(toCents('120'), 12000);
  assert.equal(toCents(undefined), 0);
});

test('Retry-After accepts seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  const inFive = new Date(Date.now() + 5000).toUTCString();
  assert.ok(parseRetryAfter(inFive) <= 5000);
  assert.equal(parseRetryAfter(null), undefined);
});

test('safety buffer limits what we advertise, not what we can reserve', () => {
  const inv = { on_hand: 3, reserved: 1, safety_buffer: 1 };
  assert.equal(availableToSell(inv), 1);
  assert.equal(freeToReserve(inv), 2);
  assert.equal(availableToSell({ on_hand: 1, reserved: 1, safety_buffer: 2 }), 0);
});

test('Shopify webhook signature check', () => {
  const adapter = new ShopifyAdapter({ baseUrl: 'http://x', apiVersion: '2025-01', accessToken: 't', webhookSecret: 's3cret' });
  const body = Buffer.from('{"id":1}');
  const good = crypto.createHmac('sha256', 's3cret').update(body).digest('base64');
  assert.equal(adapter.verifyWebhook(body, good), true);
  assert.equal(adapter.verifyWebhook(Buffer.from('{"id":2}'), good), false);
  assert.equal(adapter.verifyWebhook(body, undefined), false);
  assert.equal(adapter.verifyWebhook(body, 'short'), false);
});
