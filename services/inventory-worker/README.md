# Go Inventory & Reconciliation Worker (`services/inventory-worker`)

A standalone Go microservice consuming `platform.order.group_created` and `platform.order.confirmed` from Redpanda/Kafka using its own consumer group (`platform-go-inventory-worker`), enforcing PostgreSQL Row-Level Security (`app.tenant_id`), deduplicating via `processed_events`, and verifying double-entry ledger balance (`SUM(DEBIT) == SUM(CREDIT)`).

## Run Locally
```bash
cd services/inventory-worker
go mod tidy
go run ./cmd/worker
```
