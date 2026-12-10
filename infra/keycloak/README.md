# Keycloak (login)

`docker compose up -d keycloak` → **http://localhost:8081** (admin console: `admin` / `admin`, dev only).

On first start it imports `import/platform-realm.json`:

- realm `platform`, roles `SUPER_ADMIN`, `TENANT_ADMIN`, `VENDOR_OWNER`, `VENDOR_STAFF`, `CUSTOMER`
  (every new sign-up gets `CUSTOMER`)
- client `platform-web`: browser login (authorization code + PKCE, no secret, no password grant)
- token claims: `tid` (user attribute, **only admins can set it**; users cannot see or change it),
  `realm_access.roles`, `aud` contains `platform-api`
- issuer is always `http://localhost:8081/realms/platform` (`KC_HOSTNAME` in docker-compose)

The import is skipped when the realm already exists. To re-import after changing the file
(this deletes all Keycloak users you created by hand):

```bash
docker compose rm -sf keycloak && docker compose up -d keycloak
```

## Demo users (DEV ONLY, password `dev-password-123`)

| Login | Roles | Store (tid) |
| --- | --- | --- |
| admin@dhakamart.local | TENANT_ADMIN | dhakamart |
| admin@globalshop.local | TENANT_ADMIN | globalshop |
| seller@dhakamart.local | CUSTOMER (apply as seller in the app) | dhakamart |
| buyer@example.local | CUSTOMER | — |

**Never import this file into a production Keycloak**: the passwords are public. In production,
create the realm from it without the `users` section, and make staff accounts by hand.

## Make someone a store admin

Admin console → realm `platform` → Users → the user →
**Attributes**: `tid` = the store's tenant id, and **Role mapping**: assign `TENANT_ADMIN`.
They must log out and in again (the token carries the old claims until then).

## core-api settings

```
AUTH_MODE=oidc
AUTH_JWKS_URL=http://localhost:8081/realms/platform/protocol/openid-connect/certs
AUTH_JWT_ISSUER=http://localhost:8081/realms/platform
AUTH_JWT_AUDIENCE=platform-api
AUTH_OPTIONAL=false
```

Without Keycloak, `AUTH_MODE=local` keeps the dev login (`POST /auth/local/login`) working.
