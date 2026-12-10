import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { InventoryService, StockLine } from '../inventory/inventory.service';

/**
 * Cancels checkouts nobody paid for and gives their reserved stock back.
 *
 * An order stays PENDING while the customer is on the payment page. If no payment result
 * arrives within PENDING_ORDER_TTL_MINUTES, it is CANCELLED and its order_items are RELEASED.
 * A payment that arrives later is not lost: the webhook sees a CANCELLED order and raises
 * LATE_PAYMENT_REVIEW for finance.
 *
 * Safe with several API replicas: rows are taken with FOR UPDATE SKIP LOCKED, so two sweepers
 * (or a sweeper and a webhook) never process the same order at the same time.
 */
@Injectable()
export class ReservationSweeperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ReservationSweeperService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
  ) {}

  get ttlMinutes(): number {
    const v = Number(process.env.PENDING_ORDER_TTL_MINUTES);
    return Number.isFinite(v) && v > 0 ? v : 30;
  }

  onModuleInit() {
    if (process.env.ORDER_EXPIRY_SWEEP_ENABLED === 'false') {
      this.logger.log('Order expiry sweeper disabled (ORDER_EXPIRY_SWEEP_ENABLED=false)');
      return;
    }
    const seconds = Number(process.env.ORDER_EXPIRY_SWEEP_SECONDS) || 60;
    this.timer = setInterval(() => void this.tick(), seconds * 1000);
    this.timer.unref(); // never keeps the process alive on shutdown
    this.logger.log(`Order expiry sweeper: every ${seconds}s, PENDING orders older than ${this.ttlMinutes} min`);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return; // previous run still going
    this.running = true;
    try {
      const { expiredCount } = await this.sweepAllTenants();
      if (expiredCount > 0) this.logger.log(`Expired ${expiredCount} unpaid order(s), stock released`);
    } catch (err) {
      this.logger.error(`Order expiry sweep failed: ${(err as Error).message}`);
    } finally {
      this.running = false;
    }
  }

  async sweepAllTenants(): Promise<{ expiredCount: number; orderGroupIds: string[] }> {
    // tenants has no RLS: listing ids is fine; all order work below is tenant-scoped.
    const { rows } = await this.pool.query(`SELECT id FROM tenants WHERE status = 'ACTIVE'`);
    const orderGroupIds: string[] = [];
    for (const row of rows) {
      try {
        orderGroupIds.push(...(await this.sweepTenant(String(row.id))));
      } catch (err) {
        this.logger.error(`Sweep failed for tenant ${row.id}: ${(err as Error).message}`);
      }
    }
    return { expiredCount: orderGroupIds.length, orderGroupIds };
  }

  async sweepTenant(tenantId: string, batchSize = 100): Promise<string[]> {
    const restock: StockLine[] = [];
    const expired = await this.tenantDb.withTenantTransaction(tenantId, async (client) => {
      const { rows } = await client.query(
        `SELECT id FROM order_groups
         WHERE tenant_id = $1 AND status = 'PENDING'
           AND created_at < NOW() - ($2::float8 * INTERVAL '1 minute')
         ORDER BY created_at
         LIMIT $3
         FOR UPDATE SKIP LOCKED`,
        [tenantId, this.ttlMinutes, batchSize],
      );
      const ids: string[] = [];
      for (const row of rows) {
        const orderGroupId = String(row.id);
        await client.query(
          `UPDATE order_groups SET status = 'CANCELLED', updated_at = NOW(), version = version + 1
           WHERE id = $1 AND tenant_id = $2`,
          [orderGroupId, tenantId],
        );
        await client.query(
          `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
           VALUES ($1, $2, $3, $4, $5)`,
          [uuidv7(), tenantId, 'ORDER_CANCELLED', orderGroupId,
            JSON.stringify({ orderGroupId, reason: 'RESERVATION_EXPIRED' })],
        );
        restock.push(...(await this.inventory.settleReservedItems(client, tenantId, orderGroupId, 'RELEASED')));
        ids.push(orderGroupId);
      }
      return ids;
    });
    // After COMMIT, like every other release path.
    await this.inventory.releaseReservations(tenantId, restock);
    return expired;
  }
}
