'use strict';
const { Router } = require('express');
const { z } = require('zod');
const { replay } = require('../../engine/jobQueue');
const { HttpError } = require('../../lib/errors');

module.exports = function sync({ pool, engine }, wrap) {
  const r = Router();

  // Run a poll of every channel right now, then push the resulting stock changes.
  r.post('/sync/run', wrap(async (_req, res) => {
    const polled = await engine.pollAll();
    const jobs = await engine.drain();
    res.json({ data: { polled, jobs } });
  }));

  r.post('/sync/reconcile', wrap(async (_req, res) => {
    const reconciled = await engine.reconcileAll();
    const jobs = await engine.drain();
    res.json({ data: { reconciled, jobs } });
  }));

  r.get('/sync/status', wrap(async (_req, res) => {
    const channels = await pool.query(
      `SELECT c.code, c.name, c.ingest_mode, c.enabled,
              sc.high_watermark, sc.last_success_at, sc.last_run_at, sc.last_error,
              (SELECT row_to_json(x) FROM (
                 SELECT kind, started_at, ok, stats, error FROM sync_runs sr
                  WHERE sr.channel = c.code ORDER BY started_at DESC LIMIT 1) x) AS last_run
         FROM channels c LEFT JOIN sync_cursors sc ON sc.channel = c.code
        ORDER BY c.code`,
    );
    const jobs = await pool.query(`SELECT status, count(*)::int AS n FROM jobs GROUP BY status`);
    res.json({ data: { channels: channels.rows, jobs: Object.fromEntries(jobs.rows.map((j) => [j.status, j.n])) } });
  }));

  r.get('/jobs', wrap(async (req, res) => {
    const status = z.enum(['pending', 'running', 'done', 'dead']).optional().parse(req.query.status);
    const { rows } = await pool.query(
      `SELECT id, type, payload, status, attempts, max_attempts, run_at, last_error, created_at, updated_at
         FROM jobs WHERE ($1::text IS NULL OR status = $1) ORDER BY id DESC LIMIT 100`,
      [status ?? null],
    );
    res.json({ data: rows });
  }));

  r.post('/jobs/:id/replay', wrap(async (req, res) => {
    const id = z.coerce.number().int().parse(req.params.id);
    if (!(await replay(pool, id))) throw new HttpError(409, 'only dead jobs can be replayed');
    res.json({ data: { id, status: 'pending' } });
  }));

  return r;
};
