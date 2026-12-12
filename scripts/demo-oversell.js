'use strict';
// Reproduce an oversell on purpose, against a running system (npm run dev):
//   1. give HP-VASE-SAND 3 free units (buffer 1, so every channel shows 2)
//   2. sell 2 on Amazon and 2 on Walmart "at the same time", before any sync
//   3. sync, and show the conflict ShelfSync raised
const API = process.env.API_URL || 'http://localhost:3000';
const MOCK = process.env.MOCK_BASE_URL || 'http://localhost:4010';

async function call(base, method, path, body) {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json)}`);
  return json;
}

(async () => {
  const p = (await call(API, 'GET', '/api/products/HP-VASE-SAND')).data;
  await call(API, 'PATCH', '/api/inventory/HP-VASE-SAND', { onHand: p.reserved + 3, safetyBuffer: 1, reason: 'demo_reset' });
  await call(API, 'POST', '/api/sync/run');
  const state = await call(MOCK, 'GET', '/_admin/state');
  console.log('Each channel now shows:', state.listings.amazon['HP-VASE-SAND'], '(Amazon)', state.listings.walmart['WM-VASE-SAND'], '(Walmart)');

  await call(MOCK, 'POST', '/_admin/orders', { channel: 'amazon', channelSku: 'HP-VASE-SAND', quantity: 2 });
  await call(MOCK, 'POST', '/_admin/orders', { channel: 'walmart', channelSku: 'WM-VASE-SAND', quantity: 2 });
  console.log('Sold 2 on Amazon and 2 on Walmart before ShelfSync heard about either. That is 4 against 3 real units.');

  await call(API, 'POST', '/api/sync/run');
  const conflicts = (await call(API, 'GET', '/api/conflicts')).data.filter((c) => c.sku === 'HP-VASE-SAND');
  const after = (await call(API, 'GET', '/api/products/HP-VASE-SAND')).data;
  console.log(`Reserved ${after.reserved} of ${after.on_hand}. Channels now show ${after.available_to_sell}.`);
  for (const c of conflicts) {
    console.log(`Conflict #${c.id}: ${c.channel} order ${c.external_order_id} wants ${c.details.requested}, ${c.details.free} free.`);
  }
  console.log(`Open ${API} to resolve it, or: curl -X POST ${API}/api/conflicts/${conflicts[0]?.id}/resolve -H 'content-type: application/json' -d '{"action":"cancel_order"}'`);
})().catch((e) => { console.error(e.message); process.exit(1); });
