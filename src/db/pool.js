'use strict';
const { Pool } = require('pg');

/** Create a pg pool. Kept as a factory so tests can point at their own database. */
function createPool(connectionString) {
  const pool = new Pool({ connectionString, max: 10 });
  pool.on('error', (err) => console.error('pg pool error', err.message));
  return pool;
}

/**
 * Run fn inside a transaction. Commits on success, rolls back on any throw.
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { createPool, withTransaction };
