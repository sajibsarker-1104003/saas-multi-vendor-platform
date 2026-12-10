-- 006: processed_events (consumer inbox / dedupe) had a tenant_id column but no RLS, so any
-- tenant-scoped connection could read every tenant's processed event ids and types.
-- All writers (core-api IdempotentConsumerService, relay.ts, Go inventory-worker) already set
-- app.tenant_id in the same transaction, so this changes nothing for them.

ALTER TABLE processed_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_processed_events ON processed_events;
CREATE POLICY tenant_isolation_processed_events ON processed_events
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
