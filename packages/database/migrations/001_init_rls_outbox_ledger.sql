CREATE EXTENSION IF NOT EXISTS "pgcrypto";

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN PASSWORD 'app_password';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE marketplace TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;

CREATE TABLE IF NOT EXISTS tenants (
  id UUID PRIMARY KEY,
  slug VARCHAR(63) UNIQUE NOT NULL,
  custom_domain VARCHAR(255) UNIQUE,
  name VARCHAR(255) NOT NULL,
  currency VARCHAR(3) NOT NULL DEFAULT 'BDT' CHECK (currency IN ('USD', 'BDT')),
  payment_provider VARCHAR(32) NOT NULL DEFAULT 'sslcommerz' CHECK (payment_provider IN ('stripe', 'sslcommerz')),
  max_sellers_per_cart INT NOT NULL DEFAULT 20,
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1
);

INSERT INTO tenants (id, slug, custom_domain, name, currency, payment_provider)
VALUES
  ('018f45a0-9c12-7000-85f2-984e1b8c01aa', 'dhakamart', 'dhakamart.localhost', 'DhakaMart BD', 'BDT', 'sslcommerz'),
  ('018f45a0-9c12-7000-85f2-984e1b8c02bb', 'globalshop', 'globalshop.localhost', 'GlobalShop US', 'USD', 'stripe')
ON CONFLICT (slug) DO NOTHING;

CREATE TABLE IF NOT EXISTS sellers (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  store_name VARCHAR(255) NOT NULL,
  kyc_status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (kyc_status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  commission_bps INT NOT NULL DEFAULT 1000,
  payout_account_ref VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS stock_items (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  seller_id UUID NOT NULL REFERENCES sellers(id),
  sku VARCHAR(100) NOT NULL,
  available_qty INT NOT NULL CHECK (available_qty >= 0),
  reserved_qty INT NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, seller_id, sku)
);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  order_group_id UUID NOT NULL,
  stock_item_id UUID NOT NULL REFERENCES stock_items(id),
  qty INT NOT NULL CHECK (qty > 0),
  status VARCHAR(20) NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_groups (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  idempotency_key VARCHAR(128) NOT NULL,
  customer_email VARCHAR(255) NOT NULL,
  total_amount_minor BIGINT NOT NULL CHECK (total_amount_minor >= 0),
  currency VARCHAR(3) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'CONFIRMED', 'CANCELLED', 'FAILED')),
  payment_provider VARCHAR(32) NOT NULL,
  provider_intent_id VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS sub_orders (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  order_group_id UUID NOT NULL REFERENCES order_groups(id),
  seller_id UUID NOT NULL REFERENCES sellers(id),
  subtotal_minor BIGINT NOT NULL CHECK (subtotal_minor >= 0),
  commission_minor BIGINT NOT NULL DEFAULT 0 CHECK (commission_minor >= 0),
  seller_net_minor BIGINT NOT NULL DEFAULT 0 CHECK (seller_net_minor >= 0),
  currency VARCHAR(3) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  version INT NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS journal_entries (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  reference_type VARCHAR(50) NOT NULL,
  reference_id UUID NOT NULL,
  description TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, reference_type, reference_id)
);

CREATE TABLE IF NOT EXISTS ledger_lines (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  journal_entry_id UUID NOT NULL REFERENCES journal_entries(id),
  account_code VARCHAR(128) NOT NULL,
  direction VARCHAR(6) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency VARCHAR(3) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  event_type VARCHAR(128) NOT NULL,
  aggregate_id UUID NOT NULL,
  payload JSONB NOT NULL,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id UUID NOT NULL,
  consumer_group VARCHAR(128) NOT NULL,
  tenant_id UUID NOT NULL,
  event_type VARCHAR(128) NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, consumer_group)
);

-- Projection / Audit log populated idempotently by event consumers
CREATE TABLE IF NOT EXISTS event_audit_log (
  id UUID PRIMARY KEY,
  tenant_id UUID NOT NULL,
  event_id UUID NOT NULL,
  event_type VARCHAR(128) NOT NULL,
  aggregate_id UUID NOT NULL,
  consumer_group VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;

ALTER TABLE sellers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sellers FORCE ROW LEVEL SECURITY;

ALTER TABLE stock_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_items FORCE ROW LEVEL SECURITY;

ALTER TABLE stock_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_reservations FORCE ROW LEVEL SECURITY;

ALTER TABLE order_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_groups FORCE ROW LEVEL SECURITY;

ALTER TABLE sub_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sub_orders FORCE ROW LEVEL SECURITY;

ALTER TABLE journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE journal_entries FORCE ROW LEVEL SECURITY;

ALTER TABLE ledger_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger_lines FORCE ROW LEVEL SECURITY;

ALTER TABLE outbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox_events FORCE ROW LEVEL SECURITY;

ALTER TABLE event_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_audit_log FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_sellers ON sellers
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_stock_items ON stock_items
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_stock_reservations ON stock_reservations
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_order_groups ON order_groups
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_sub_orders ON sub_orders
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_journal_entries ON journal_entries
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_ledger_lines ON ledger_lines
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_outbox_events ON outbox_events
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

CREATE POLICY tenant_isolation_event_audit_log ON event_audit_log
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);
