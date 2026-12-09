import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { CurrencyCode, DomainEventType } from '@platform/contracts';
import { TenantContext } from '../../common/tenant.middleware';
import { InventoryService } from '../inventory/inventory.service';
import { LedgerPostingLine, LedgerService } from '../ledger/ledger.service';

export interface WebhookEventInput {
  provider: 'stripe' | 'sslcommerz';
  eventType: string;
  orderGroupId: string;
  eventId?: string;
}

export interface RefundOrderInput {
  orderGroupId: string;
  reason?: string;
  restoreStock?: boolean;
  sku?: string;
  sellerId?: string;
  qty?: number;
}

export interface SellerPayoutInput {
  sellerId: string;
  amountMinor: number;
  payoutReference?: string;
}

@Injectable()
export class SettlementService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly ledger: LedgerService,
  ) {}

  private normalizeCurrency(raw: string | null | undefined, fallback: string): CurrencyCode {
    const val = String(raw || fallback || 'USD').toUpperCase();
    return val === 'BDT' ? 'BDT' : 'USD';
  }

  async handlePaymentWebhook(tenant: TenantContext, input: WebhookEventInput) {
    if (!input.orderGroupId) {
      throw new BadRequestException('orderGroupId is required');
    }

    const normalizedType = String(input.eventType || '').toUpperCase();
    const isFailureOrRefund =
      normalizedType.includes('FAIL') ||
      normalizedType.includes('CANCEL') ||
      normalizedType.includes('REFUND');

    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const orderRes = await client.query(
        `SELECT id, total_amount_minor, currency, status
         FROM order_groups
         WHERE id = $1 AND tenant_id = $2`,
        [input.orderGroupId, tenant.id],
      );

      if (orderRes.rows.length === 0) {
        throw new NotFoundException(`Order ${input.orderGroupId} not found for tenant`);
      }

      const order = orderRes.rows[0];
      const currentStatus = String(order.status || 'PENDING');

      if (isFailureOrRefund) {
        const nextStatus = currentStatus === 'CONFIRMED' ? 'REFUNDED' : 'CANCELLED';
        await client.query(
          `UPDATE order_groups SET status = $1 WHERE id = $2 AND tenant_id = $3`,
          [nextStatus, input.orderGroupId, tenant.id],
        );
        await client.query(
          `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            uuidv7(),
            tenant.id,
            DomainEventType.ORDER_CANCELLED || 'ORDER_CANCELLED',
            input.orderGroupId,
            JSON.stringify({
              orderGroupId: input.orderGroupId,
              provider: input.provider,
              eventType: input.eventType,
              status: nextStatus,
            }),
          ],
        );

        return {
          orderGroupId: input.orderGroupId,
          provider: input.provider,
          eventType: input.eventType,
          status: nextStatus,
        };
      }

      if (currentStatus === 'CONFIRMED') {
        return {
          orderGroupId: input.orderGroupId,
          provider: input.provider,
          eventType: input.eventType,
          status: 'ALREADY_CONFIRMED',
        };
      }

      const totalAmountMinor = Number(order.total_amount_minor || 0);
      const currency = this.normalizeCurrency(order.currency, tenant.currency);

      const subRes = await client.query(
        `SELECT seller_id, subtotal_minor FROM sub_orders WHERE order_group_id = $1 AND tenant_id = $2`,
        [input.orderGroupId, tenant.id],
      );

      const lines: LedgerPostingLine[] = [
        {
          accountCode: 'customer_funds_clearing',
          direction: 'DEBIT',
          amountMinor: totalAmountMinor,
        },
      ];

      let allocatedCredits = 0;
      for (const row of subRes.rows) {
        const subAmt = Number(row.subtotal_minor || 0);
        const commission = Math.floor(subAmt * 0.1);
        const sellerShare = subAmt - commission;
        lines.push({
          accountCode: `seller_payable:${row.seller_id}`,
          direction: 'CREDIT',
          amountMinor: sellerShare,
        });
        lines.push({
          accountCode: 'platform_commission_revenue',
          direction: 'CREDIT',
          amountMinor: commission,
        });
        allocatedCredits += sellerShare + commission;
      }

      if (allocatedCredits === 0 && totalAmountMinor > 0) {
        const commission = Math.floor(totalAmountMinor * 0.1);
        lines.push({
          accountCode: 'platform_commission_revenue',
          direction: 'CREDIT',
          amountMinor: totalAmountMinor - commission,
        });
        lines.push({
          accountCode: 'platform_fee_clearing',
          direction: 'CREDIT',
          amountMinor: commission,
        });
      }

      const journalId = await this.ledger.postJournalEntry(client, {
        tenantId: tenant.id,
        referenceType: 'ORDER_CONFIRMED',
        referenceId: input.orderGroupId,
        description: `Webhook confirmation via ${input.provider} (${input.eventType})`,
        currency,
        lines,
      });

      await client.query(
        `UPDATE order_groups SET status = 'CONFIRMED' WHERE id = $1 AND tenant_id = $2`,
        [input.orderGroupId, tenant.id],
      );

      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          uuidv7(),
          tenant.id,
          DomainEventType.ORDER_CONFIRMED,
          input.orderGroupId,
          JSON.stringify({
            orderGroupId: input.orderGroupId,
            journalId,
            provider: input.provider,
            eventType: input.eventType,
          }),
        ],
      );

      return {
        orderGroupId: input.orderGroupId,
        provider: input.provider,
        eventType: input.eventType,
        status: 'CONFIRMED',
        journalId,
      };
    });
  }

  async refundOrder(tenant: TenantContext, input: RefundOrderInput) {
    if (!input.orderGroupId) {
      throw new BadRequestException('orderGroupId is required');
    }

    const result = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const orderRes = await client.query(
        `SELECT id, total_amount_minor, currency, status
         FROM order_groups
         WHERE id = $1 AND tenant_id = $2`,
        [input.orderGroupId, tenant.id],
      );

      if (orderRes.rows.length === 0) {
        throw new NotFoundException(`Order ${input.orderGroupId} not found for tenant`);
      }

      const order = orderRes.rows[0];
      const currentStatus = String(order.status || 'PENDING');

      if (currentStatus === 'REFUNDED') {
        return {
          orderGroupId: input.orderGroupId,
          status: 'ALREADY_CANCELLED',
          journalId: null,
        };
      }

      const totalAmountMinor = Number(order.total_amount_minor || 0);
      const currency = this.normalizeCurrency(order.currency, tenant.currency);
      let journalId: string | null = null;

      if (currentStatus === 'CONFIRMED' && totalAmountMinor > 0) {
        const subRes = await client.query(
          `SELECT seller_id, subtotal_minor FROM sub_orders WHERE order_group_id = $1 AND tenant_id = $2`,
          [input.orderGroupId, tenant.id],
        );

        const lines: LedgerPostingLine[] = [];
        let totalDebits = 0;

        for (const row of subRes.rows) {
          const subAmt = Number(row.subtotal_minor || 0);
          const commission = Math.floor(subAmt * 0.1);
          const sellerShare = subAmt - commission;
          lines.push({
            accountCode: `seller_payable:${row.seller_id}`,
            direction: 'DEBIT',
            amountMinor: sellerShare,
          });
          lines.push({
            accountCode: 'platform_commission_revenue',
            direction: 'DEBIT',
            amountMinor: commission,
          });
          totalDebits += sellerShare + commission;
        }

        if (totalDebits === 0) {
          const commission = Math.floor(totalAmountMinor * 0.1);
          lines.push({
            accountCode: 'platform_commission_revenue',
            direction: 'DEBIT',
            amountMinor: totalAmountMinor - commission,
          });
          lines.push({
            accountCode: 'platform_fee_clearing',
            direction: 'DEBIT',
            amountMinor: commission,
          });
          totalDebits = totalAmountMinor;
        }

        lines.push({
          accountCode: 'customer_funds_clearing',
          direction: 'CREDIT',
          amountMinor: totalDebits,
        });

        journalId = await this.ledger.postJournalEntry(client, {
          tenantId: tenant.id,
          referenceType: 'REFUND_ISSUED',
          referenceId: input.orderGroupId,
          description: `Refund issued (${input.reason || 'CUSTOMER_REQUEST'})`,
          currency,
          lines,
        });
      }

      await client.query(
        `UPDATE order_groups SET status = 'CANCELLED' WHERE id = $1 AND tenant_id = $2`,
        [input.orderGroupId, tenant.id],
      );

      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          uuidv7(),
          tenant.id,
          DomainEventType.ORDER_CANCELLED || 'ORDER_REFUNDED',
          input.orderGroupId,
          JSON.stringify({
            orderGroupId: input.orderGroupId,
            journalId,
            reason: input.reason || 'CUSTOMER_REQUEST',
          }),
        ],
      );

      return {
        orderGroupId: input.orderGroupId,
        status: 'CANCELLED',
        journalId,
        refundedAmountMinor: totalAmountMinor,
        currency,
      };
    });

    if (input.restoreStock && input.sellerId && input.sku) {
      const qty = Math.max(1, Number(input.qty) || 1);
      await this.inventory.releaseAtomic(tenant.id, input.sellerId, input.sku, qty);
    }

    return result;
  }

  async settleSellerPayout(tenant: TenantContext, input: SellerPayoutInput) {
    if (!input.sellerId) {
      throw new BadRequestException('sellerId is required');
    }

    const amountMinor = Number(input.amountMinor || 0);
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      throw new BadRequestException('amountMinor must be a positive integer');
    }

    const payoutId = uuidv7();
    const reference = input.payoutReference?.trim() || `payout-${payoutId.slice(0, 8)}`;
    const currency = this.normalizeCurrency(tenant.currency, 'USD');

    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const journalId = await this.ledger.postJournalEntry(client, {
        tenantId: tenant.id,
        referenceType: 'PAYOUT_SETTLED',
        referenceId: payoutId,
        description: `Seller payout settlement (${reference})`,
        currency,
        lines: [
          {
            accountCode: `seller_payable:${input.sellerId}`,
            direction: 'DEBIT',
            amountMinor,
          },
          {
            accountCode: 'seller_payout_clearing',
            direction: 'CREDIT',
            amountMinor,
          },
        ],
      });

      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          uuidv7(),
          tenant.id,
          DomainEventType.PAYOUT_SETTLED || 'SELLER_PAYOUT_SETTLED',
          payoutId,
          JSON.stringify({
            payoutId,
            sellerId: input.sellerId,
            amountMinor,
            currency,
            journalId,
            reference,
          }),
        ],
      );

      return {
        payoutId,
        sellerId: input.sellerId,
        amountMinor,
        currency,
        journalId,
        reference,
        status: 'SETTLED',
      };
    });
  }
}
