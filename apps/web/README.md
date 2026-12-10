# Storefront & console (`apps/web`)

Next.js storefront: products, cart, checkout, Keycloak login. See `docs/STOREFRONT.md`.
The old test console is at `/console`.

## Run locally (from the repo root)

```bash
yarn --cwd apps/web dev
```

Open http://localhost:3000 (or http://dhakamart.localhost:3000, http://globalshop.localhost:3000).
Needs core-api on http://localhost:4000 (`NEXT_PUBLIC_CORE_API_URL`) and, for login, Keycloak on
http://localhost:8081.
