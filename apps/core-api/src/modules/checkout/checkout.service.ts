import { Injectable, BadRequestException } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { DomainEventType } from '@platform/contracts';
import { TenantContext } from '../../common/tenant.middleware';
import { InventoryService } from '../inventory/inventory.service';
import { PaymentGatewayRegistry } from '../payment/payment.service';
import { LedgerService } from '../ledger/ledger.service';

export interface CheckoutItemInput {
  sellerId: string;
  sku: string;
  qty: number;
  unitPriceMinor: number;
}

@Injectable()
export class CheckoutService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly paymentRegistry: PaymentGatewayRegistry,
    private readonly ledger: LedgerService,
  ) {}

  async initiateCheckout(
    tenant: TenantContext,
    idempotencyKey: string,
    customerEmail: string,
    items: CheckoutItemInput[],
  ) {
    if (!idempotencyKey) {
      throw new BadRequestException('Idempotency-Key header is required');
    }

    const distinctSellers = new Set(items.map((i) => i.sellerId));
    if (distinctSellers.size > tenant.maxSellersPerCart) {
      throw new BadRequestException(
        `Cart exceeds tenant limit of ${tenant.maxSellersPerCart} sellers`,
      );
    }

    const reservedItems: CheckoutItemInput[] = [];
    try {
      for (const item of items) {
        await this.inventory.reserveAtomic(tenant.id, item.sellerId, item.sku, item.qty);
        reservedItems.push(item);
      }
    } catch (err) {
      for (const reserved of reservedItems) {
        await this.inventory.releaseAtomic(
          tenant.id,
          reserved.sellerId,
          reserved.sku,
          reserved.qty,
        );
      }
      throw err;
    }

    const orderGroupId = uuidv7();
    const totalAmountMinor = items.reduce((sum, i) => sum + i.unitPriceMinor * i.qty, 0);

    await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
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
      for (const item of items) {
        const current = sellerTotals.get(item.sellerId) || 0;
        sellerTotals.set(item.sellerId, current + item.unitPriceMinor * item.qty);
      }

      for (const [sellerId, subtotalMinor] of sellerTotals.entries()) {
        await client.query(
          `INSERT INTO sub_orders (id, tenant_id, order_group_id, seller_id, subtotal_minor, currency, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')`,
          [uuidv7(), tenant.id, orderGroupId, sellerId, subtotalMinor, tenant.currency],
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

    const adapter = this.paymentRegistry.getAdapter(tenant.paymentProvider);
    const intent = await adapter.createIntent({
      tenantId: tenant.id,
      orderGroupId,
      idempotencyKey,
      amountMinor: totalAmountMinor,
      currency: tenant.currency,
      customerEmail,
      customerName: customerEmail.split('@')[0],
      successUrl: `http://${tenant.slug}.localhost:3000/checkout/success`,
      failUrl: `http://${tenant.slug}.localhost:3000/checkout/fail`,
      cancelUrl: `http://${tenant.slug}.localhost:3000/checkout/cancel`,
    });

    await this.tenantDb.withTenantTransaction(tenant.id, (client) =>
      client.query(
        `UPDATE order_groups SET provider_intent_id = $1 WHERE id = $2 AND tenant_id = $3`,
        [intent.providerIntentId, orderGroupId, tenant.id],
      ),
    );

    return {
      orderGroupId,
      tenant: tenant.slug,
      totalAmountMinor,
      currency: tenant.currency,
      payment: intent,
    };
  }

  async confirmOrderPayment(tenant: TenantContext, orderGroupId: string, commissionBps = 1000) {
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const orderRes = await client.query(
        `SELECT id, total_amount_minor, currency, status FROM order_groups WHERE id = $1 FOR UPDATE`,
        [orderGroupId],
      );
      if (orderRes.rowCount === 0) throw new BadRequestException('OrderGroup not found');
      const order = orderRes.rows[0];
      if (order.status === 'CONFIRMED') return { status: 'ALREADY_CONFIRMED' };

      await client.query(
        `UPDATE order_groups SET status = 'CONFIRMED', updated_at = NOW(), version = version + 1 WHERE id = $1`,
        [orderGroupId],
      );

      const subRes = await client.query(
        `SELECT id, seller_id, subtotal_minor FROM sub_orders WHERE order_group_id = $1`,
        [orderGroupId],
      );

      const ledgerLines: Array<{
        accountCode: string;
        direction: 'DEBIT' | 'CREDIT';
        amountMinor: number;
      }> = [
        {
          accountCode: 'customer_funds_clearing',
          direction: 'DEBIT',
          amountMinor: Number(order.total_amount_minor),
        },
      ];

      for (const sub of subRes.rows) {
        const subtotal = Number(sub.subtotal_minor);
        const commission = Math.floor((subtotal * commissionBps) / 10000);
        const sellerNet = subtotal - commission;

        await client.query(
          `UPDATE sub_orders SET status = 'CONFIRMED', commission_minor = $1, seller_net_minor = $2 WHERE id = $3`,
          [commission, sellerNet, sub.id],
        );

        if (commission > 0) {
          ledgerLines.push({
            accountCode: 'platform_commission_revenue',
            direction: 'CREDIT',
            amountMinor: commission,
          });
        }
        if (sellerNet > 0) {
          ledgerLines.push({
            accountCode: `seller_payable:${sub.seller_id}`,
            direction: 'CREDIT',
            amountMinor: sellerNet,
          });
        }
      }

      const journalId = await this.ledger.postJournalEntry(client, {
        tenantId: tenant.id,
        referenceType: 'ORDER_CONFIRMED',
        referenceId: orderGroupId,
        description: `OrderGroup ${orderGroupId} confirmed`,
        currency: order.currency,
        lines: ledgerLines,
      });

      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          uuidv7(),
          tenant.id,
          DomainEventType.ORDER_CONFIRMED,
          orderGroupId,
          JSON.stringify({ orderGroupId, journalId }),
        ],
      );

      return { status: 'CONFIRMED', orderGroupId, journalId };
    });
  }
}
