# Catalog (Phase 1, migration 008)

- **Product** = the thing (title, description, category). Created by a KYC-verified store.
- **Offer** = one store selling a product under its own SKU, at its own price, in the store's
  currency. Several stores can offer the same product; buyers see offers cheapest first.
- **Stock** is not in Postgres: it lives in hotpath-go (`hotpath:stock:<tenant>:<sellerId>:<sku>`).

## Seller API (login + own store that passed KYC; otherwise 404 / 403)

| | |
| --- | --- |
| `POST /api/v1/sellers/me/products` | `{title, description?, category?}` |
| `POST /api/v1/sellers/me/offers` | `{productId, sku, priceMinor}`. SKU: letters, digits, `.` `_` `-` (no `:`) |
| `PATCH /api/v1/sellers/me/offers/:id` | `{priceMinor?, status?: ACTIVE\|INACTIVE}` |
| `POST /api/v1/sellers/me/offers/:id/stock` | `{delta, requestId}`: `+5` adds, `-2` removes (never below 0). Same `requestId` again = no change (safe retry) |
| `GET /api/v1/sellers/me/offers` | your offers with exact stock (`available: null` = stock service unreachable) |

## Buyer API (public, scoped to the store from the request)

- `GET /api/v1/catalog/products?q=&category=&limit=&offset=`: only active products with at least one
  active offer from a verified store; shows the lowest price and how many offers.
- `GET /api/v1/catalog/products/:id`: every buyable offer with `in_stock` (true/false; null =
  unknown). Exact counts are not shown to buyers.

## Checkout now takes prices from the catalog

Each cart line is `{sellerId, sku, qty}`. The price charged is the offer's `price_minor`, read before
any stock is reserved. Before this change the buyer's `unitPriceMinor` was charged as sent (anyone
could buy at 1 paisa).

- `unitPriceMinor` is optional. If sent and different from the current price: **409 PRICE_CHANGED**
  with the new price, and nothing is reserved. (So a buyer is never charged a price they did not see.)
- 400: SKU not sold by that seller in this store. 409: offer inactive, product archived, store not
  verified, or currency mismatch.
- Orders keep the price they were placed at (`order_items.unit_price_minor`).

## Not built yet

- Images, variants (size/colour), product moderation by the store admin, archiving products.
- Editing a product's title/description (only offers can be edited).
- Search beyond a title `ILIKE` (Meilisearch is in docker-compose but not wired).
