import { Inject, Injectable, Logger } from "@nestjs/common";
import { Pool } from "pg";

export const PG_POOL = "PG_POOL";

export interface OutboxDispatchResult {
  claimed: number;
  published: number;
  failed: number;
}

@Injectable()
export class OutboxRelayService {
  private readonly logger = new Logger(OutboxRelayService.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  async relayBatch(
    tenantId: string,
    batchSize = 50,
    publisher?: (event: {
      id: string;
      tenant_id: string;
      event_type: string;
      aggregate_id: string;
      payload: unknown;
    }) => Promise<void>,
  ): Promise<OutboxDispatchResult> {
    const client = await this.pool.connect();
    let claimed = 0;
    let published = 0;
    let failed = 0;

    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

      const { rows } = await client.query(
        `SELECT id, tenant_id, event_type, aggregate_id, payload
         FROM outbox_events
         WHERE tenant_id = $1
           AND published = FALSE
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [tenantId, batchSize],
      );

      claimed = rows.length;

      for (const row of rows) {
        try {
          if (publisher) {
            await publisher(row);
          }

          await client.query(
            `UPDATE outbox_events
             SET published = TRUE,
                 published_at = NOW()
             WHERE id = $1
               AND tenant_id = $2`,
            [row.id, tenantId],
          );
          published += 1;
        } catch (err) {
          failed += 1;
          this.logger.warn(
            `Outbox event ${row.id} (${row.event_type}) failed to publish: ${(err as Error).message}`,
          );
        }
      }

      await client.query("COMMIT");
      return { claimed, published, failed };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
