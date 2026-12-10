-- 005: Close the identity tables (Step 3).
-- Before this, `users` had RLS enabled but no policy (app_user saw nothing, by accident),
-- and nothing stopped a tenant-scoped connection from writing global user rows.
-- Safe to run more than once.

-- users are global (one person can belong to several stores). Inside a tenant you may only
-- see users who are members of THAT tenant. tenant_memberships is itself tenant-filtered by
-- RLS, so the EXISTS below can only match memberships of the current tenant.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_visible_to_member_tenant ON users;
CREATE POLICY users_visible_to_member_tenant ON users
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM tenant_memberships m
      WHERE m.user_id = users.id
        AND m.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
    )
  );

-- A global user row must not be created or edited from one tenant's context (it would affect
-- every store that person belongs to). Identity writes belong to a separate admin/identity role.
REVOKE INSERT, UPDATE, DELETE ON users FROM app_user;
GRANT SELECT ON users TO app_user;

-- The other identity tables already have tenant policies; FORCE makes them apply to the
-- table owner too, and WITH CHECK states explicitly that rows can't be written for another tenant.
ALTER TABLE tenant_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant_domains FORCE ROW LEVEL SECURITY;
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE temporal_workflows FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_memberships ON tenant_memberships;
CREATE POLICY tenant_isolation_memberships ON tenant_memberships
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_domains ON tenant_domains;
CREATE POLICY tenant_isolation_domains ON tenant_domains
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_api_keys ON api_keys;
CREATE POLICY tenant_isolation_api_keys ON api_keys
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

DROP POLICY IF EXISTS tenant_isolation_workflows ON temporal_workflows;
CREATE POLICY tenant_isolation_workflows ON temporal_workflows
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
