'use strict';
// A small interval scheduler that is safe to run on several app instances.
// Each tick takes a PostgreSQL advisory lock named after the task; if another
// instance holds it, this instance just skips the tick. No Redis, no cron daemon.
const log = require('../lib/logger');

class Scheduler {
  constructor(pool) {
    this.pool = pool;
    this.tasks = [];
    this.timers = [];
    this.running = new Set();
  }

  add(name, everyMs, fn) {
    this.tasks.push({ name, everyMs, fn });
    return this;
  }

  async runTask(task) {
    if (this.running.has(task.name)) return; // previous tick still going
    this.running.add(task.name);
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS got', [`task:${task.name}`]);
      if (!rows[0].got) return;
      try {
        await task.fn();
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`task:${task.name}`]);
      }
    } catch (err) {
      log.warn('scheduled task failed', { task: task.name, error: err.message });
    } finally {
      client.release();
      this.running.delete(task.name);
    }
  }

  start() {
    for (const task of this.tasks) {
      this.timers.push(setInterval(() => this.runTask(task), task.everyMs));
      setImmediate(() => this.runTask(task));
    }
    log.info('scheduler started', { tasks: this.tasks.map((t) => `${t.name}@${t.everyMs}ms`) });
  }

  async stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
    // let in-flight tasks finish
    while (this.running.size) await new Promise((r) => setTimeout(r, 50));
  }
}

module.exports = { Scheduler };
