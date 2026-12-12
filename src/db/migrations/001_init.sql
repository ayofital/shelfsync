-- 001_init.sql
-- Core catalogue, stock and channel mapping.
-- Stock lives in exactly one place (inventory). Channels only ever receive a
-- computed "available to sell" number pushed out by the sync engine.

CREATE TABLE products (
  id            SERIAL PRIMARY KEY,
  sku           TEXT NOT NULL UNIQUE,
  title         TEXT NOT NULL,
  price_cents   INTEGER NOT NULL CHECK (price_cents >= 0),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per product. "reserved" = units promised to orders that have not
-- shipped yet. available_to_sell = on_hand - reserved - safety_buffer.
CREATE TABLE inventory (
  product_id     INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  on_hand        INTEGER NOT NULL DEFAULT 0 CHECK (on_hand >= 0),
  reserved       INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  safety_buffer  INTEGER NOT NULL DEFAULT 0 CHECK (safety_buffer >= 0),
  version        INTEGER NOT NULL DEFAULT 1,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (reserved <= on_hand)
);

-- Append-only audit trail: every stock change says why it happened.
CREATE TABLE inventory_movements (
  id              BIGSERIAL PRIMARY KEY,
  product_id      INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  delta_on_hand   INTEGER NOT NULL DEFAULT 0,
  delta_reserved  INTEGER NOT NULL DEFAULT 0,
  reason          TEXT NOT NULL,          -- order_reserved | order_shipped | order_cancelled | manual_adjustment | ...
  ref_type        TEXT,                   -- order | conflict | api
  ref_id          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX inventory_movements_product_idx ON inventory_movements (product_id, created_at DESC);

CREATE TABLE channels (
  code         TEXT PRIMARY KEY,          -- amazon | walmart | shopify
  name         TEXT NOT NULL,
  ingest_mode  TEXT NOT NULL CHECK (ingest_mode IN ('poll', 'webhook')),
  enabled      BOOLEAN NOT NULL DEFAULT true
);

-- How one of our products is known on a channel. external_ref holds the
-- channel-specific identifiers (ASIN, Walmart item id, Shopify inventory item gid...).
CREATE TABLE channel_listings (
  id               SERIAL PRIMARY KEY,
  product_id       INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  channel          TEXT NOT NULL REFERENCES channels(code),
  channel_sku      TEXT NOT NULL,
  external_ref     JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_pushed_qty  INTEGER,
  last_pushed_at   TIMESTAMPTZ,
  UNIQUE (channel, channel_sku),
  UNIQUE (channel, product_id)
);
