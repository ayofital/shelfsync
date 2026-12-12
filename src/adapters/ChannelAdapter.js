'use strict';
// @ts-check
// The one interface every marketplace adapter implements. The sync engine only
// ever talks to this interface, so adding eBay or TikTok Shop means writing one
// new adapter file and registering it, with no changes to the engine.

/**
 * An order translated from a marketplace's own format into ours.
 * @typedef {object} NormalizedOrder
 * @property {string} channel             e.g. "amazon"
 * @property {string} externalOrderId     the marketplace's order id
 * @property {'open'|'shipped'|'cancelled'} status
 * @property {string} orderedAt           ISO timestamp
 * @property {string} updatedAt           ISO timestamp (drives the polling cursor)
 * @property {string} currency
 * @property {number} totalCents
 * @property {NormalizedLine[]} lines
 * @property {unknown} [raw]              the original payload, kept for debugging
 */

/**
 * @typedef {object} NormalizedLine
 * @property {string} externalLineId
 * @property {string} channelSku         the SKU as the marketplace knows it
 * @property {number} quantity
 * @property {number} unitPriceCents
 */

/**
 * How one of our products is known on a channel (a row of channel_listings).
 * @typedef {object} ListingRef
 * @property {string} channelSku
 * @property {Record<string, any>} externalRef
 */

class ChannelAdapter {
  /** @returns {string} channel code, e.g. "amazon" */
  get code() { throw new Error('not implemented'); }

  /**
   * Fetch orders created or updated since a point in time.
   * @param {{ since: Date }} params
   * @returns {Promise<{ orders: NormalizedOrder[], highWatermark: Date | null }>}
   */
  // eslint-disable-next-line no-unused-vars
  async fetchOrders(params) { throw new Error('not implemented'); }

  /**
   * Set the sellable quantity of one listing. Must be safe to repeat
   * (it sets an absolute number, it never adds or subtracts).
   * @param {{ listing: ListingRef, quantity: number, idempotencyKey: string }} params
   * @returns {Promise<{ accepted: boolean, reference?: string }>}
   */
  // eslint-disable-next-line no-unused-vars
  async pushInventory(params) { throw new Error('not implemented'); }

  /**
   * Read what quantity the channel is currently showing, for reconciliation.
   * @param {ListingRef[]} listings
   * @returns {Promise<Map<string, number>>} channelSku -> quantity
   */
  // eslint-disable-next-line no-unused-vars
  async getListingQuantities(listings) { throw new Error('not implemented'); }

  /**
   * Cancel an order on the channel (used to resolve an oversell).
   * @param {{ externalOrderId: string, lines: NormalizedLine[], reason: string }} params
   * @returns {Promise<void>}
   */
  // eslint-disable-next-line no-unused-vars
  async cancelOrder(params) { throw new Error('not implemented'); }
}

module.exports = { ChannelAdapter };
