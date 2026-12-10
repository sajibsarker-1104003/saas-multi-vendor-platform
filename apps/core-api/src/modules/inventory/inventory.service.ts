import { Injectable, ConflictException, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { PoolClient } from 'pg';

/** One order line whose Redis reservation changes state. */
export interface StockLine {
  sellerId: string;
  sku: string;
  qty: number;
}

const ATOMIC_RESERVE_LUA = `
local current = tonumber(redis.call('GET', KEYS[1]) or '-1')
local qty = tonumber(ARGV[1])
if current < qty then
  return -1
end
return redis.call('DECRBY', KEYS[1], qty)
`;

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(private readonly redis: Redis) {}

  private stockKey(tenantId: string, sellerId: string, sku: string): string {
    return `stock:${tenantId}:${sellerId}:${sku}`;
  }

  async seedHotStock(tenantId: string, sellerId: string, sku: string, qty: number): Promise<void> {
    await this.redis.set(this.stockKey(tenantId, sellerId, sku), qty);
  }

  async reserveAtomic(
    tenantId: string,
    sellerId: string,
    sku: string,
    qty: number,
  ): Promise<number> {
    const key = this.stockKey(tenantId, sellerId, sku);
    const remaining = Number(await this.redis.eval(ATOMIC_RESERVE_LUA, 1, key, qty));

    if (remaining < 0) {
      throw new ConflictException(`Insufficient stock for SKU ${sku}`);
    }
    return remaining;
  }

  async releaseAtomic(
    tenantId: string,
    sellerId: string,
    sku: string,
    qty: number,
  ): Promise<number> {
    const key = this.stockKey(tenantId, sellerId, sku);
    return this.redis.incrby(key, qty);
  }

  /**
   * Moves an order's RESERVED lines to COMMITTED (paid) or RELEASED (given back), inside the
   * caller's DB transaction. Only lines still RESERVED change, so calling it twice is harmless.
   * Returns the lines that changed: for RELEASED, the caller must pass them to restock()
   * AFTER the transaction commits.
   */
  async settleReservedItems(
    client: PoolClient,
    tenantId: string,
    orderGroupId: string,
    to: 'COMMITTED' | 'RELEASED',
  ): Promise<StockLine[]> {
    const { rows } = await client.query(
      `UPDATE order_items SET stock_status = $1, updated_at = NOW()
       WHERE tenant_id = $2 AND order_group_id = $3 AND stock_status = 'RESERVED'
       RETURNING seller_id, sku, qty`,
      [to, tenantId, orderGroupId],
    );
    return rows.map((r) => ({ sellerId: String(r.seller_id), sku: String(r.sku), qty: Number(r.qty) }));
  }

  /**
   * Gives released stock back in Redis. Runs after the DB commit: if the process dies in
   * between, stock is under-counted (safe) rather than double-counted (oversell).
   */
  async restock(tenantId: string, lines: StockLine[]): Promise<void> {
    for (const line of lines) {
      try {
        await this.releaseAtomic(tenantId, line.sellerId, line.sku, line.qty);
      } catch (err) {
        this.logger.error(
          `Restock failed for ${line.sellerId}/${line.sku} x${line.qty}: ${(err as Error).message}`,
        );
      }
    }
  }
}
