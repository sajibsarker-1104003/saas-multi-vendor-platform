-- 011: seller payouts record.
-- A payout may only pay out money from DELIVERED sub-orders, minus what was already paid.
-- Each payout is recorded here, so the "already paid" total is exact (ledger lines alone also
-- contain refund reversals, which are not payouts).

CREATE TABLE IF NOT EXISTS seller_payouts (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  seller_id UUID NOT NULL REFERENCES sellers(id),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency VARCHAR(3) NOT NULL,
  reference VARCHAR(128) NOT NULL,
  journal_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, reference)
);

ALTER TABLE seller_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE seller_payouts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON seller_payouts;
CREATE POLICY tenant_isolation ON seller_payouts
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));
