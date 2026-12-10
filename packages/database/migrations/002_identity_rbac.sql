-- Phase 0: Identity, RBAC, tenant domain cache, Temporal workflow refs

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  keycloak_sub VARCHAR(128) UNIQUE,
  email VARCHAR(320) NOT NULL,
  display_name VARCHAR(255),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tenant_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role VARCHAR(32) NOT NULL CHECK (role IN (
    'SUPER_ADMIN', 'TENANT_ADMIN', 'VENDOR_OWNER', 'VENDOR_STAFF', 'CUSTOMER'
  )),
  seller_id UUID REFERENCES sellers(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, user_id, role, seller_id)
);

CREATE TABLE IF NOT EXISTS tenant_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  domain VARCHAR(255) NOT NULL UNIQUE,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  verified BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  name VARCHAR(128) NOT NULL,
  key_hash VARCHAR(128) NOT NULL UNIQUE,
  key_prefix VARCHAR(16) NOT NULL,
  scopes TEXT[] NOT NULL DEFAULT '{}',
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS temporal_workflows (
  workflow_id VARCHAR(255) PRIMARY KEY,
  run_id VARCHAR(255),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  workflow_type VARCHAR(128) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'RUNNING',
  business_key VARCHAR(255),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  meta JSONB NOT NULL DEFAULT '{}'
);

-- Seed domains for existing tenants
INSERT INTO tenant_domains (tenant_id, domain, is_primary)
SELECT id, custom_domain, TRUE FROM tenants WHERE custom_domain IS NOT NULL
ON CONFLICT (domain) DO NOTHING;

INSERT INTO tenant_domains (tenant_id, domain, is_primary)
SELECT id, slug || '.localhost', FALSE FROM tenants
ON CONFLICT (domain) DO NOTHING;

-- Demo users (password managed in Keycloak; local JWT can map by email)
INSERT INTO users (id, keycloak_sub, email, display_name)
VALUES
  ('018f45a0-9c12-7000-85f2-984e1b8c1001', 'sub-super-admin', 'super@platform.local', 'Super Admin'),
  ('018f45a0-9c12-7000-85f2-984e1b8c1002', 'sub-dhaka-admin', 'admin@dhakamart.local', 'DhakaMart Admin'),
  ('018f45a0-9c12-7000-85f2-984e1b8c1003', 'sub-global-admin', 'admin@globalshop.local', 'GlobalShop Admin'),
  ('018f45a0-9c12-7000-85f2-984e1b8c1004', 'sub-vendor-1', 'vendor1@dhakamart.local', 'Vendor One')
ON CONFLICT (id) DO NOTHING;

INSERT INTO tenant_memberships (tenant_id, user_id, role)
VALUES
  ('018f45a0-9c12-7000-85f2-984e1b8c01aa', '018f45a0-9c12-7000-85f2-984e1b8c1001', 'SUPER_ADMIN'),
  ('018f45a0-9c12-7000-85f2-984e1b8c02bb', '018f45a0-9c12-7000-85f2-984e1b8c1001', 'SUPER_ADMIN'),
  ('018f45a0-9c12-7000-85f2-984e1b8c01aa', '018f45a0-9c12-7000-85f2-984e1b8c1002', 'TENANT_ADMIN'),
  ('018f45a0-9c12-7000-85f2-984e1b8c02bb', '018f45a0-9c12-7000-85f2-984e1b8c1003', 'TENANT_ADMIN'),
  ('018f45a0-9c12-7000-85f2-984e1b8c01aa', '018f45a0-9c12-7000-85f2-984e1b8c1004', 'VENDOR_OWNER')
ON CONFLICT DO NOTHING;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE temporal_workflows ENABLE ROW LEVEL SECURITY;

-- Users are global; memberships/domains/api_keys are tenant-scoped
DROP POLICY IF EXISTS tenant_isolation_memberships ON tenant_memberships;
CREATE POLICY tenant_isolation_memberships ON tenant_memberships
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

DROP POLICY IF EXISTS tenant_isolation_domains ON tenant_domains;
CREATE POLICY tenant_isolation_domains ON tenant_domains
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

DROP POLICY IF EXISTS tenant_isolation_api_keys ON api_keys;
CREATE POLICY tenant_isolation_api_keys ON api_keys
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

DROP POLICY IF EXISTS tenant_isolation_workflows ON temporal_workflows;
CREATE POLICY tenant_isolation_workflows ON temporal_workflows
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::UUID);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
