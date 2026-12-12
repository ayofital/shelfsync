'use strict';
// All configuration comes from environment variables, with defaults that run
// the whole system locally against the mock marketplaces.

const num = (v, d) => (v === undefined || v === '' ? d : Number(v));

const mockBase = process.env.MOCK_BASE_URL || 'http://localhost:4010';

module.exports = {
  port: num(process.env.PORT, 3000),
  databaseUrl: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/shelfsync',
  logLevel: process.env.LOG_LEVEL || 'info',

  scheduler: {
    enabled: process.env.SCHEDULER_ENABLED !== 'false',
    pollEveryMs: num(process.env.POLL_EVERY_MS, 15_000),
    reconcileEveryMs: num(process.env.RECONCILE_EVERY_MS, 120_000),
    workerEveryMs: num(process.env.WORKER_EVERY_MS, 1_000),
    // Re-read this much history on every poll, because marketplaces can make
    // an order visible a little after its timestamp. Duplicates are harmless.
    pollOverlapMs: num(process.env.POLL_OVERLAP_MS, 120_000),
    // How far back the very first poll of a channel looks (imports recent history).
    firstRunLookbackMs: num(process.env.FIRST_RUN_LOOKBACK_MS, 30 * 86_400_000),
  },

  channels: {
    amazon: {
      baseUrl: process.env.AMAZON_BASE_URL || `${mockBase}/amazon`,
      authUrl: process.env.AMAZON_LWA_URL || `${mockBase}/amazon/auth/o2/token`,
      clientId: process.env.AMAZON_CLIENT_ID || 'mock-client',
      clientSecret: process.env.AMAZON_CLIENT_SECRET || 'mock-secret',
      refreshToken: process.env.AMAZON_REFRESH_TOKEN || 'mock-refresh-token',
      sellerId: process.env.AMAZON_SELLER_ID || 'A1MOCKSELLER',
      marketplaceId: process.env.AMAZON_MARKETPLACE_ID || 'ATVPDKIKX0DER',
    },
    walmart: {
      baseUrl: process.env.WALMART_BASE_URL || `${mockBase}/walmart`,
      clientId: process.env.WALMART_CLIENT_ID || 'mock-client',
      clientSecret: process.env.WALMART_CLIENT_SECRET || 'mock-secret',
    },
    shopify: {
      baseUrl: process.env.SHOPIFY_BASE_URL || `${mockBase}/shopify`,
      apiVersion: process.env.SHOPIFY_API_VERSION || '2025-01',
      accessToken: process.env.SHOPIFY_ACCESS_TOKEN || 'shpat_mock',
      webhookSecret: process.env.SHOPIFY_WEBHOOK_SECRET || 'mock-webhook-secret',
      locationId: process.env.SHOPIFY_LOCATION_ID || 'gid://shopify/Location/1',
    },
  },

  lowStockThreshold: num(process.env.LOW_STOCK_THRESHOLD, 5),
};
