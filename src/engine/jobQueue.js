'use strict';
// A durable job queue on top of PostgreSQL.
// Why not Redis/BullMQ? One less moving part: jobs are written in the same
// transaction as the stock change that caused them (the "transactional outbox"
// idea), so a crash can never leave a stock change without its push.
const { RetryableError } = require('../lib/errors');
const { backoffMs } = require('../lib/backoff');
const log = require('../lib/logger');

async function enqueue(db, { type, payload = {}, dedupeKey = null, runAt = null, maxAttempts = 6 }) {
  const { rows } = await db.query(
    `INSERT INTO jobs (type, payload, dedupe_key, run_at, max_attempts)
     VALUES ($1, $2, $3, COALESCE($4, now()), $5)
     ON CONFLICT (dedupe_key) WHERE status = 'pending' DO NOTHING
     RETURNING id`,
    [type, payload, dedupeKey, runAt, maxAttempts],
  );
  return rows[0]?.id ?? null;
}

/**
 * Claim up to `limit` due jobs. FOR UPDATE SKIP LOCKED lets many workers pull
 * from the same table at once: each skips rows another worker already holds.
 */
async function claim(pool, workerId, limit = 10) {
  const { rows } = await pool.query(
    `UPDATE jobs SET status = 'running', locked_at = now(), locked_by = $1,
                     attempts = attempts + 1, updated_at = now()
      WHERE id IN (
        SELECT id FROM jobs
         WHERE status = 'pending' AND run_at <= now()
         ORDER BY run_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [workerId, limit],
  );
  return rows;
}

async function complete(pool, job) {
  await pool.query(`UPDATE jobs SET status = 'done', locked_at = NULL, updated_at = now() WHERE id = $1`, [job.id]);
}

/**
 * Retryable errors go back to "pending" with a growing delay; permanent errors,
 * or too many attempts, go to "dead" (a dead-letter state someone can inspect
 * and replay from the API).
 */
async function fail(pool, job, err) {
  const retryable = err instanceof RetryableError;
  if (retryable && job.attempts < job.max_attempts) {
    const delay = Math.max(err.retryAfterMs || 0, backoffMs(job.attempts));
    const res = await pool.query(
      `UPDATE jobs SET status = 'pending', locked_at = NULL, last_error = $2,
                       run_at = now() + ($3 || ' milliseconds')::interval, updated_at = now()
        WHERE id = $1`,
      [job.id, err.message, String(delay)],
    ).catch((e) => e);
    // A newer pending job with the same dedupe key may exist; then this one is redundant.
    if (res instanceof Error) {
      if (res.code !== '23505') throw res;
      await pool.query(`UPDATE jobs SET status = 'done', last_error = 'superseded', locked_at = NULL WHERE id = $1`, [job.id]);
    }
    return 'retry';
  }
  await pool.query(
    `UPDATE jobs SET status = 'dead', locked_at = NULL, last_error = $2, updated_at = now() WHERE id = $1`,
    [job.id, err.message],
  );
  return 'dead';
}

/** Put jobs back if a worker died mid-job (crash, deploy). */
async function recoverStale(pool, olderThanMs = 5 * 60_000) {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status = 'pending', locked_at = NULL, updated_at = now()
      WHERE status = 'running' AND locked_at < now() - ($1 || ' milliseconds')::interval
        AND NOT EXISTS (SELECT 1 FROM jobs j2 WHERE j2.dedupe_key = jobs.dedupe_key AND j2.status = 'pending')`,
    [String(olderThanMs)],
  );
  return rowCount;
}

/** Re-queue a dead job (from the API). */
async function replay(pool, jobId) {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET status = 'pending', attempts = 0, run_at = now(), last_error = NULL, updated_at = now()
      WHERE id = $1 AND status = 'dead'`,
    [jobId],
  );
  return rowCount === 1;
}

/** Claim and run one batch. Returns counts, handy for tests. */
async function workOnce(pool, handlers, { workerId = `worker-${process.pid}`, limit = 10 } = {}) {
  const jobs = await claim(pool, workerId, limit);
  const stats = { claimed: jobs.length, done: 0, retried: 0, dead: 0 };
  for (const job of jobs) {
    const handler = handlers[job.type];
    try {
      if (!handler) throw new Error(`no handler for job type ${job.type}`);
      await handler(job.payload, job);
      await complete(pool, job);
      stats.done++;
    } catch (err) {
      const outcome = await fail(pool, job, err);
      stats[outcome === 'retry' ? 'retried' : 'dead']++;
      log.warn('job failed', { jobId: job.id, type: job.type, attempt: job.attempts, outcome, error: err.message });
    }
  }
  return stats;
}

module.exports = { enqueue, claim, complete, fail, recoverStale, replay, workOnce };
