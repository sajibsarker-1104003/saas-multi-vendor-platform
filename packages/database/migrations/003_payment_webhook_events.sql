-- 003: Dedupe table for payment provider webhooks (Stripe evt_..., SSLCommerz val_id).
-- processed_events.event_id is a UUID, but provider event ids are not, so they get their own table.
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS payment_webhook_events (
  provider VARCHAR(32) NOT NULL CHECK (provider IN ('stripe', 'sslcommerz')),
  provider_event_id VARCHAR(255) NOT NULL,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  event_type VARCHAR(128) NOT NULL,
  order_group_id UUID,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_tenant
  ON payment_webhook_events (tenant_id, received_at DESC);

ALTER TABLE payment_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_payment_webhook_events ON payment_webhook_events;
CREATE POLICY tenant_isolation_payment_webhook_events ON payment_webhook_events
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);

GRANT SELECT, INSERT ON payment_webhook_events TO app_user;
