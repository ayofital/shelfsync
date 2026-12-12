'use strict';
/** "19.99" -> 1999. Works on strings to avoid floating point surprises. */
function toCents(amount) {
  if (amount === undefined || amount === null || amount === '') return 0;
  const [whole, frac = ''] = String(amount).trim().split('.');
  const sign = whole.startsWith('-') ? -1 : 1;
  const cents = Math.abs(parseInt(whole, 10) || 0) * 100 + parseInt((frac + '00').slice(0, 2), 10);
  return sign * cents;
}
const fromCents = (c) => (c / 100).toFixed(2);
module.exports = { toCents, fromCents };
