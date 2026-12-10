# Multi-Tenant Commerce Platform — Settlement, Refunds, Payouts & E2E Guide

> **Version 0.3.0 — Phase 0 Foundation complete**
>
> Keycloak OIDC + local JWT (`tid` claim), RBAC guards, subdomain/domain tenant resolution (Redis-cached),
> OpenAPI/Swagger (`/docs`), Temporal client + docker services, Kafka publisher → Redpanda,
> identity schema (`002_identity_rbac.sql`), CI tenant isolation tests.
>
> See [docs/PHASE0_FOUNDATION.md](docs/PHASE0_FOUNDATION.md).

A multi-tenant, event-driven commerce engine built with **NestJS**, **Next.js**, **PostgreSQL (Row-Level Security)**, **Redis (Lua atomic stock)**, and **Redpanda/Outbox** eventing, featuring atomic double-entry accounting (`journal_entries` & `ledger_lines`), payment webhooks, refund reversals, seller payouts, and automated end-to-end smoke verification.

---

## System & Settlement Architecture Diagram

```text
+-----------------------------------------------------------------------------------+
|                               Client / Storefront                               |
|        StorefrontWorkbench.tsx & SettlementPanel.tsx (Next.js :3000)              |
|  [Checkout]  [Simulate Webhook]  [Issue Refund + Stock]  [Settle Seller Payout] |
+-----------------------------------------+-----------------------------------------+
                                          | HTTP + x-tenant-id
                                          v
+-----------------------------------------------------------------------------------+
|                       NestJS Core API (:4000 / AppModule)                         |
|  TenantResolutionMiddleware -> CheckoutController / LedgerReadController /         |
|  SettlementController (/webhooks/:provider, /orders/:id/refund, /payouts/seller)  |
+---------+--------------------------------+--------------------------------------+
          |                                |
          | Atomic RLS Transaction         | Atomic Lua Stock Release
          | (TenantDatabase)               | (InventoryService)
          v                                v
+------------------------------+   +-----------------------+
|  PostgreSQL (RLS Enforced)   |   |    Redis Hot Stock    |
|  - order_groups              |   | stock:<tenant>:<sku>  |
|  - sub_orders                |   +-----------------------+
|  - journal_entries           |
|  - ledger_lines (DEBIT/CREDIT)|
|  - outbox_events             |
+--------------+---------------+
               |
               v
    Outbox / Event Consumers & Go Reconciliation
```

---

## Double-Entry Settlement Flow Diagram

```text
1. Order Confirmation (ORDER_CONFIRMED)
   DEBIT  customer_funds_clearing            <-- Order Total
   CREDIT seller_payable:<sellerId>          --> Seller Net Share (90%)
   CREDIT platform_commission_revenue      --> Platform Fee (10%)

2. Order Refund & Reversal (REFUND_ISSUED)
   DEBIT  seller_payable:<sellerId>          <-- Reverse Seller Share
   DEBIT  platform_commission_revenue      <-- Reverse Platform Fee
   CREDIT customer_funds_clearing          --> Return Customer Clearing
   + Optional: InventoryService.releaseAtomic(...) & outbox_events entry

3. Seller Payout Settlement (PAYOUT_SETTLED)
   DEBIT  seller_payable:<sellerId>          <-- Settled Payout Amount
   CREDIT seller_payout_clearing           --> Payout Clearing Account
   + outbox_events settlement record
```

---

## Key Components in This Phase

* **`apps/core-api/src/modules/settlement/settlement.service.ts`**: Implements `handlePaymentWebhook`, `refundOrder`, and `settleSellerPayout` inside `TenantDatabase` RLS transactions with `LedgerService.postJournalEntry` and `outbox_events` persistence.
* **`apps/core-api/src/modules/settlement/settlement.controller.ts`**: Exposes:
  * `POST /api/v1/webhooks/:provider` (`stripe` / `sslcommerz`)
  * `POST /api/v1/orders/:orderGroupId/refund`
  * `POST /api/v1/payouts/seller`
