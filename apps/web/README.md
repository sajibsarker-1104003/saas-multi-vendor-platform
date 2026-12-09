# Next.js Storefront & Order Console (`apps/web`)

Multi-tenant Next.js (App Router) console for testing storefront checkout creation (`POST /api/v1/checkout`), order confirmation (`POST /api/v1/checkout/:id/confirm`), idempotent retries, and tenant presets (`dhakamart` BDT/SSLCommerz and `globalshop` USD/Stripe).

## Run Locally
```bash
cd apps/web
npm install
npm run dev
```
