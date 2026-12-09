# Priority Next Step: Transactional Outbox Relay & Idempotent Inbox Consumer

## Why This Step Had Highest Priority
In a multi-tenant commerce system, saving an order/ledger state in PostgreSQL and publishing an event to Redpanda/Kafka are two separate systems. Without the **Outbox + Inbox** pattern:
- A crash after DB commit can lose an event (`OrderConfirmed` never reaches downstream consumers).
- Network retries or broker redeliveries can process the same event twice (duplicate side effects).

## How It Works in This Release
1. **Transactional Outbox (`outbox_events`):** Inside `CheckoutService`, `order_groups`, `sub_orders`, `journal_entries`, and `outbox_events` (`published = FALSE`) are committed atomically in the same tenant-scoped PostgreSQL transaction.
2. **Outbox Relay (`apps/core-api/src/relay.ts`):** Polls unpublished `outbox_events`, wraps each record in a `CloudEventEnvelope`, produces it to Redpanda/Kafka keyed by `<tenant_id>:<aggregate_id>`, and marks `published = TRUE`.
3. **Idempotent Inbox (`processed_events` + `event_audit_log`):** Consumers insert `(event_id, consumer_group)` with `ON CONFLICT DO NOTHING` inside `withTenantTransaction()`. If already processed, duplicate deliveries are safely skipped.

## How to Run & Verify
1. Start/recreate DB with updated schema (`001_init_rls_outbox_ledger.sql`):
   ```bash
   docker compose down -v
   docker compose up -d
   ```
2. Install & build:
   ```bash
   yarn install
   yarn build
   ```
3. Run Core API (Terminal 1) and Outbox Relay + Consumer (Terminal 2):
   ```bash
   yarn dev
   ```
   ```bash
   yarn relay:dev
   ```
4. Trigger a checkout and confirm order, then inspect:
   ```bash
   docker exec -it mv_postgres psql -U postgres -d marketplace -c "
   SELECT id, event_type, published, published_at FROM outbox_events;
   SELECT event_id, consumer_group, event_type FROM processed_events;
   SELECT tenant_id, event_type, aggregate_id FROM event_audit_log;
   "
   ```
