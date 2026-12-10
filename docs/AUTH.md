# Auth (hardened)

## What was wrong (fixed)

1. **RS256 signatures were never checked.** With `AUTH_JWKS_URL` set, any token claiming `alg: RS256`
   was accepted whatever its signature: anyone could be SUPER_ADMIN.
2. **HS256 was accepted in every mode**, with the public default secret if `AUTH_JWT_SECRET` was unset.
3. **`AUTH_OPTIONAL` defaulted to `true` in production too**, and token-less requests skip role checks.
4. **Refund, seller payout, ledger and raw stock reserve/release had no role at all.**
5. **A TENANT_ADMIN token without a `tid` worked in every store.**
6. A garbage token gave 500 instead of 401.

## How it works now

- `AUTH_MODE=local` (dev): only HS256, signed with `AUTH_JWT_SECRET`. `/auth/local/login` exists.
- `AUTH_MODE=oidc` (production): only RS256, checked against the Keycloak JWKS (cached 5 min,
  refetched when an unknown key id appears, so key rotation works). `/auth/local/login` returns 404.
- Every token: `exp` required, `nbf` honoured (60 s clock skew), `iss` must equal `AUTH_JWT_ISSUER`,
  `aud` must contain `AUTH_JWT_AUDIENCE` when that is set.
- A role (e.g. TENANT_ADMIN) only counts in the store named by the token's `tid`. SUPER_ADMIN: any store.
- **Production start-up check** (`NODE_ENV=production`): the API refuses to start unless
  `AUTH_MODE=oidc` with `AUTH_JWKS_URL` and `AUTH_JWT_ISSUER` set, and `AUTH_OPTIONAL` is not `true`.
  In dev the same problems are printed as `[auth] WARNING` lines.

| Route | Who |
| --- | --- |
| catalog, `/health`, payment webhooks | anyone |
| cart, `/api/v1/checkout` | guest or logged in |
| `/api/v1/sellers/*` | logged in (seller routes: own store) |
| KYC review, refund, payout, ledger | TENANT_ADMIN of that store (or SUPER_ADMIN) |
| `/checkout/reserve`, `/checkout/release` | SUPER_ADMIN |

In dev with `AUTH_OPTIONAL` on, requests without a token still pass role checks (the web demo
panels rely on this). Requests WITH a token are always checked.

## /health

`GET /health` answers **200** when Postgres and hotpath-go are reachable (checkout needs both),
**503** otherwise, and shows which code is running:

```json
{"status":"ok","checks":{"postgres":"ok","redis":"ok","hotpath":"ok",...},
 "commit":"a9e4543-dirty","startedAt":"...","authMode":"local"}
```

`-dirty` = files changed since that commit (e.g. a patch applied but not committed). If `commit` or
`startedAt` is older than what you just built, the API was not restarted. Docker: set `GIT_COMMIT`.

## Production checklist

- Keycloak realm `platform`, client with a `tid` mapper and the platform roles.
- `NODE_ENV=production AUTH_MODE=oidc AUTH_JWKS_URL=... AUTH_JWT_ISSUER=...` (+ `AUTH_JWT_AUDIENCE`).
- `KYC_HMAC_SECRET` set (the API refuses to start without it in production).

## Real login (Keycloak)

`infra/keycloak/README.md` has the realm, demo users and settings. The web app has a **Log in**
button (top right): it sends the browser to Keycloak and back to `/auth/callback`
(authorization code + PKCE). Every panel then sends `Authorization: Bearer <token>`; tokens refresh
on their own (access token lives 5 minutes) and disappear when the tab closes.

Tested end to end with Keycloak 26 + the API in `AUTH_MODE=oidc`, `AUTH_OPTIONAL=false`:
logged out → ledger 401; DhakaMart admin → 200, same token on GlobalShop → 403; buyer → 403;
expired access token → refreshed, still 200; a buyer trying to set their own `tid` through
Keycloak's account API → refused.

Known limit: tokens sit in `sessionStorage`, readable by any script on the page. Fine while the app
loads no third-party scripts; a server-side session (BFF) is the stronger option later.
