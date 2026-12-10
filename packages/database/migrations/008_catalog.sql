-- 008: catalog (Phase 1). A product is the thing; an offer is one seller selling it under a SKU at a price.
-- Several sellers may offer the same product. Stock is NOT here: it lives in hotpath-go under
-- hotpath:stock:<tenant>:<sellerId>:<sku>. Checkout takes the price from offers, never from the buyer.

-- Composite keys so an offer can only point at a product and a seller of its OWN tenant
-- (a plain FK on id alone would accept another store's product).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sellers_tenant_id_id_key') THEN
    ALTER TABLE sellers ADD CONSTRAINT sellers_tenant_id_id_key UNIQUE (tenant_id, id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  created_by_seller_id UUID NOT NULL,
  title VARCHAR(200) NOT NULL CHECK (length(trim(title)) >= 2),
  description TEXT CHECK (description IS NULL OR length(description) <= 5000),
  category VARCHAR(100),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by_seller_id) REFERENCES sellers (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS products_listing ON products (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS offers (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  product_id UUID NOT NULL,
  seller_id UUID NOT NULL,
  -- No ':' allowed: the SKU is part of the hotpath stock key (<sellerId>:<sku>).
  sku VARCHAR(100) NOT NULL CHECK (sku ~ '^[A-Za-z0-9._-]{1,100}$'),
  price_minor BIGINT NOT NULL CHECK (price_minor > 0),
  currency CHAR(3) NOT NULL CHECK (currency IN ('BDT', 'USD')),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, seller_id, sku),
  FOREIGN KEY (tenant_id, product_id) REFERENCES products (tenant_id, id),
  FOREIGN KEY (tenant_id, seller_id) REFERENCES sellers (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS offers_by_product ON offers (tenant_id, product_id, status);

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON products;
CREATE POLICY tenant_isolation ON products
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

ALTER TABLE offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON offers;
CREATE POLICY tenant_isolation ON offers
  USING (tenant_id::text = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id::text = current_setting('app.tenant_id', true));

-- No DELETE: archive a product / deactivate an offer instead (old orders still point at them).
GRANT SELECT, INSERT, UPDATE ON products, offers TO app_user;
