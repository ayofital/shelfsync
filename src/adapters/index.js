'use strict';
const { AmazonAdapter } = require('./amazon');
const { WalmartAdapter } = require('./walmart');
const { ShopifyAdapter } = require('./shopify');

/**
 * Build the adapter registry. Adding a marketplace = one new adapter class,
 * one line here, and a row in the channels table.
 * @param {typeof import('../config').channels} cfg
 * @returns {Record<string, import('./ChannelAdapter').ChannelAdapter>}
 */
function createAdapters(cfg) {
  return {
    amazon: new AmazonAdapter(cfg.amazon),
    walmart: new WalmartAdapter(cfg.walmart),
    shopify: new ShopifyAdapter(cfg.shopify),
  };
}

module.exports = { createAdapters };
