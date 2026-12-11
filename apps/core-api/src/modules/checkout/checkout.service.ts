import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, Optional } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { DomainEventType, PaymentIntentResult } from '@platform/contracts';
import { TenantContext } from '../../common/tenant.middleware';
import { InventoryService, StockLine } from '../inventory/inventory.service';
import { PaymentGatewayRegistry } from '../payment/payment.service';
import { TemporalClientService } from '../temporal/temporal.client';


/** Where the payment page sends the buyer back. STOREFRONT_URL may contain {slug}, e.g. https://{slug}.example.com */
function storefrontUrl(slug: string): string {
  const template = process.env.STOREFRONT_URL || 'http://{slug}.localhost:3000';
  return template.replace('{slug}', slug).replace(/\/$/, '');
}

export interface CheckoutItemInput {
  sellerId: string;
  sku: string;
  qty: number;
  /**
   * Optional: the price the buyer saw. The charged price always comes from the offer in the
   * database; if this is sent and differs, checkout answers 409 PRICE_CHANGED instead of charging.
   */
  unitPriceMinor?: number;
}

/** A cart line with its price, commission rate and seller checked against the catalog. */
interface PricedItem {
  sellerId: string;
  sku: string;
  qty: number;
  unitPriceMinor: number;
}

/** Commission for one sub-order, from the seller's rate at checkout time (basis points). */
export function splitCommission(subtotalMinor: number, commissionBps: number) {
  const commissionMinor = Math.floor((subtotalMinor * commissionBps) / 10000);
  return { commissionMinor, sellerNetMinor: subtotalMinor - commissionMinor };
}

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly paymentRegistry: PaymentGatewayRegistry,
    @Optional() private readonly temporal?: TemporalClientService,
  ) {}

  private validateItems(items: CheckoutItemInput[]) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new BadRequestException('items must be a non-empty array');
    }
    for (const item of items) {
      if (!item?.sellerId || !item?.sku) {
        throw new BadRequestException('each item needs sellerId and sku');
      }
      if (!Number.isInteger(item.qty) || item.qty <= 0) {
        throw new BadRequestException(`qty must be a positive integer (sku ${item.sku})`);
      }
      if (item.unitPriceMinor !== undefined && (!Number.isInteger(item.unitPriceMinor) || item.unitPriceMinor < 0)) {
        throw new BadRequestException(`unitPriceMinor must be a non-negative integer (sku ${item.sku})`);
      }
    }
  }

  /**
   * Prices the cart from the catalog (offers), and checks every line can be sold:
   * the offer exists and is active, its product is active, its seller is KYC-verified,
   * and it is priced in the store's currency. Runs BEFORE any stock is reserved.
   */
  private async priceCart(tenant: TenantContext, items: CheckoutItemInput[]) {
    const { rows } = await this.tenantDb.withTenantTransaction(tenant.id, (client) =>
      client.query(
        `SELECT o.seller_id, o.sku, o.price_minor, o.currency, o.status AS offer_status,
                p.status AS product_status, s.kyc_status, s.commission_bps
         FROM offers o
         JOIN products p ON p.tenant_id = o.tenant_id AND p.id = o.product_id
         JOIN sellers s ON s.tenant_id = o.tenant_id AND s.id = o.seller_id
         WHERE o.tenant_id = $1
           AND (o.seller_id, o.sku) IN (SELECT * FROM unnest($2::uuid[], $3::text[]))`,
        [tenant.id, items.map((i) => i.sellerId), items.map((i) => i.sku)],
      ),
    );
    const offerOf = new Map(rows.map((r: any) => [`${r.seller_id}:${r.sku}`, r]));
    const commissionBpsBySeller = new Map<string, number>();
    const priced: PricedItem[] = [];
    for (const item of items) {
      const o: any = offerOf.get(`${item.sellerId}:${item.sku}`);
      if (!o) throw new BadRequestException(`Not for sale in this store: seller ${item.sellerId}, SKU ${item.sku}`);
      if (o.kyc_status !== 'VERIFIED') throw new ConflictException(`Seller not verified yet: ${item.sellerId}`);
      if (o.offer_status !== 'ACTIVE' || o.product_status !== 'ACTIVE') {
        throw new ConflictException(`SKU ${item.sku} is no longer available`);
      }
      if (o.currency !== tenant.currency) {
        throw new ConflictException(`SKU ${item.sku} is priced in ${o.currency}, this store sells in ${tenant.currency}`);
      }
      const price = Number(o.price_minor);
      if (item.unitPriceMinor !== undefined && item.unitPriceMinor !== price) {
        throw new ConflictException({
          error: 'PRICE_CHANGED',
          message: `Price of SKU ${item.sku} is now ${price} (you saw ${item.unitPriceMinor})`,
          sku: item.sku,
          sellerId: item.sellerId,
          unitPriceMinor: price,
        });
      }
      commissionBpsBySeller.set(item.sellerId, Number(o.commission_bps));
      priced.push({ sellerId: item.sellerId, sku: item.sku, qty: item.qty, unitPriceMinor: price });
    }
    return { priced, commissionBpsBySeller };
  }

  async initiateCheckout(
    tenant: TenantContext,
    idempotencyKey: string,
    customerEmail: string,
    items: CheckoutItemInput[],
  ) {
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required');
    }
    this.validateItems(items);

    const distinctSellers = new Set(items.map((i) => i.sellerId));
    if (distinctSellers.size > tenant.maxSellersPerCart) {
      throw new BadRequestException(
        `Cart exceeds tenant limit of ${tenant.maxSellersPerCart} sellers`,
      );
    }

    // Prices, sellers and availability come from the catalog, never from the buyer.
    const { priced, commissionBpsBySeller } = await this.priceCart(tenant, items);
    items = priced;

    // Each line gets its order_items id now: it doubles as the hotpath-go reservation id.
    const lines: StockLine[] = items.map((i) => ({
      reservationId: uuidv7(),
      sellerId: i.sellerId,
      sku: i.sku,
      qty: i.qty,
    }));
    const attempted: StockLine[] = [];
    const releaseReserved = () => this.inventory.releaseReservations(tenant.id, attempted);

    try {
      for (const line of lines) {
        // Counted before the call: a timeout may still have reserved it, and releasing an
        // id that was never reserved is a harmless no-op.
        attempted.push(line);
        await this.inventory.reserve(tenant.id, line);
      }
    } catch (err) {
      await releaseReserved();
      throw err;
    }

    const orderGroupId = uuidv7();
    const totalAmountMinor = priced.reduce((sum, i) => sum + i.unitPriceMinor * i.qty, 0);

    try {
      await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
        // Each seller's rate (read with the prices above) is copied onto its sub-order:
        // later rate changes never alter what this order owes.
        await client.query(
          `INSERT INTO order_groups (id, tenant_id, idempotency_key, customer_email, total_amount_minor, currency, status, payment_provider)
           VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7)`,
          [
            orderGroupId,
            tenant.id,
            idempotencyKey,
            customerEmail,
            totalAmountMinor,
            tenant.currency,
            tenant.paymentProvider,
          ],
        );

        const sellerTotals = new Map<string, number>();
        for (const item of priced) {
          const current = sellerTotals.get(item.sellerId) || 0;
          sellerTotals.set(item.sellerId, current + item.unitPriceMinor * item.qty);
        }

        const subOrderIdBySeller = new Map<string, string>();
        for (const [sellerId, subtotalMinor] of sellerTotals.entries()) {
          const subOrderId = uuidv7();
          subOrderIdBySeller.set(sellerId, subOrderId);
          const commissionBps = commissionBpsBySeller.get(sellerId)!;
          const { commissionMinor, sellerNetMinor } = splitCommission(subtotalMinor, commissionBps);
          await client.query(
            `INSERT INTO sub_orders (id, tenant_id, order_group_id, seller_id, subtotal_minor, commission_bps, commission_minor, seller_net_minor, currency, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')`,
            [subOrderId, tenant.id, orderGroupId, sellerId, subtotalMinor, commissionBps, commissionMinor, sellerNetMinor, tenant.currency],
          );
        }

        for (const [idx, item] of priced.entries()) {
          await client.query(
            `INSERT INTO order_items (id, tenant_id, order_group_id, sub_order_id, seller_id, sku, qty, unit_price_minor, stock_status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'RESERVED')`,
            [lines[idx].reservationId, tenant.id, orderGroupId, subOrderIdBySeller.get(item.sellerId), item.sellerId, item.sku, item.qty, item.unitPriceMinor],
          );
        }

        await client.query(
          `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            uuidv7(),
            tenant.id,
            DomainEventType.ORDER_GROUP_CREATED,
            orderGroupId,
            JSON.stringify({ orderGroupId, totalAmountMinor, currency: tenant.currency }),
          ],
        );
      });
    } catch (err) {
      // Nothing was saved (the transaction rolled back), so give the Redis stock back.
      await releaseReserved();
      // order_groups is UNIQUE (tenant_id, idempotency_key): this key already placed an order.
      if ((err as { code?: string; constraint?: string })?.code === '23505') {
        throw new ConflictException('This Idempotency-Key was already used for another checkout; send a new one');
      }
      throw err;
    }

    let intent: PaymentIntentResult;
    try {
      const adapter = this.paymentRegistry.getAdapter(tenant.paymentProvider);
      intent = await adapter.createIntent({
        tenantId: tenant.id,
        orderGroupId,
        idempotencyKey,
        amountMinor: totalAmountMinor,
        currency: tenant.currency,
        customerEmail,
        customerName: customerEmail.split('@')[0],
        successUrl: `${storefrontUrl(tenant.slug)}/checkout/success`,
        failUrl: `${storefrontUrl(tenant.slug)}/checkout/fail`,
        cancelUrl: `${storefrontUrl(tenant.slug)}/checkout/cancel`,
      });
    } catch (err) {
      this.logger.error(`createIntent failed for order ${orderGroupId}: ${(err as Error).message}`);
      await this.failOrderBeforePayment(tenant.id, orderGroupId);
      throw new BadGatewayException('Payment provider unavailable; the order was cancelled, please retry');
    }

    await this.tenantDb.withTenantTransaction(tenant.id, (client) =>
      client.query(
        `UPDATE order_groups SET provider_intent_id = $1 WHERE id = $2 AND tenant_id = $3`,
        [intent.providerIntentId, orderGroupId, tenant.id],
      ),
    );

    // Payment session is ready: the workflow now waits for the payment result signal.
    // If Temporal is down this returns null and the reservation sweeper still expires the order.
    await this.temporal?.startCheckoutWorkflow({ orderGroupId });

    return {
      orderGroupId,
      tenant: tenant.slug,
      totalAmountMinor,
      currency: tenant.currency,
      payment: intent,
    };
  }

  /** The payment session could not be created: mark the order FAILED and give its stock back. */
  private async failOrderBeforePayment(tenantId: string, orderGroupId: string) {
    const released = await this.tenantDb.withTenantTransaction(tenantId, async (client) => {
      const upd = await client.query(
        `UPDATE order_groups SET status = 'FAILED', updated_at = NOW(), version = version + 1
         WHERE id = $1 AND tenant_id = $2 AND status = 'PENDING'`,
        [orderGroupId, tenantId],
      );
      if (upd.rowCount === 0) return [];
      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [uuidv7(), tenantId, 'ORDER_CANCELLED', orderGroupId,
          JSON.stringify({ orderGroupId, reason: 'PAYMENT_INIT_FAILED' })],
      );
      return this.inventory.settleReservedItems(client, tenantId, orderGroupId, 'RELEASED');
    });
    await this.inventory.releaseReservations(tenantId, released);
  }
}
