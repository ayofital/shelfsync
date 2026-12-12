'use strict';
// Test harness: a throwaway PostgreSQL database per test file, plus the mock
// marketplaces and (optionally) the API, each on a random free port.
const crypto = require('node:crypto');
const { Client } = require('pg');
const { createPool, withTransaction } = require('../src/db/pool');
const { migrate } = require('../src/db/migrate');
const { seed } = require('../seed/seed');
const { createMockMarketplaces } = require('../mock-marketplaces/app');
const { createAdapters } = require('../src/adapters');
const { createEngine } = require('../src/engine');
const { createApp } = require('../src/api/app');
const baseConfig = require('../src/config');

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';

const ADMIN_URL = process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/postgres';

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function createTestDb() {
  const name = `shelfsync_test_${crypto.randomBytes(4).toString('hex')}`;
  const admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.pathname = `/${name}`;
  const pool = createPool(url.toString());
  await migrate(pool);
  await withTransaction(pool, (db) => seed(db));
  return {
    pool,
    async drop() {
      await pool.end();
      const a = new Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

/** Everything wired together, like production, but on random ports. */
async function createSystem({ withApi = true, mockOptions = {} } = {}) {
  const db = await createTestDb();
  const appHolder = { url: null };
  const mock = createMockMarketplaces({ sendWebhooks: false, history: false, ...mockOptions });
  const mockSrv = await listen(mock.app);
  const channels = {
    amazon: { ...baseConfig.channels.amazon, baseUrl: `${mockSrv.url}/amazon`, authUrl: `${mockSrv.url}/amazon/auth/o2/token` },
    walmart: { ...baseConfig.channels.walmart, baseUrl: `${mockSrv.url}/walmart` },
    shopify: { ...baseConfig.channels.shopify, baseUrl: `${mockSrv.url}/shopify` },
  };
  const config = { ...baseConfig, channels, scheduler: { ...baseConfig.scheduler, pollOverlapMs: 60_000 } };
  const adapters = createAdapters(channels);
  const engine = createEngine({ pool: db.pool, adapters, config });
  let apiSrv = null;
  if (withApi) {
    apiSrv = await listen(createApp({ pool: db.pool, adapters, engine, config }));
    appHolder.url = apiSrv.url;
    mock.options.webhookUrl = `${apiSrv.url}/webhooks/shopify`;
  }
  return {
    pool: db.pool,
    mock,
    mockUrl: mockSrv.url,
    adapters,
    engine,
    config,
    url: appHolder.url,
    async api(method, path, body) {
      const res = await fetch(appHolder.url + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    },
    async inventory(sku) {
      const { rows } = await db.pool.query(
        'SELECT i.* FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = $1', [sku]);
      return rows[0];
    },
    async close() {
      await engine.stop().catch(() => {});
      mockSrv.server.close();
      if (apiSrv) apiSrv.server.close();
      await db.drop();
    },
  };
}

/** Build a normalized order without going through an adapter. */
let seq = 0;
function order({ channel = 'amazon', sku = 'HP-MUG-OAT', quantity = 1, status = 'open', id, at = new Date() } = {}) {
  seq++;
  return {
    channel,
    externalOrderId: id || `${channel}-test-${seq}-${crypto.randomBytes(3).toString('hex')}`,
    status,
    orderedAt: at.toISOString(),
    updatedAt: at.toISOString(),
    currency: 'USD',
    totalCents: 1800 * quantity,
    lines: [{ externalLineId: '1', channelSku: sku, quantity, unitPriceCents: 1800 }],
  };
}

module.exports = { createTestDb, createSystem, order, listen };
