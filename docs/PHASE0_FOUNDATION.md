# Phase 0 — Foundation (Completed)

Risk gate: **Zero cross-tenant data leaks in automated CI isolation tests.**

## What was added

| Area | Implementation |
|------|----------------|
| Identity | Keycloak (`:8081`) in docker-compose + local HS256 JWT (`POST /auth/local/login`) |
| JWT `tid` claim | `JwtService` + `AuthGuard` enforce tid ↔ resolved tenant match |
| RBAC | Roles: `SUPER_ADMIN`, `TENANT_ADMIN`, `VENDOR_OWNER`, `VENDOR_STAFF`, `CUSTOMER` via `@Roles()` |
| Subdomain routing | Host / `tenant_domains` / slug / `x-tenant-id` with Redis cache (60s) |
| OpenAPI | Swagger UI at `/docs`, JSON at `/api-json` (`@nestjs/swagger`) |
| Contracts | Zod CloudEvents, auth claims, OpenAPI fragments, event field tags (Protobuf-ready) |
| Temporal | `temporal` + `temporal-ui` services; `TemporalClientService` (optional workflow start) |
| Kafka backbone | `KafkaPublisherService` + existing outbox relay → Redpanda |
| CI isolation | `apps/core-api/test/tenant-isolation.spec.mjs` |
| Schema | `002_identity_rbac.sql` — users, memberships, domains, api_keys, temporal_workflows |

## Local commands

```bash
docker compose up -d postgres redis redpanda keycloak temporal temporal-ui
yarn db:migrate          # applies pending migrations once each (see docs/DATABASE_MIGRATIONS.md)
yarn db:seed             # demo sellers (dev only)
yarn --cwd packages/contracts build
yarn --cwd apps/core-api dev

# OpenAPI
open http://localhost:4000/docs

# Local JWT
curl -s -X POST http://localhost:4000/auth/local/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@dhakamart.local","role":"TENANT_ADMIN","tenantId":"018f45a0-9c12-7000-85f2-984e1b8c01aa"}'

# Isolation tests
DATABASE_URL=postgresql://app_user:app_password@localhost:5432/marketplace \
  yarn test:isolation
```

## Auth modes

- `AUTH_MODE=local` (default): HS256 with `AUTH_JWT_SECRET`
- Keycloak: set `AUTH_JWKS_URL`, issue tokens with custom claim `tid`
- `AUTH_OPTIONAL=true`: smoke tests without Bearer (disable in production)

## Temporal

Set `TEMPORAL_ENABLED=true`. If Temporal is down, checkout continues via in-process `CheckoutSagaService`.
Workflow contract: `checkoutSagaWorkflow` on task queue `checkout`.

## Next (Phase 1)

Seller KYC, catalog/offers, search indexer, full Next.js portals, end-to-end checkout under load.
