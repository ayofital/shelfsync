# ShelfSync

**One stock count, many marketplaces.** ShelfSync keeps inventory and orders in step across Amazon, Walmart and Shopify, so a seller who lists the same product in three places doesn't sell stock they don't have.

It runs fully offline: a bundled mock server imitates the parts of the Amazon Selling Partner API, Walmart Marketplace API and Shopify Admin API it uses (same paths, auth handshakes and JSON shapes, trimmed to the fields that matter). No seller accounts are needed to run it, and it has not been connected to the real APIs yet. See [Swapping in the real APIs](#swapping-in-the-real-apis).

Built with Node.js, Express and PostgreSQL. Plain JavaScript, no build step.

---

## The problem

A small brand sells a candle on Amazon, Walmart and its own Shopify store. It has 6 in the warehouse. Each marketplace keeps its own stock number, so when two of them sell the last unit within the same minute, someone gets an order that can't be filled. Marketplaces penalise that (cancellation rate, account health), and doing the sums by hand doesn't scale.

ShelfSync makes one database the source of truth, pulls every order in, reserves stock as it arrives, and pushes the new "available" number back out to every channel.

## What it does

- **Order ingestion from three channels.** Amazon and Walmart are polled on a schedule. Shopify pushes orders by webhook, with a polling backfill in case a webhook is lost.
- **Idempotent by design.** The same order arriving twice (webhook + poll, a retry, an overlapping poll window) is stored once and reserves stock once. Enforced by a database unique key, not by application checks.
- **Oversell detection and resolution.** Stock rows are locked while an order is decided, so 20 simultaneous orders for 6 units reserve exactly 6. The rest become conflicts, every channel is set to 0 immediately, and the seller resolves each one with a click: cancel it on the marketplace, or reserve it after a restock.
- **Safety buffer.** Advertise a few units fewer than you have, to absorb orders that land between syncs. The buffer limits what is advertised, never what can be reserved for a real order.
- **Durable job queue in PostgreSQL.** Stock pushes are written in the same transaction as the stock change, coalesced (ten quick changes become one push), retried with exponential backoff and jitter, and moved to a dead-letter state after too many failures, where they can be replayed.
- **Reconciliation.** On a schedule, read what each channel is actually showing and re-push anything that drifted (for example, someone edited stock by hand in Seller Central).
- **Safe on several instances.** Scheduled tasks take PostgreSQL advisory locks; workers claim jobs with `FOR UPDATE SKIP LOCKED`.
- **REST API, reports and a dashboard.** Sales by channel, day or SKU; low-stock report; a single-page dashboard with stock, channel health, conflicts and recent orders.
- **39 automated tests** against a real PostgreSQL and the mock marketplaces, including concurrency and a 50% failure-rate chaos test.

## Architecture

```mermaid
flowchart LR
  subgraph Marketplaces["Marketplaces (mocked locally)"]
    AMZ["Amazon SP-API"]
    WMT["Walmart Marketplace API"]
    SHP["Shopify Admin API"]
  end

  subgraph ShelfSync
    direction TB
    API["REST API + dashboard<br/>(Express)"]
    WH["Webhook receiver<br/>HMAC check + dedupe"]
    SCH["Scheduler<br/>(advisory locks)"]
    POLL["Poller<br/>cursor + overlap window"]
    ING["Order ingestion<br/>idempotent, row-locked"]
    Q[("Job queue<br/>(jobs table)")]
    WRK["Worker<br/>SKIP LOCKED, backoff, dead letter"]
    REC["Reconciler"]
    ADP["Adapters<br/>one interface, one per channel"]
  end

  DB[("PostgreSQL<br/>inventory, orders,<br/>conflicts, jobs")]

  SHP -- "orders/create webhook" --> WH --> ING
  SCH --> POLL --> ADP
  SCH --> REC --> ADP
  ADP -- "fetch orders" --> POLL --> ING
  ING -- "reserve stock +<br/>enqueue pushes (same tx)" --> DB
  DB --- Q
  WRK -- "claim" --> Q
  WRK -- "set quantity" --> ADP
  ADP <--> AMZ & WMT & SHP
  API --> DB
```

### What happens when something sells

```mermaid
sequenceDiagram
  participant W as Walmart
  participant P as Poller
  participant DB as PostgreSQL
  participant J as Worker
  participant A as Amazon / Shopify / Walmart

  P->>W: GET /v3/orders?lastModifiedStartDate=(watermark - overlap)
  W-->>P: orders (new and already seen)
  loop each order, oldest first
    P->>DB: INSERT order ON CONFLICT DO NOTHING
    alt new order
      P->>DB: SELECT inventory ... FOR UPDATE (in product order)
      alt enough free stock
        P->>DB: reserved += qty, movement row, enqueue push per listing
      else not enough
        P->>DB: order needs_review, oversell conflict, enqueue pushes (shows 0)
      end
    else already seen
      P->>DB: apply cancel / ship if status changed, else nothing
    end
  end
  J->>DB: claim pending push (FOR UPDATE SKIP LOCKED)
  J->>DB: read latest stock under a per-listing lock
  J->>A: set available quantity (absolute number, safe to repeat)
```

## Quick start

### With Docker

```bash
docker compose up --build
```

- Dashboard: http://localhost:3000
- Mock marketplace state: http://localhost:4010/_admin/state

The mock creates a random order every 8 seconds and fails 5% of calls on purpose, so you can watch retries happen.

### Without Docker

Needs Node.js 20+ and a local PostgreSQL 14+.

```bash
npm install
createdb shelfsync                  # or: psql -c 'create database shelfsync'
npm run seed                        # runs migrations, loads the demo catalogue
npm run dev                         # mock marketplaces (4010) + ShelfSync (3000)
```

Set `DATABASE_URL` if your Postgres isn't `postgres://postgres:postgres@localhost:5432/shelfsync`. All settings are listed in [.env.example](.env.example).

### Run the tests

```bash
npm test
```

Each test file creates its own throwaway database (named `shelfsync_test_*`) on the server in `TEST_DATABASE_URL` (default `postgres://postgres:postgres@localhost:5432/postgres`) and drops it afterwards. Tests start the mock marketplaces and the API on random ports.

## Things to try

**Cause an oversell on purpose** (with `npm run dev` running):

```bash
npm run demo:oversell
```

It gives one product 3 free units (each channel shows 2 because of the buffer), sells 2 on Amazon and 2 on Walmart before ShelfSync hears about either, then syncs. You'll see one order reserved, one conflict raised, and every channel set to 0. Resolve it from the dashboard.

**Make the marketplaces unreliable:**

```bash
curl -X POST localhost:4010/_admin/chaos -H 'content-type: application/json' -d '{"failRate":0.5}'
```

Half of all marketplace calls now return 429 or 500. Watch `GET /api/jobs` fill with retries and then drain.

**Simulate drift** (someone edits stock by hand on Walmart):

```bash
curl -X POST localhost:4010/_admin/listings/walmart/WM-MUG-OAT -H 'content-type: application/json' -d '{"quantity":999}'
curl -X POST localhost:3000/api/sync/reconcile
```

## API

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/health` | Liveness and database check |
| GET | `/api/products` | Every product with stock, available-to-sell and the last number pushed to each channel |
| GET | `/api/products/:sku` | One product plus its last 50 stock movements |
| PATCH | `/api/inventory/:sku` | `{ "onHand": 40 }`, `{ "delta": -2, "reason": "damaged" }` or `{ "safetyBuffer": 2 }` |
| GET | `/api/orders?status=&channel=&limit=&offset=` | Orders, newest first |
| GET | `/api/orders/:id` | One order with its lines |
| POST | `/api/orders/:id/ship` | Mark a reserved order shipped |
| GET | `/api/conflicts?status=open\|resolved\|all` | Oversells and unknown SKUs |
| POST | `/api/conflicts/:id/resolve` | `{ "action": "cancel_order" \| "reserve_now" \| "dismiss" }` |
| POST | `/api/sync/run` | Poll every channel now and push the results |
| POST | `/api/sync/reconcile` | Compare every listing with what the channel shows, fix drift |
| GET | `/api/sync/status` | Per-channel cursor, last run, last error; job counts |
| GET | `/api/jobs?status=` | Recent jobs |
| POST | `/api/jobs/:id/replay` | Re-queue a dead job |
| GET | `/api/reports/sales?groupBy=channel\|day\|sku&from=&to=` | Orders, units and revenue |
| GET | `/api/reports/low-stock?threshold=` | Products at or below a threshold |
| GET | `/api/reports/summary` | Dashboard KPIs |
| POST | `/webhooks/shopify` | Shopify order webhooks (HMAC-verified) |

Validation errors return `400` with the failing fields; business rule violations (for example, counting stock below what's already reserved) return `409`.

## Data model

| Table | Purpose |
| --- | --- |
| `products`, `inventory` | Catalogue and the single source of truth for stock: `on_hand`, `reserved`, `safety_buffer`, `version` |
| `inventory_movements` | Append-only audit trail: every change and why |
| `channels`, `channel_listings` | Which channels exist and how each product is known on each (channel SKU, ASIN, Shopify inventory item id), plus the last quantity pushed |
| `orders`, `order_lines` | Ingested orders, unique on `(channel, external_order_id)` |
| `conflicts` | Oversells and unmapped SKUs waiting for a decision |
| `jobs` | The queue. A partial unique index allows only one *pending* job per `dedupe_key` |
| `sync_cursors`, `sync_runs` | Polling high-watermarks and a log of every run |
| `webhook_events` | Webhook ids already processed |

Migrations are plain SQL in [`src/db/migrations`](src/db/migrations), applied in order by a small runner that records them in `schema_migrations` and takes an advisory lock so two instances can't migrate at once.

## Project layout

```
src/
  adapters/        ChannelAdapter interface + amazon.js, walmart.js, shopify.js
  engine/          ingest.js (orders), inventory.js, push.js, poller.js,
                   reconcile.js, conflicts.js, jobQueue.js, scheduler.js
  api/             Express app and routes
  db/              pool, migration runner, SQL migrations
  lib/             http client, errors, backoff, money, logger
mock-marketplaces/ the fake Amazon, Walmart and Shopify server
seed/              demo catalogue (shared by the database seed and the mocks)
public/            dashboard (HTML, CSS, plain JS)
scripts/           migrate, seed, dev, demo-oversell
test/              node:test suites
```

## Swapping in the real APIs

The engine only talks to the `ChannelAdapter` interface (`fetchOrders`, `pushInventory`, `getListingQuantities`, `cancelOrder`). Going live is mostly configuration plus a few adapter changes. This is what I expect, based on the public documentation; I have not run it against live accounts, so details should be checked against current docs.

**Amazon (SP-API)**
- Register as a developer in Solution Provider Portal / Seller Central and create an app. Put the LWA client id, secret and the seller's refresh token in the env vars. Point `AMAZON_BASE_URL` at the regional endpoint (for example `https://sellingpartnerapi-na.amazon.com`) and `AMAZON_LWA_URL` at `https://api.amazon.com/auth/o2/token`.
- The Orders API returns buyer details only through Restricted Data Tokens; ShelfSync doesn't need them, so it avoids that.
- Respect per-operation rate limits (the Orders API allows a very low steady rate). The HTTP client already backs off on 429; at scale, add a per-operation token bucket.
- Cancelling a seller-fulfilled order goes through the Feeds API (order acknowledgement), not a direct endpoint. `cancelOrder` would submit a feed and poll its result. The mock exposes a direct endpoint to keep the demo simple.
- For many SKUs, bulk updates via the Feeds API (`JSON_LISTINGS_FEED`) beat one Listings call per SKU.

**Walmart**
- Get API keys from Walmart's Developer Portal (requires an approved seller account or solution-provider access). Point `WALMART_BASE_URL` at `https://marketplace.walmartapis.com`.
- For many SKUs, use the bulk inventory feed instead of one `PUT /v3/inventory` per SKU.
- Walmart expects new orders to be acknowledged; add an acknowledge call after successful ingestion.

**Shopify**
- Create a custom or public app, request `read_orders`, `write_inventory` (and `write_orders` for cancellations), and register `orders/create`, `orders/updated` and `orders/cancelled` webhooks pointing at `/webhooks/shopify`.
- Set `SHOPIFY_BASE_URL`, `SHOPIFY_ACCESS_TOKEN`, `SHOPIFY_WEBHOOK_SECRET` and the `SHOPIFY_LOCATION_ID` to stock from.
- The adapter already uses the GraphQL Admin API for stock (`inventorySetQuantities`) and cancellation (`orderCancel`). The backfill poll uses the REST `orders.json` endpoint, which Shopify now treats as legacy; a new public app should move that one call to GraphQL `orders(query: "updated_at:>…")`. Field names on these mutations change between API versions, so pin `SHOPIFY_API_VERSION` and check the release notes.

**Everywhere**
- Store credentials in a secrets manager, not env files.
- Webhooks need a public HTTPS URL (a tunnel such as ngrok for testing).
- Map real channel SKUs into `channel_listings` (an import from each channel's listings report is the usual first step).

## Limitations and what I'd do next

- **Not production-tested.** Everything runs against mocks that follow documented shapes. Real APIs will have edge cases the mocks don't (partial shipments, multi-location stock, Amazon FBA, bundles).
- **One warehouse.** Multi-location stock would add a location dimension to `inventory` and an allocation rule per channel.
- **No auth on the API or dashboard.** It's meant to run behind a private network; a real deployment needs at least an API key or SSO.
- **Push inside a transaction.** Each push holds a short transaction while it calls the marketplace, to keep pushes for one listing strictly ordered. Fine at this size; at high volume I'd switch to a lease column so no transaction is open during network calls.
- **Webhook processing is inline.** It is fast enough here; under heavy load I'd store the payload and let the worker ingest it.
- Next features: eBay adapter, per-channel allocation rules ("Walmart gets at most 30%"), low-stock email alerts, OpenAPI spec.

## License

MIT
