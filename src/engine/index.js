'use strict';
// Wires the engine together: adapters + job handlers + scheduled tasks.
const { pollChannel } = require('./poller');
const { reconcileChannel } = require('./reconcile');
const { createPushHandler } = require('./push');
const jobQueue = require('./jobQueue');
const { Scheduler } = require('./scheduler');
const log = require('../lib/logger');

function createEngine({ pool, adapters, config }) {
  const handlers = {
    push_inventory: createPushHandler(pool, adapters),
  };

  async function enabledChannels() {
    const { rows } = await pool.query('SELECT code FROM channels WHERE enabled ORDER BY code');
    return rows.map((r) => r.code).filter((c) => adapters[c]);
  }

  async function pollAll() {
    const out = {};
    for (const code of await enabledChannels()) {
      try {
        out[code] = await pollChannel(pool, adapters[code], {
          overlapMs: config.scheduler.pollOverlapMs,
          firstRunLookbackMs: config.scheduler.firstRunLookbackMs,
        });
      } catch (err) {
        out[code] = { error: err.message };
        log.warn('poll failed', { channel: code, error: err.message });
      }
    }
    return out;
  }

  async function reconcileAll() {
    const out = {};
    for (const code of await enabledChannels()) {
      try {
        out[code] = await reconcileChannel(pool, adapters[code]);
      } catch (err) {
        out[code] = { error: err.message };
      }
    }
    return out;
  }

  /** Drain the queue (bounded), used by tests and by "sync now". */
  async function drain(maxRounds = 20) {
    const total = { claimed: 0, done: 0, retried: 0, dead: 0 };
    for (let i = 0; i < maxRounds; i++) {
      const s = await jobQueue.workOnce(pool, handlers, { limit: 25 });
      for (const k of Object.keys(total)) total[k] += s[k];
      if (!s.claimed) break;
    }
    return total;
  }

  const scheduler = new Scheduler(pool)
    .add('poll_orders', config.scheduler.pollEveryMs, pollAll)
    .add('reconcile', config.scheduler.reconcileEveryMs, reconcileAll)
    .add('recover_stale_jobs', 60_000, () => jobQueue.recoverStale(pool));

  // The worker loop is not advisory-locked: SKIP LOCKED already makes it safe
  // for every instance to work the queue in parallel.
  let workerTimer = null;
  let working = false;
  function startWorker() {
    workerTimer = setInterval(async () => {
      if (working) return;
      working = true;
      try { await jobQueue.workOnce(pool, handlers, { limit: 25 }); } catch (err) { log.warn('worker', { error: err.message }); } finally { working = false; }
    }, config.scheduler.workerEveryMs);
  }

  return {
    handlers,
    pollAll,
    reconcileAll,
    drain,
    workOnce: () => jobQueue.workOnce(pool, handlers),
    start() { scheduler.start(); startWorker(); },
    async stop() {
      clearInterval(workerTimer);
      await scheduler.stop();
      while (working) await new Promise((r) => setTimeout(r, 50));
    },
  };
}

module.exports = { createEngine };
