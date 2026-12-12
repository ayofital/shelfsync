'use strict';
const config = require('../src/config');
const { createPool } = require('../src/db/pool');
const { migrate } = require('../src/db/migrate');

(async () => {
  const pool = createPool(config.databaseUrl);
  const applied = await migrate(pool, { log: console.log });
  console.log(applied.length ? `applied ${applied.length} migration(s)` : 'database is up to date');
  await pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
