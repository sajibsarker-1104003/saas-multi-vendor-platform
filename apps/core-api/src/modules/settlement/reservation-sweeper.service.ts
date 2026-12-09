import { HotpathClientService } from "./hotpath-client.service";
import { Optional, Inject, Injectable, Logger  } from "@nestjs/common";
import { Pool } from "pg";

export const PG_POOL = "PG_POOL";

@Injectable()
export class ReservationSweeperService {
  private readonly logger = new Logger(ReservationSweeperService.name);

  constructor(@Inject(PG_POOL) private readonly pool: Pool, @Optional() private readonly hotpathClient?: HotpathClientService) {}

  async sweepStalePendingOrders(params: {
    tenantId: string;
    olderThanMinutes?: number;
    releaseStock?: (orderGroupId: string, tenantSlug?: string) => Promise<void>;
    tenantSlug?: string;
  }): Promise<{ sweptCount: number; orderGroupIds: string[] }> {
    const olderThanMinutes = params.olderThanMinutes ?? 15;
    const client = await this.pool.connect();
    const sweptIds: string[] = [];

    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [params.tenantId]);

      const { rows } = await client.query(
        `UPDATE order_groups
         SET status = 'CANCELLED',
             updated_at = NOW(),
             version = version + 1
         WHERE tenant_id = $1
           AND status = 'PENDING'
           AND created_at <= NOW() - ($2::text || ' minutes')::interval
         RETURNING id`,
        [params.tenantId, olderThanMinutes],
      );

      for (const row of rows) {
        sweptIds.push(row.id);
        if (params.releaseStock) {
          try {
            await params.releaseStock(row.id, params.tenantSlug);
          } catch (err) {
            this.logger.warn(
              `Failed to release stock for swept order ${row.id}: ${(err as Error).message}`,
            );
          }
        }
      }

      await client.query("COMMIT");
      return { sweptCount: sweptIds.length, orderGroupIds: sweptIds };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
