# Storefront (apps/web)

| Page | What it does |
| --- | --- |
| `/` | This store's products (`?q=` searches) |
| `/products/<id>` | Product, every seller's offer (cheapest first), quantity, Add to cart |
| `/cart` | Lines, quantity / remove, problems (price changed, out of stock...), Accept new prices, Pay |
| `/checkout/success|fail|cancel` | Where the payment page sends the buyer back (accepts SSLCommerz's form POST) |
| `/order-result` | The message after payment |
| `/console` | The old test console (checkout by hand, ledger, refunds) |

The store comes from the address: `dhakamart.localhost:3000` → DhakaMart, `globalshop.localhost:3000`
→ GlobalShop, plain `localhost:3000` → DhakaMart.

**Guest cart:** the first Add to cart returns a cart token, kept in this browser (`localStorage`,
one per store). **Log in** and the guest cart is merged into the buyer's cart (quantities add up).

**Paying:** Pay locks the cart and places the order at the prices the buyer saw (a price that changed
meanwhile → the cart shows it and asks to accept). Each click carries an `Idempotency-Key`, so a retry
after a network error cannot place a second order. SSLCommerz stores (BDT) go to the SSLCommerz
payment page. The order is confirmed only by the gateway's IPN to core-api, never by the browser
coming back to `/checkout/success`.

`STOREFRONT_URL` (core-api) sets where the payment page returns to; default
`http://{slug}.localhost:3000`.

## Not done yet

- Stripe stores (USD): the order is placed, but there is no card form yet (needs Stripe.js).
- A failed / cancelled payment does not put the items back in the cart.
- Product images, categories page, order history, product pages rendered on the server (SEO).

Tested end to end in a browser (Keycloak + API in oidc mode + hotpath + a stand-in for the SSLCommerz
sandbox): browse, search, add 2 → header shows 2, seller raises the price → cart flags it and blocks
Pay until accepted, log in → guest cart merged and email filled in, Pay → payment page → back on
`/order-result` (success), order PENDING with the right total, stock taken, cart empty.
