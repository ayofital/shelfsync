'use strict';
/**
 * Exponential backoff with "full jitter": wait a random time between 0 and
 * base * 2^attempt (capped). The randomness stops many failed jobs retrying in
 * lockstep and hammering a marketplace that is already struggling.
 * @param {number} attempt 1-based attempt number that just failed
 * @param {{baseMs?: number, capMs?: number, random?: () => number}} [opts]
 */
function backoffMs(attempt, { baseMs = 2_000, capMs = 5 * 60_000, random = Math.random } = {}) {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { backoffMs, sleep };
