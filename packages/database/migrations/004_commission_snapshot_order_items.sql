-- 004: Per-seller commission snapshot + order_items (so stock can be released/committed).
-- Safe to run more than once.

-- 1) A seller's commission rate must be a sane basis-point value (0% .. 100%).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sellers_commission_bps_range') THEN
    ALTER TABLE sellers ADD CONSTRAINT sellers_commission_bps_range CHECK (commission_bps BETWEEN 0 AND 10000);
  END IF;
END
$$;

-- 2) Snapshot of the rate used for each sub-order. It is copied from sellers at checkout and
--    never changes afterwards, so a later rate change can't alter what an old order owes.
ALTER TABLE sub_orders ADD COLUMN IF NOT EXISTS commission_bps INT;

-- Rows created before this migration were (or would have been) booked at the old hardcoded 10%,
-- so backfill exactly that; refunds of old orders then reverse what was really posted.
UPDATE sub_orders
SET commission_bps   = 1000,
    commission_minor = subtotal_minor / 10,
    seller_net_minor = subtotal_minor - subtotal_minor / 10
WHERE commission_bps IS NULL;

ALTER TABLE sub_orders ALTER COLUMN commission_bps SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sub_orders_commission_bps_range') THEN
    ALTER TABLE sub_orders ADD CONSTRAINT sub_orders_commission_bps_range CHECK (commission_bps BETWEEN 0 AND 10000);
  END IF;
END
$$;

-- 3) What was bought. stock_status tracks the Redis reservation for this line:
--    RESERVED (held at checkout) -> COMMITTED (paid) or RELEASED (failed/cancelled, given back).
CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  order_group_id UUID NOT NULL REFERENCES order_groups(id),
  sub_order_id UUID NOT NULL REFERENCES sub_orders(id),
  seller_id UUID NOT NULL REFERENCES sellers(id),
  sku VARCHAR(100) NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  unit_price_minor BIGINT NOT NULL CHECK (unit_price_minor >= 0),
  stock_status VARCHAR(16) NOT NULL DEFAULT 'RESERVED' CHECK (stock_status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items (tenant_id, order_group_id);

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_order_items ON order_items;
CREATE POLICY tenant_isolation_order_items ON order_items
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE ON order_items TO app_user;
