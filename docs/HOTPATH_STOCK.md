# Hot-path stock (hotpath-go) and the oversell gate

## What changed (Step 2)

- **Atomic Lua.** `Reserve` and `Release` are each one Lua script inside Redis: check + decrement
  (+ remember the reservation) happen as one step, so no concurrent request can slip in between.
- **No invented stock.** An offer that was never stocked answers `UNKNOWN_OFFER` (it used to be
  silently created with 1000 units). Stock it first: `SET hotpath:stock:<tenant>:<offer> <qty>`.
- **Release needs a reservation id** and gives back exactly what that reservation took, once.
  Reservation keys include the tenant, so one store can't replay or release another's reservation.
- **Redis wins over Postgres.** With both `REDIS_ADDR` and `DATABASE_URL` set, the Postgres store
  used to be chosen silently. `/health` shows the backend in use: it should say `"backend":"redis"`.
- **Fail closed (core-api).** If hotpath-go is down, `/checkout/reserve` now answers
  `reserved: false, reason: HOTPATH_UNAVAILABLE`. It used to answer `reserved: true` with no stock
  check at all. `HOTPATH_FALLBACK_ENABLED` no longer exists.
- **Tenant from the middleware only (core-api).** `/checkout/reserve|release` ignore `tenantId` in
  the body.

## hotpath-go is the only stock source

core-api no longer touches stock keys in Redis. Every stock change goes through hotpath-go:

| When | core-api calls | Effect |
| --- | --- | --- |
| checkout, per order line | `POST /reserve` (reservationId = order_items.id) | stock - qty, reservation remembered 24 h |
| checkout fails / payment FAILED / CANCELLED / order expired | `POST /release` | that reservation's qty back, once |
| payment SUCCEEDED | `POST /commit` | reservation forgotten, stock stays sold |
| manual refund with restock | `POST /restock` (key `refund:<order>:<seller>:<sku>`) | qty back, once per key |

- Offer id = `<sellerId>:<sku>`, so stock keys are `hotpath:stock:<tenant>:<sellerId>:<sku>`.
  Stock an item: `redis-cli SET hotpath:stock:<tenant>:<sellerId>:<sku> 100`.
- **Fail closed.** If hotpath-go is down or slow (`HOTPATH_TIMEOUT_MS`, default 1000), checkout
  answers 503 and saves nothing. A release/commit that cannot reach hotpath is logged; the
  reservation then expires by itself after 24 h (stock comes back, possibly late).
- **Token.** Set the same `HOTPATH_TOKEN` on hotpath-go and core-api. hotpath-go answers 401
  without it. In production, keep port 8080 private (no `ports:` mapping) and use a long random token.
- **Moving from the old keys** (`stock:<tenant>:<seller>:<sku>`, used by core-api before this change):
  `node scripts/move-stock-to-hotpath.mjs` (dry run), then `--apply`. It copies stock keys with
  SET NX and recreates the reservation for every order line still `RESERVED`, so old unpaid orders
  still give their stock back when they expire or fail.

## Tests

- `REDIS_ADDR=localhost:6379 go test -race ./...` in `services/hotpath-go`: 200 goroutines race for
  10 units; exactly 10 must succeed and 0 remain. Skipped without `REDIS_ADDR`.
- `loadtest/oversell-gate.js` (k6): the same race over HTTP. Exits non-zero unless exactly `STOCK`
  reservations succeed, every other answer is `INSUFFICIENT_STOCK`, and stock never goes negative.
