'use strict';
// Load the demo catalogue: channels, products, stock and channel listings.
// Safe to re-run: existing rows are left alone (ON CONFLICT DO NOTHING).
const config = require('../src/config');
const { createPool, withTransaction } = require('../src/db/pool');
const { migrate } = require('../src/db/migrate');
const { seed } = require('../seed/seed');

(async () => {
  const pool = createPool(config.databaseUrl);
  await migrate(pool);
  const counts = await withTransaction(pool, (db) => seed(db));
  console.log('seeded', counts);
  await pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
