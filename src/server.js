'use strict';
const config = require('./config');
const { createPool } = require('./db/pool');
const { migrate } = require('./db/migrate');
const { createAdapters } = require('./adapters');
const { createEngine } = require('./engine');
const { createApp } = require('./api/app');
const log = require('./lib/logger');

async function main() {
  const pool = createPool(config.databaseUrl);
  await migrate(pool, { log: (m) => log.info(m) });

  const adapters = createAdapters(config.channels);
  const engine = createEngine({ pool, adapters, config });
  const app = createApp({ pool, adapters, engine, config });

  const server = app.listen(config.port, () => log.info('ShelfSync listening', { url: `http://localhost:${config.port}` }));
  if (config.scheduler.enabled) engine.start();

  // Graceful shutdown: stop taking work, finish what's running, close the pool.
  const shutdown = async (signal) => {
    log.info('shutting down', { signal });
    server.close();
    await engine.stop();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  log.error('fatal', { message: err.message });
  process.exit(1);
});
