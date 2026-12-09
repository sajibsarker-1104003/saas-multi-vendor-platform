import { Inject, Injectable } from "@nestjs/common";
import { Pool } from "pg";

export const PG_POOL = "PG_POOL";

@Injectable()
export class IdempotentConsumerService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async runOnce<T>(params: {
    eventId: string;
    consumerGroup: string;
    tenantId: string;
    eventType: string;
    handler: () => Promise<T>;
  }): Promise<{ deduplicated: boolean; result?: T }> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [params.tenantId]);

      const inserted = await client.query(
        `INSERT INTO processed_events (event_id, consumer_group, tenant_id, event_type)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id, consumer_group) DO NOTHING
         RETURNING event_id`,
        [params.eventId, params.consumerGroup, params.tenantId, params.eventType],
      );

      if (inserted.rowCount === 0) {
        await client.query("ROLLBACK");
        return { deduplicated: true };
      }

      const result = await params.handler();
      await client.query("COMMIT");
      return { deduplicated: false, result };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
