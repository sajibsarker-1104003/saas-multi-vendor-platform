# Payments & Webhooks (Phase 1 – Step 1)

## Flow
1. `POST /api/v1/checkout` creates the order, then the tenant's adapter creates a real
   Stripe PaymentIntent or SSLCommerz session. `tenant_id` + `order_group_id` travel with it
   (Stripe `metadata`, SSLCommerz `value_a` / `value_b`).
2. The provider calls `POST /api/v1/webhooks/stripe` or `/api/v1/webhooks/sslcommerz`.
   This route is public (no JWT, no tenant header).
3. The adapter authenticates the request first: Stripe signature over the raw body, or the
   SSLCommerz IPN hash plus the validation API. Only then is the tenant read from that verified data.
4. In one tenant-scoped transaction: dedupe (`payment_webhook_events`), then confirm, fail,
   or refund the order and post the ledger.

| Situation | HTTP | Result |
|---|---|---|
| Bad / missing signature | 400 | nothing changes |
| No tenant/order metadata, unknown event type | 200 | `IGNORED` (provider stops retrying) |
| Same event again | 200 | `DUPLICATE`, applied once |
| Paid amount ≠ order total | 200 | `AMOUNT_MISMATCH`, outbox event for finance review |
| Payment after order was cancelled | 200 | `LATE_PAYMENT_REVIEW` |
| Partial refund | 200 | `PARTIAL_REFUND_REVIEW` (no automatic ledger change) |

## Local testing
```bash
stripe listen --forward-to localhost:4000/api/v1/webhooks/stripe --events payment_intent.succeeded,payment_intent.payment_failed,charge.refunded
```
Put the printed `whsec_...` into `STRIPE_WEBHOOK_SECRET` and restart the API.

SSLCommerz IPN needs a public URL (`PUBLIC_API_URL`), e.g. a tunnel to `localhost:4000`.

## Dev simulator (no gateway)
`POST /api/v1/dev/payments/simulate` with `x-tenant-id` and
`{ "provider": "stripe", "orderGroupId": "...", "eventType": "payment.succeeded" }`.
Used by the web console and `scripts/smoke-e2e.sh`. Returns 404 when `NODE_ENV=production`.

## Database
Migration `003_payment_webhook_events.sql`. Demo sellers live in `packages/database/seeds/dev_seed.sql`.

## Commission and stock (migration 004)

**Commission.** At checkout each sub-order copies its seller's `sellers.commission_bps` into
`sub_orders.commission_bps` and stores `commission_minor` / `seller_net_minor`. Confirmation posts
exactly those amounts to the ledger and a refund reverses exactly those amounts, so changing a
seller's rate later never changes what an existing order owes. Pre-004 rows were backfilled at 10%,
the rate they were booked with.

**Stock.** Checkout reserves stock in hotpath-go (see HOTPATH_STOCK.md) and writes one `order_items` row per line
(`stock_status = RESERVED`). Then:

| What happens                          | order status | order_items  | stock (hotpath-go) |
|---------------------------------------|--------------|--------------|--------------------|
| verified payment succeeded            | CONFIRMED    | COMMITTED    | stays sold         |
| payment failed / cancelled            | FAILED / CANCELLED | RELEASED | given back       |
| gateway error while creating payment  | FAILED (API answers 502) | RELEASED | given back |
| full refund                           | CANCELLED    | unchanged    | not restocked (goods may have shipped) |

Only `RESERVED` rows change, so repeated events never release stock twice. hotpath-go is called after
the DB commit: a crash in between under-counts stock (safe) instead of overselling.

Not handled yet: orders abandoned in `PENDING` keep their reservation until a sweeper or the
Temporal checkout workflow (Step 4) expires them.

`POST /api/v1/checkout/:id/confirm` was removed: it confirmed orders without any payment.

## Unpaid checkouts expire

`ReservationSweeperService` runs inside the API every `ORDER_EXPIRY_SWEEP_SECONDS` (default 60).
A `PENDING` order older than `PENDING_ORDER_TTL_MINUTES` (default 30) is set to `CANCELLED`, an
`ORDER_CANCELLED` outbox event with reason `RESERVATION_EXPIRED` is written, and its `order_items`
are `RELEASED` (stock back in hotpath-go). Rows are locked with `FOR UPDATE SKIP LOCKED`, so several API
replicas, or a sweeper racing a webhook, never process the same order twice. A payment that arrives
after expiry is not auto-confirmed: the webhook raises `LATE_PAYMENT_REVIEW` for finance.

Quick local test: set `PENDING_ORDER_TTL_MINUTES=1` and `ORDER_EXPIRY_SWEEP_SECONDS=10`, restart the
API, create a checkout and don't pay; about a minute later the order is `CANCELLED`.
