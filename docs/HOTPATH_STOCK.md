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

Note: the real storefront checkout (`POST /api/v1/checkout`) uses its own Lua reservation in
core-api (`stock:<tenant>:<seller>:<sku>`), which was already atomic. hotpath-go is a separate path
(`hotpath:stock:<tenant>:<offer>`); the two stock key spaces are not shared yet.

## Tests

- `REDIS_ADDR=localhost:6379 go test -race ./...` in `services/hotpath-go`: 200 goroutines race for
  10 units; exactly 10 must succeed and 0 remain. Skipped without `REDIS_ADDR`.
- `loadtest/oversell-gate.js` (k6): the same race over HTTP. Exits non-zero unless exactly `STOCK`
  reservations succeed, every other answer is `INSUFFICIENT_STOCK`, and stock never goes negative.