* **`apps/core-api/src/modules/ledger-read/ledger-read.service.ts`**: Computes pure tenant-wide `debitTotalMinor`, `creditTotalMinor`, `netDeltaMinor`, and `isBalanced` across `ledger_lines` alongside recent orders and entries.
* **`apps/web/src/components/SettlementPanel.tsx` & `StorefrontWorkbench.tsx`**: Provides UI controls for gateway webhook simulation, order refund with Redis stock restoration, seller payout settlement, and automatic ledger refresh.
* **`scripts/smoke-e2e.sh` & `docker-compose.override.yml`**: Automates end-to-end verification across checkout, webhook confirmation, ledger balance check, refund + stock restore, and seller payout, plus local Docker Compose overrides.

---

## Database & Accounting Alignment Notes

* **Order Status Check Constraint**: `order_groups.status` allows `'PENDING'`, `'CONFIRMED'`, `'CANCELLED'`, and `'FAILED'`. Refund/cancellation transitions update status to `'CANCELLED'` while recording a `REFUND_ISSUED` journal entry and outbox event.
* **Tenant Isolation & Balance Integrity**: Every query runs inside a tenant-scoped transaction (`withTenantTransaction`), and aggregate debit/credit totals are summed across all tenant `ledger_lines` so `isBalanced` accurately reflects full ledger equilibrium.

---

## Running & Verifying Locally

