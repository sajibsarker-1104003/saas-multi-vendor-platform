import { Injectable, ConflictException } from '@nestjs/common';
import Redis from 'ioredis';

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
}
