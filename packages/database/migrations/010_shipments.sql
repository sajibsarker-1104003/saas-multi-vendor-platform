-- 010: shipments (courier adapter).
-- One shipment per sub-order (one seller's part of an order). The courier's consignment id links
-- the courier's status updates back to our row.
-- Sub-order flow: PENDING -> CONFIRMED -> SHIPPED -> DELIVERED (payouts wait for DELIVERED).

CREATE TABLE IF NOT EXISTS shipments (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  sub_order_id UUID NOT NULL REFERENCES sub_orders(id),
  order_group_id UUID NOT NULL,
  courier VARCHAR(32) NOT NULL,
  consignment_id VARCHAR(100) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'CREATED'
    CHECK (status IN ('CREATED', 'IN_TRANSIT', 'DELIVERED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, sub_order_id),
  UNIQUE (tenant_id, courier, consignment_id)
);

ALTER TABLE shipments ENABLE ROW LEVEL SECURITY;
ALTER TABLE shipments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON shipments;
CREATE POLICY tenant_isolation ON shipments
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));
