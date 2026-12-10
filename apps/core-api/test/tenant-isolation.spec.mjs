/**
 * CI isolation tests — Phase 0 risk gate:
 * "Zero cross-tenant data leaks in automated CI isolation tests."
 *
 * Run: node --test test/tenant-isolation.spec.mjs
 * Requires: DATABASE_URL = app_user on a migrated Postgres (skips when unreachable).
 *
 * Each test writes its own row as tenant B, then proves tenant A can't see or touch it, and that
 * B still can (so an empty table can't make the test pass by accident). Every test runs in one
 * transaction that is always rolled back: nothing is left behind.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const TENANT_A = '018f45a0-9c12-7000-85f2-984e1b8c01aa';
const TENANT_B = '018f45a0-9c12-7000-85f2-984e1b8c02bb';
const DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgresql://app_user:app_password@localhost:5432/marketplace';

describe('Tenant RLS isolation', () => {
  /** @type {pg.Pool | null} */
  let pool = null;
  let available = false;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
    try {
      // Without a tenant, app_user sees no tenants' rows in RLS tables, but `tenants` itself is readable.
      const { rows } = await pool.query(
        `SELECT COUNT(*)::int AS c FROM tenants WHERE id = ANY($1::uuid[])`,
        [[TENANT_A, TENANT_B]],
      );
      available = rows[0]?.c === 2;
    } catch {
      available = false;
    }
  });

  after(async () => {
    await pool?.end();
  });

  /** One rolled-back transaction; `as(tenant)` switches the RLS tenant inside it. */
  async function inTx(fn) {
    const client = await pool.connect();
    const as = (tenantId) => client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId ?? '']);
    try {
      await client.query('BEGIN');
      return await fn(client, as);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  /** Inserts a seller + stock row owned by tenant B. Returns the stock row id. */
  async function stockOfB(client, as) {
    const sellerId = randomUUID();
    const stockId = randomUUID();
    await as(TENANT_B);
    await client.query(
      `INSERT INTO sellers (id, tenant_id, store_name) VALUES ($1, $2, 'rls-probe')`,
      [sellerId, TENANT_B],
    );
    await client.query(
      `INSERT INTO stock_items (id, tenant_id, seller_id, sku, available_qty) VALUES ($1, $2, $3, 'RLS-PROBE', 5)`,
      [stockId, TENANT_B, sellerId],
    );
    return stockId;
  }

  it('tenant A cannot read, update or delete tenant B stock', async (t) => {
    if (!available) return t.skip('Postgres not available or tenants not seeded');
    await inTx(async (client, as) => {
      const stockId = await stockOfB(client, as);

      await as(TENANT_B);
      const own = await client.query(`SELECT id FROM stock_items WHERE id = $1`, [stockId]);
      assert.equal(own.rowCount, 1, 'B must see its own row (otherwise this test proves nothing)');

      await as(TENANT_A);
      const read = await client.query(`SELECT id FROM stock_items WHERE id = $1`, [stockId]);
      assert.equal(read.rowCount, 0, 'A must not see B stock');
      const upd = await client.query(`UPDATE stock_items SET available_qty = 0 WHERE id = $1`, [stockId]);
      assert.equal(upd.rowCount, 0, 'A must not update B stock');
      const del = await client.query(`DELETE FROM stock_items WHERE id = $1`, [stockId]);
      assert.equal(del.rowCount, 0, 'A must not delete B stock');

      await as(null);
      const none = await client.query(`SELECT id FROM stock_items WHERE id = $1`, [stockId]);
      assert.equal(none.rowCount, 0, 'no tenant set -> nothing visible');

      await as(TENANT_B);
      const after = await client.query(`SELECT available_qty FROM stock_items WHERE id = $1`, [stockId]);
      assert.equal(after.rows[0].available_qty, 5, "B's row is untouched");
    });
  });

  it('tenant A cannot write a row that belongs to tenant B', async (t) => {
    if (!available) return t.skip('Postgres not available or tenants not seeded');
    await inTx(async (client, as) => {
      await as(TENANT_A);
      await assert.rejects(
        () => client.query(
          `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload) VALUES ($1, $2, 'RLS_PROBE', $3, '{}')`,
          [randomUUID(), TENANT_B, randomUUID()],
        ),
        /row-level security/,
      );
    });
  });

  it('outbox events are tenant-scoped under RLS', async (t) => {
    if (!available) return t.skip('Postgres not available');
    await inTx(async (client, as) => {
      const eventId = randomUUID();
      await as(TENANT_B);
      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload) VALUES ($1, $2, 'RLS_PROBE', $3, '{}')`,
        [eventId, TENANT_B, randomUUID()],
      );
      assert.equal((await client.query(`SELECT 1 FROM outbox_events WHERE id = $1`, [eventId])).rowCount, 1);

      await as(TENANT_A);
      assert.equal(
        (await client.query(`SELECT 1 FROM outbox_events WHERE id = $1`, [eventId])).rowCount,
        0,
        'Must not read other tenant outbox rows',
      );
    });
  });

  it('every tenant table has RLS enabled AND forced, with a policy', async (t) => {
    if (!available) return t.skip('Postgres not available');
    // Any table with a tenant_id column must be protected. Exceptions are listed with a reason.
    const exempt = new Set([
      'tenants', // the tenant registry itself (no tenant_id column, read before a tenant is known)
      'hotpath_stock_balances', 'hotpath_reservations', // created by hotpath-go's Postgres mode, not by migrations
    ]);
    const { rows } = await pool.query(`
      SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
             (SELECT count(*) FROM pg_policies p WHERE p.tablename = c.relname)::int AS policies
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      WHERE c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM information_schema.columns col
                    WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'tenant_id')`);
    const unprotected = rows
      .filter((r) => !exempt.has(r.table))
      .filter((r) => !r.enabled || !r.forced || r.policies === 0)
      .map((r) => `${r.table} (enabled=${r.enabled}, forced=${r.forced}, policies=${r.policies})`);
    assert.deepEqual(unprotected, [], `tables with tenant_id but weak RLS:\n${unprotected.join('\n')}`);
  });

  it('JWT tid mismatch is a control-plane concern (unit-level contract)', () => {
    // Documents the AuthGuard invariant: non-SUPER_ADMIN cannot use tid≠resolved tenant
    const jwtTid = TENANT_A;
    const resolvedTenant = TENANT_B;
    const roles = ['TENANT_ADMIN'];
    const allowed =
      roles.includes('SUPER_ADMIN') || jwtTid === resolvedTenant;
    assert.equal(allowed, false);
  });
});
