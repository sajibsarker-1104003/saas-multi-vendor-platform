import { ConflictException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { PoolClient } from 'pg';
import { HotpathClientService } from '../settlement/hotpath-client.service';

/**
 * One order line's stock reservation. reservationId is the order_items.id: hotpath-go remembers
 * exactly how much that id took, so release/commit never depend on a quantity sent later.
 */
export interface StockLine {
  reservationId: string;
  sellerId: string;
  sku: string;
  qty: number;
}

/** hotpath-go stock key for a seller's SKU: hotpath:stock:<tenant>:<sellerId>:<sku> */
export const offerIdOf = (sellerId: string, sku: string) => `${sellerId}:${sku}`;

/**
 * Stock lives in ONE place: hotpath-go (Redis + atomic Lua). This service is core-api's only
 * door to it; nothing in core-api touches stock keys directly.
 */
@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(private readonly hotpath: HotpathClientService) {}

  /** Takes stock for one line, or throws: 409 not enough / unknown item, 503 stock service down. */
  async reserve(tenantId: string, line: StockLine): Promise<void> {
    const res = await this.hotpath.reserveStock({
      reservationId: line.reservationId,
      tenantId,
      offerId: offerIdOf(line.sellerId, line.sku),
      quantity: line.qty,
    });
    if (res.reserved) return;
    if (res.reason === 'INSUFFICIENT_STOCK') {
      throw new ConflictException(`Insufficient stock for SKU ${line.sku}`);
    }
    if (res.reason === 'UNKNOWN_OFFER') {
      throw new ConflictException(`SKU ${line.sku} is not stocked`);
    }
    // Anything else (service down, timeout, auth, Redis error) is our problem, not the buyer's.
    this.logger.error(`Reserve failed for ${line.reservationId}: ${res.reason}`);
    throw new ServiceUnavailableException('Stock service unavailable, please retry');
  }

  /**
   * Moves an order's RESERVED lines to COMMITTED (paid) or RELEASED (given back), inside the
   * caller's DB transaction. Only lines still RESERVED change, so calling it twice is harmless.
   * The caller passes the returned lines to commitReservations / releaseReservations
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
       RETURNING id, seller_id, sku, qty`,
      [to, tenantId, orderGroupId],
    );
    return rows.map((r) => ({
      reservationId: String(r.id),
      sellerId: String(r.seller_id),
      sku: String(r.sku),
      qty: Number(r.qty),
    }));
  }

  /**
   * Gives reservations back. Runs after the DB commit: if it fails, stock is under-counted
   * (safe) rather than double-counted (oversell). Failures are logged for reconciliation.
   */
  async releaseReservations(tenantId: string, lines: StockLine[]): Promise<void> {
    for (const line of lines) {
      const res = await this.hotpath.releaseStock({
        reservationId: line.reservationId,
        tenantId,
        offerId: offerIdOf(line.sellerId, line.sku),
        quantity: line.qty,
      });
      // RESERVATION_NOT_FOUND is expected when the reserve itself never happened (e.g. a timeout).
      if (!res.reserved && res.reason !== 'RESERVATION_NOT_FOUND') {
        this.logger.error(`Release failed for ${line.reservationId} (${line.sku} x${line.qty}): ${res.reason}`);
      }
    }
  }

  /** Paid: the reservations become final sales in hotpath-go (they can no longer be released). */
  async commitReservations(tenantId: string, lines: StockLine[]): Promise<void> {
    for (const line of lines) {
      const res = await this.hotpath.commitStock({
        reservationId: line.reservationId,
        tenantId,
        offerId: offerIdOf(line.sellerId, line.sku),
        quantity: line.qty,
      });
      if (!res.reserved) {
        // Stock was already taken at reserve time, so the sale is safe; the reservation id
        // just expires on its own in hotpath-go (24h).
        this.logger.warn(`Commit not confirmed for ${line.reservationId}: ${res.reason}`);
      }
    }
  }

  /** Returned goods back on sale, once per idempotencyKey (a refund calling twice adds once). */
  async returnToStock(tenantId: string, idempotencyKey: string, sellerId: string, sku: string, qty: number) {
    const res = await this.hotpath.restockStock({
      reservationId: idempotencyKey,
      tenantId,
      offerId: offerIdOf(sellerId, sku),
      quantity: qty,
    });
    if (!res.reserved) {
      this.logger.error(`Restock failed for ${sku} x${qty} (${idempotencyKey}): ${res.reason}`);
    }
    return res;
  }

  /**
   * A seller adds (+) or removes (-) stock. requestId makes a retried request count once.
   * Returns the new stock. 409 when removing more than is on sale, 503 when hotpath is down.
   */
  async adjust(tenantId: string, sellerId: string, sku: string, delta: number, requestId: string): Promise<number> {
    const res = await this.hotpath.adjustStock({
      reservationId: `stock-adjust:${sellerId}:${requestId}`,
      tenantId,
      offerId: offerIdOf(sellerId, sku),
      quantity: delta,
    });
    if (res.reserved) return res.remainingStock;
    if (res.reason === 'INSUFFICIENT_STOCK') {
      throw new ConflictException(`Only ${res.remainingStock} of SKU ${sku} on sale; cannot remove ${-delta}`);
    }
    this.logger.error(`Stock adjust failed for ${sellerId}:${sku}: ${res.reason}`);
    throw new ServiceUnavailableException('Stock service unavailable, please retry');
  }

  /** Units on sale now; 0 when never stocked; null when hotpath cannot be reached (unknown). */
  async available(tenantId: string, sellerId: string, sku: string): Promise<number | null> {
    const res = await this.hotpath.getStock({ tenantId, offerId: offerIdOf(sellerId, sku) });
    if (res.reserved) return res.remainingStock;
    if (res.reason === 'UNKNOWN_OFFER') return 0;
    return null;
  }
}
