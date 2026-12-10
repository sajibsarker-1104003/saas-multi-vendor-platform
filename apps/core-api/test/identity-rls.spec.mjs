/**
 * Identity tables under RLS (migration 005). Runs against a real, migrated Postgres as app_user;
 * skips when DATABASE_URL is not reachable. Uses the demo users seeded by migration 002:
 *   1001 super admin (both stores), 1002 DhakaMart admin, 1003 GlobalShop admin, 1004 DhakaMart vendor.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const A = "018f45a0-9c12-7000-85f2-984e1b8c01aa"; // dhakamart
const B = "018f45a0-9c12-7000-85f2-984e1b8c02bb"; // globalshop
const U = (n) => `018f45a0-9c12-7000-85f2-984e1b8c${n}`;
const DATABASE_URL = process.env.DATABASE_URL || "postgresql://app_user:app_password@localhost:5432/marketplace";

describe("Identity RLS (users, memberships, api_keys)", () => {
  let pool;
  let ready = false;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
    try {
      const { rows } = await pool.query(
        `SELECT count(*)::int AS c FROM pg_policies WHERE tablename = 'users' AND policyname = 'users_visible_to_member_tenant'`,
      );
      ready = rows[0].c === 1;
    } catch {
      ready = false;
    }
  });
  after(async () => { await pool?.end(); });

  /** Runs fn inside a transaction scoped to tenantId (or no tenant), always rolled back. */
  async function asTenant(tenantId, fn) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (tenantId) await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      return await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  it("a store sees only its own members", async (t) => {
    if (!ready) return t.skip("migration 005 not applied / no DB");
    const ids = await asTenant(A, async (c) => (await c.query(`SELECT id FROM users ORDER BY id`)).rows.map((r) => r.id));
    assert.ok(ids.includes(U("1002")), "DhakaMart admin visible");
    assert.ok(ids.includes(U("1001")), "super admin (member of both) visible");
    assert.ok(!ids.includes(U("1003")), "GlobalShop admin must NOT be visible from DhakaMart");
  });

  it("no tenant set -> no users visible", async (t) => {
    if (!ready) return t.skip("migration 005 not applied / no DB");
    const { rows } = await asTenant(null, (c) => c.query(`SELECT id FROM users`));
    assert.equal(rows.length, 0);
  });

  it("app_user cannot create or edit global users", async (t) => {
    if (!ready) return t.skip("migration 005 not applied / no DB");
    await assert.rejects(
      () => asTenant(A, (c) => c.query(`INSERT INTO users (email) VALUES ('evil@x.com')`)),
      /permission denied/,
    );
    await assert.rejects(
      () => asTenant(A, (c) => c.query(`UPDATE users SET email = 'evil@x.com' WHERE id = $1`, [U("1001")])),
      /permission denied/,
    );
  });

  it("memberships: can't read or write another store's rows", async (t) => {
    if (!ready) return t.skip("migration 005 not applied / no DB");
    const visible = await asTenant(A, async (c) => (await c.query(`SELECT tenant_id FROM tenant_memberships`)).rows);
    assert.ok(visible.length > 0 && visible.every((r) => r.tenant_id === A));
    await assert.rejects(
      () => asTenant(A, (c) => c.query(
        `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'TENANT_ADMIN')`, [B, U("1002")])),
      /row-level security/,
      "DhakaMart must not make anyone an admin of GlobalShop",
    );
  });

  it("api_keys: can't create a key for another store", async (t) => {
    if (!ready) return t.skip("migration 005 not applied / no DB");
    await assert.rejects(
      () => asTenant(A, (c) => c.query(
        `INSERT INTO api_keys (tenant_id, name, key_hash, key_prefix) VALUES ($1, 'x', 'h_test_rls', 'p')`, [B])),
      /row-level security/,
    );
  });
});
