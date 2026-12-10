-- 009: carts (Phase 1).
-- A cart belongs either to a logged-in buyer (owner_sub = JWT sub) or to a guest, who holds a random
-- cart token. Only sha256(token) is stored: a database leak does not hand out working tokens.
-- (The token is 32 random bytes, so a plain hash is enough; no secret needed.)
--
-- Status: ACTIVE -> CHECKING_OUT (locked while an order is being placed) -> CHECKED_OUT,
--         or back to ACTIVE if placing the order failed; a guest cart merged into a buyer's cart is MERGED.

CREATE TABLE IF NOT EXISTS carts (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  owner_sub VARCHAR(255),
  guest_token_hash CHAR(64),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'CHECKING_OUT', 'CHECKED_OUT', 'MERGED')),
  checkout_started_at TIMESTAMPTZ,
  order_group_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, id),
  -- exactly one of: a buyer's cart, a guest's cart
  CHECK ((owner_sub IS NULL) <> (guest_token_hash IS NULL)),
  CHECK (status <> 'CHECKED_OUT' OR order_group_id IS NOT NULL)
);
-- One open cart per buyer per store; guest tokens are unique.
CREATE UNIQUE INDEX IF NOT EXISTS carts_one_open_per_owner
  ON carts (tenant_id, owner_sub) WHERE owner_sub IS NOT NULL AND status IN ('ACTIVE', 'CHECKING_OUT');
CREATE UNIQUE INDEX IF NOT EXISTS carts_guest_token
  ON carts (tenant_id, guest_token_hash) WHERE guest_token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS cart_items (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  cart_id UUID NOT NULL,
  seller_id UUID NOT NULL,
  sku VARCHAR(100) NOT NULL,
  qty INT NOT NULL CHECK (qty BETWEEN 1 AND 99),
  -- the price the buyer agreed to (when added, or when they accepted a new price)
  seen_price_minor BIGINT NOT NULL CHECK (seen_price_minor > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (cart_id, seller_id, sku),
  FOREIGN KEY (tenant_id, cart_id) REFERENCES carts (tenant_id, id),
  -- only things that are in the catalog of this store can be in a cart
  FOREIGN KEY (tenant_id, seller_id, sku) REFERENCES offers (tenant_id, seller_id, sku)
);

ALTER TABLE carts ENABLE ROW LEVEL SECURITY;
ALTER TABLE carts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON carts;
CREATE POLICY tenant_isolation ON carts
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

ALTER TABLE cart_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE cart_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON cart_items;
CREATE POLICY tenant_isolation ON cart_items
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON carts TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON cart_items TO app_user; -- removing a line is a real delete
