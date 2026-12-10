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
