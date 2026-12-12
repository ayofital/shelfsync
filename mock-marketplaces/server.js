'use strict';
// Run the mock marketplaces on their own port, like a real outside service.
const { createMockMarketplaces } = require('./app');

const port = Number(process.env.MOCK_PORT || 4010);
const demoEveryMs = Number(process.env.DEMO_ORDER_EVERY_MS ?? 8000);

const mock = createMockMarketplaces({
  webhookUrl: process.env.SHOPIFY_WEBHOOK_URL || 'http://localhost:3000/webhooks/shopify',
  webhookSecret: process.env.SHOPIFY_WEBHOOK_SECRET || 'mock-webhook-secret',
  chaosFailRate: Number(process.env.CHAOS_FAIL_RATE || 0),
  history: process.env.MOCK_HISTORY !== 'false',
});

mock.app.listen(port, () => {
  console.log(`mock marketplaces on http://localhost:${port} (amazon, walmart, shopify)`);
  if (demoEveryMs > 0) {
    mock.startDemo(demoEveryMs);
    console.log(`demo mode: a random order every ${demoEveryMs}ms`);
  }
});
