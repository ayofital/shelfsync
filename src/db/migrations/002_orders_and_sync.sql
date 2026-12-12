-- 002_orders_and_sync.sql
-- Orders, conflicts, the job queue and sync bookkeeping.

CREATE TABLE orders (
  id                 BIGSERIAL PRIMARY KEY,
  channel            TEXT NOT NULL REFERENCES channels(code),
  external_order_id  TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('reserved', 'needs_review', 'shipped', 'cancelled')),
  currency           TEXT NOT NULL DEFAULT 'USD',
  total_cents        INTEGER NOT NULL DEFAULT 0,
  ordered_at         TIMESTAMPTZ NOT NULL,
  ingested_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw                JSONB,
  -- The idempotency guarantee for ingestion: the same marketplace order can
  -- arrive via webhook, polling and a retry, and still only exist once.
  UNIQUE (channel, external_order_id)
);
CREATE INDEX orders_status_idx ON orders (status);
CREATE INDEX orders_ordered_at_idx ON orders (ordered_at DESC);

CREATE TABLE order_lines (
  id                BIGSERIAL PRIMARY KEY,
  order_id          BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id        INTEGER REFERENCES products(id),   -- NULL when the channel SKU is unknown
  external_line_id  TEXT,
  channel_sku       TEXT NOT NULL,
  quantity          INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents  INTEGER NOT NULL DEFAULT 0,
  reserved          BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX order_lines_order_idx ON order_lines (order_id);
CREATE INDEX order_lines_product_idx ON order_lines (product_id);

CREATE TABLE conflicts (
  id           BIGSERIAL PRIMARY KEY,
  type         TEXT NOT NULL CHECK (type IN ('oversell', 'unknown_sku', 'drift')),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  order_id     BIGINT REFERENCES orders(id) ON DELETE CASCADE,
  product_id   INTEGER REFERENCES products(id),
  details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  resolution   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at  TIMESTAMPTZ
);
CREATE INDEX conflicts_open_idx ON conflicts (status) WHERE status = 'open';

-- A small durable job queue. Workers claim jobs with FOR UPDATE SKIP LOCKED,
-- so several workers (or several app instances) never run the same job twice.
CREATE TABLE jobs (
  id            BIGSERIAL PRIMARY KEY,
  type          TEXT NOT NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key    TEXT,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'dead')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 6,
  run_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at     TIMESTAMPTZ,
  locked_by     TEXT,
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Coalescing: at most one *pending* job per dedupe key. Ten stock changes in
-- a second become one push, and the push reads the latest stock when it runs.
CREATE UNIQUE INDEX jobs_pending_dedupe_idx ON jobs (dedupe_key) WHERE status = 'pending';
CREATE INDEX jobs_claim_idx ON jobs (run_at) WHERE status = 'pending';

-- Where each polled channel got up to.
CREATE TABLE sync_cursors (
  channel          TEXT PRIMARY KEY REFERENCES channels(code),
  high_watermark   TIMESTAMPTZ,
  cursor           TEXT,
  last_success_at  TIMESTAMPTZ,
  last_error       TEXT,
  last_run_at      TIMESTAMPTZ
);

-- One row per sync run, for the dashboard and for debugging.
CREATE TABLE sync_runs (
  id           BIGSERIAL PRIMARY KEY,
  channel      TEXT NOT NULL,
  kind         TEXT NOT NULL,             -- poll_orders | reconcile
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ,
  ok           BOOLEAN,
  stats        JSONB NOT NULL DEFAULT '{}'::jsonb,
  error        TEXT
);
CREATE INDEX sync_runs_recent_idx ON sync_runs (channel, started_at DESC);

-- Webhook de-duplication: marketplaces deliver "at least once".
CREATE TABLE webhook_events (
  id                 BIGSERIAL PRIMARY KEY,
  channel            TEXT NOT NULL,
  external_event_id  TEXT NOT NULL,
  topic              TEXT NOT NULL,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at       TIMESTAMPTZ,
  UNIQUE (channel, external_event_id)
);
