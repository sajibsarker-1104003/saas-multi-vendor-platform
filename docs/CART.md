# Cart (Phase 1, migration 009)

All routes: `x-tenant-id` (or the store's domain) as usual. Login is optional.

- **Logged-in buyer** (Bearer token): one open cart per buyer per store, found by the login.
- **Guest**: the first `PUT /api/v1/cart/items` creates a cart and returns `cartToken` **once**.
  Keep it (e.g. localStorage) and send it as `x-cart-token`. Only sha256(token) is stored.

| | |
| --- | --- |
| `GET /api/v1/cart` | the cart with today's prices and problems (empty view if none) |
| `PUT /api/v1/cart/items` | `{sellerId, sku, qty}` sets the line (1-99); `qty: 0` removes it |
| `POST /api/v1/cart/accept-prices` | buyer agrees to current prices (clears PRICE_CHANGED) |
| `POST /api/v1/cart/merge` | logged in + old guest `x-cart-token`: guest items move into your cart, quantities add up (max 99) |
| `POST /api/v1/cart/checkout` | `Idempotency-Key` header, body `{customerEmail}` (a logged-in buyer's email is used if omitted) |

## What the cart view tells the buyer

Each line has `unitPriceMinor` (now), `seenPriceMinor` (what they agreed to), `inStock`,
`maxQtyAvailable` and `problems`:

- `PRICE_CHANGED`: the seller changed the price since it was added. Checkout answers 409 until the
  buyer calls `accept-prices`. A buyer is never charged a price they did not agree to.
- `OUT_OF_STOCK` / `NOT_ENOUGH_STOCK`: lower the quantity or remove the line.
- `UNAVAILABLE`: offer switched off, product archived or seller no longer verified.

`canCheckout` is true only when no line has a problem. Stock is NOT reserved by the cart, only at
checkout: two buyers can have the last unit in their carts; the first to check out gets it.

## Checkout from the cart

The cart is locked (`CHECKING_OUT`) while the order is placed, so two tabs cannot order it twice.
- Success: cart `CHECKED_OUT` (linked to the order); the next add starts a new cart.
- Failure (price changed, out of stock, payment provider down): the cart is unlocked, unchanged.
  Retry with a **new** `Idempotency-Key`. Reusing a key that already placed an order now gives 409
  (it used to be a 500).
- A lock left by a crash expires after 2 minutes.

## Not built yet

- Expiring old guest carts (they stay in the table).
- A cart page in apps/web.
