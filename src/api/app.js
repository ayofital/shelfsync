'use strict';
const path = require('node:path');
const express = require('express');
const { ZodError } = require('zod');
const { HttpError } = require('../lib/errors');
const log = require('../lib/logger');

const products = require('./routes/products');
const orders = require('./routes/orders');
const conflicts = require('./routes/conflicts');
const sync = require('./routes/sync');
const reports = require('./routes/reports');
const webhooks = require('./routes/webhooks');

/** Wrap async handlers so thrown errors reach the error middleware. */
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createApp(deps) {
  const app = express();
  app.disable('x-powered-by');

  // Webhooks need the raw body for signature checks, so they are mounted
  // before the JSON parser.
  app.use('/webhooks', webhooks(deps, wrap));

  app.use(express.json({ limit: '1mb' }));

  app.get('/health', wrap(async (_req, res) => {
    await deps.pool.query('SELECT 1');
    res.json({ ok: true });
  }));

  app.use('/api/products', products(deps, wrap));
  app.use('/api/inventory', products.inventoryRouter(deps, wrap));
  app.use('/api/orders', orders(deps, wrap));
  app.use('/api/conflicts', conflicts(deps, wrap));
  app.use('/api', sync(deps, wrap));
  app.use('/api/reports', reports(deps, wrap));

  app.use(express.static(path.join(__dirname, '..', '..', 'public')));

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err instanceof ZodError) {
      return res.status(400).json({ error: 'validation_failed', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, details: err.details });
    log.error('unhandled', { err, message: err.message });
    return res.status(500).json({ error: 'internal_error' });
  });

  return app;
}

module.exports = { createApp };
