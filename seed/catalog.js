'use strict';
// Demo catalogue for a fictional home-goods brand, "Harbor & Pine".
// Shared by the seed script (our database) and the mock marketplaces (their
// listings), so both sides start out agreeing.
//
// Note how the same product has a different SKU on Walmart: real sellers often
// end up with this, which is why channel_listings maps channel SKUs to ours.

const products = [
  { sku: 'HP-MUG-OAT',      title: 'Stoneware Mug, Oat',            price: '18.00', onHand: 42 },
  { sku: 'HP-MUG-SLATE',    title: 'Stoneware Mug, Slate',          price: '18.00', onHand: 35 },
  { sku: 'HP-CANDLE-CEDAR', title: 'Soy Candle, Cedar & Smoke',     price: '24.00', onHand: 28 },
  { sku: 'HP-CANDLE-FIG',   title: 'Soy Candle, Black Fig',         price: '24.00', onHand: 6 },
  { sku: 'HP-THROW-WOOL',   title: 'Wool Throw, Herringbone',       price: '89.00', onHand: 12 },
  { sku: 'HP-BOARD-WALNUT', title: 'Walnut Serving Board',          price: '46.00', onHand: 19 },
  { sku: 'HP-LINEN-NAPKIN', title: 'Linen Napkins, Set of 4',       price: '32.00', onHand: 50 },
  { sku: 'HP-VASE-SAND',    title: 'Ribbed Bud Vase, Sand',         price: '29.00', onHand: 3 },
  { sku: 'HP-TRAY-BRASS',   title: 'Brass Catch-All Tray',          price: '38.00', onHand: 22 },
  { sku: 'HP-LAMP-PAPER',   title: 'Paper Table Lamp',              price: '120.00', onHand: 2 },
];

// Deterministic identifiers per channel.
const listings = products.flatMap((p, i) => [
  {
    channel: 'amazon', sku: p.sku, channelSku: p.sku,
    externalRef: { asin: `B0HP${String(1000 + i).padStart(6, '0')}`, productType: 'HOME' },
  },
  {
    channel: 'walmart', sku: p.sku, channelSku: `WM-${p.sku.replace(/^HP-/, '')}`,
    externalRef: { itemId: String(560000000 + i * 7919) },
  },
  {
    channel: 'shopify', sku: p.sku, channelSku: p.sku,
    externalRef: {
      variantId: `gid://shopify/ProductVariant/${4100000 + i}`,
      inventoryItemId: `gid://shopify/InventoryItem/${8200000 + i}`,
    },
  },
]);

module.exports = { products, listings };
