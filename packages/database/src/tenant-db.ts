import { Pool, PoolClient } from 'pg';

export class TenantDatabase {
  constructor(private readonly pool: Pool) {}

  async withTenantTransaction<T>(
    tenantId: string,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (!tenantId) {
      throw new Error('SECURITY_VIOLATION: Missing tenantId for database session');
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