1. **Start the application & services**:
   ```bash
   yarn dev
   ```
   *(Optional Docker override validation)*:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.override.yml config --quiet
   ```

2. **Run the automated 5-step end-to-end smoke test**:
   ```bash
   chmod +x scripts/smoke-e2e.sh
   ./scripts/smoke-e2e.sh
   ```
   Expected output ends with:
   ```text
   === SMOKE TEST PASSED ===
   ```

## Architecture, Settlement & Verification

### Core Reliability & Settlement Modules (`apps/core-api`)
- **Outbox Relay (`src/modules/outbox/outbox-relay.service.ts`):** Claims unpublished `outbox_events` with `FOR UPDATE SKIP LOCKED` and marks `published = TRUE`.
- **Idempotent Consumer (`src/modules/outbox/idempotent-consumer.service.ts`):** Deduplicates events via `processed_events`.
- **Reservation Sweeper (`src/modules/settlement/reservation-sweeper.service.ts`):** Expires stale `PENDING` order groups past TTL.
- **Payout Eligibility & Ledger Invariant (`src/modules/settlement/payout-eligibility.service.ts`):** Checks capture, delivery, return window, disputes, KYC, minimum threshold, and zero-sum `ledger_lines` (`SUM(DEBIT) === SUM(CREDIT)`).
- **Vendor Fulfillment (`src/modules/settlement/vendor-fulfillment.service.ts`):** Enforces seller checkout cap (default `20`), KYC check, and immutable commission snapshots.
- **Reconciliation (`src/modules/settlement/reconciliation.service.ts`):** Builds deterministic payout idempotency keys and reconciles PSP settlement records against ledger totals.

### Go Hot-Path Starter (`services/hotpath-go`)
- Exposes `GET /health` and `POST /reserve` on `HOTPATH_PORT` (default `8088`) for high-concurrency stock reservations.

### Verification Commands
```bash
yarn --cwd apps/core-api build
node --test apps/core-api/test/settlement-invariants.spec.mjs
./scripts/smoke-e2e.sh
k6 run scripts/k6/checkout-smoke.js
```
- **Reservation Idempotency & Release (`services/hotpath-go`):** Supports `reservationId` / `x-idempotency-key` deduplication on `POST /reserve` and stock restoration via `POST /release`, plus load testing with `scripts/k6/reserve-load.js`.
- **Latest Load Benchmark (`POST /reserve`):** 10 VUs for 10s (`980` requests, `100%` check pass, `avg=1.35ms`, `p95=2.81ms`).
- **NestJS Hotpath Client (`apps/core-api/src/modules/settlement/hotpath-client.service.ts`):** Calls `hotpath-go` `/reserve` and `/release` with timeout (`HOTPATH_TIMEOUT_MS`) and configurable fallback (`HOTPATH_FALLBACK_ENABLED`).
- **Fallback Test:** `node --test apps/core-api/test/hotpath-client-fallback.spec.mjs` verifies `reserveStock` and `releaseStock` when `hotpath-go` is unreachable.
- **Sweeper Release Hook (`apps/core-api/src/modules/settlement/reservation-sweeper.service.ts`):** Connected with `HotpathClientService` so expired reservations can release stock cleanly.
- **PostgreSQL Stock Backend (`services/hotpath-go`):** Uses `pgx/v5` row-level locking (`FOR UPDATE`) and `hotpath_reservations` idempotency keys when `DATABASE_URL` is set, with automatic in-memory fallback when unset.
- **Redis Stock Backend (`services/hotpath-go/redis_store.go`):** Supports `REDIS_ADDR` with `SETNX` idempotency keys (`hotpath:res:<id>`) and atomic `DECRBY`/`INCRBY` stock adjustments (`hotpath:stock:<tenant>:<offer>`).
- **Checkout Stock Endpoints (`apps/core-api/src/modules/settlement/checkout-stock.controller.ts`):** Exposes `POST /checkout/reserve` and `POST /checkout/release` backed by `HotpathClientService`.
- **Checkout Controller Test (`apps/core-api/test/checkout-stock.controller.spec.mjs`):** Verifies `CheckoutStockController` reserve/release delegation and header handling.
- **Tenant RLS & Outbox/Inbox (`infra/sql/001_rls_and_outbox.sql`, `outbox-inbox.service.ts`):** Adds PostgreSQL RLS policy definitions, CloudEvents outbox envelope helper, and idempotent inbox deduplication.
- **Checkout Outbox Emission (`checkout-stock.controller.ts`):** Emits `InventoryReserved` and `StockReleased` CloudEvents via `OutboxInboxService` when reservations or releases succeed.
- **Checkout Saga (`checkout-saga.service.ts`):** Enforces seller count limits and idempotency keys, reserves stock via `HotpathClientService` with release compensation, creates `OrderGroup` and seller `Suborder` records, and emits `OrderGroupCreated` / `OrderGroupCancelled` outbox events.
- **Payment Provider Adapters (`payment-provider.adapter.ts`):** Defines `PaymentProviderAdapter` with `StripeSandboxAdapter` (USD / HMAC signature verification) and `SslCommerzSandboxAdapter` (BDT / IPN validation).
- **Tenant Payment Router (`payment-router.service.ts`):** Routes tenants dynamically to `StripeSandboxAdapter` or `SslCommerzSandboxAdapter` based on tenant configuration and currency.
- **Commission & Double-Entry Ledger (`ledger-commission.service.ts`):** Records immutable commission snapshots, posts balanced debit/credit journal entries and refund reversals, and enforces the zero-sum invariant.
- **Payout Eligibility & Reconciliation (`payout-reconciliation.service.ts`):** Evaluates seller payout rules idempotently and reconciles daily ledger figures against PSP reports with mismatch alerts.
- **Multi-Stage Dockerfiles (`services/hotpath-go/Dockerfile`, `apps/core-api/Dockerfile`, `apps/web/Dockerfile`):** Builds slim production images for Go hotpath, NestJS core-api, and Next.js web.
- **k6 Load Test (`loadtest/checkout-stock.js`):** Runs concurrent `/checkout/reserve` and `/checkout/release` requests against `core-api` (`CORE_API_URL`, `TENANT_ID`, `OFFER_ID`, `VUS`, `DURATION`).
