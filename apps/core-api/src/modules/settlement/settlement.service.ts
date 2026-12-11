import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { PoolClient } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import {
  CurrencyCode,
  DomainEventType,
  PaymentGatewayName,
  WebhookVerificationResult,
} from '@platform/contracts';
import { TenantContext } from '../../common/tenant.middleware';
import { InventoryService, StockLine } from '../inventory/inventory.service';
import { LedgerPostingLine, LedgerService } from '../ledger/ledger.service';
import { PaymentGatewayRegistry } from '../payment/payment.service';
import { TemporalClientService } from '../temporal/temporal.client';

/** Dev-only simulator input (the old unsigned webhook body). */
export interface SimulatePaymentInput {
  provider: PaymentGatewayName;
  eventType: string;
  orderGroupId: string;
  eventId?: string;
}

export interface WebhookResponse {
  received: true;
  status: string;
  orderGroupId?: string;
  eventId?: string;
  journalId?: string;
  reason?: string;
}

/** Internal result: lines whose stock must go back to Redis once the transaction has committed. */
type Outcome = WebhookResponse & { restock?: StockLine[]; commit?: StockLine[] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
  private readonly logger = new Logger(SettlementService.name);

  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
    private readonly ledger: LedgerService,
    private readonly payments: PaymentGatewayRegistry,
    @Optional() private readonly temporal?: TemporalClientService,
  ) {}

  private normalizeCurrency(raw: string | null | undefined, fallback: string): CurrencyCode {
    const val = String(raw || fallback || 'USD').toUpperCase();
    return val === 'BDT' ? 'BDT' : 'USD';
  }

  /**
   * Real provider webhook (Stripe / SSLCommerz IPN). Order of operations matters:
   * 1. the adapter authenticates the request (signature / IPN hash + validation API),
   * 2. only then is tenant_id read, from the verified provider metadata,
   * 3. dedupe + state change run in ONE tenant-scoped transaction.
   * Unknown or irrelevant events return 200 so the provider stops retrying.
   */
  async processProviderWebhook(
    provider: PaymentGatewayName,
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<WebhookResponse> {
    const verified = await this.payments.getAdapter(provider).verifyWebhook(payload, headers);

    if (!verified.isValid) {
      this.logger.warn(`Rejected ${provider} webhook: ${verified.reason}`);
      throw new BadRequestException(`Webhook verification failed: ${verified.reason}`);
    }

    const ignored = (reason: string): WebhookResponse => {
      this.logger.warn(`Ignored ${provider} webhook ${verified.eventId} (${verified.eventType}): ${reason}`);
      return { received: true, status: 'IGNORED', eventId: verified.eventId, reason };
    };

    if (verified.status === 'IGNORED') return ignored(verified.reason || 'NOT_RELEVANT');
    if (!verified.tenantId || !UUID_RE.test(verified.tenantId)) return ignored('MISSING_TENANT_METADATA');
    if (!verified.orderGroupId || !UUID_RE.test(verified.orderGroupId)) return ignored('MISSING_ORDER_METADATA');

    const tenantId = verified.tenantId;
    const outcome = await this.tenantDb.withTenantTransaction(tenantId, async (client): Promise<Outcome> => {
      const tenant = await this.loadActiveTenant(client, tenantId);
      if (!tenant) return ignored('UNKNOWN_OR_INACTIVE_TENANT');

      // Same event delivered twice (provider retry / `stripe events resend`) is applied once.
      const dedupe = await client.query(
        `INSERT INTO payment_webhook_events (provider, provider_event_id, tenant_id, event_type, order_group_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider, provider_event_id) DO NOTHING
         RETURNING provider_event_id`,
        [provider, verified.eventId, tenantId, verified.eventType, verified.orderGroupId],
      );
      if (dedupe.rowCount === 0) {
        return { received: true, status: 'DUPLICATE', eventId: verified.eventId, orderGroupId: verified.orderGroupId };
      }

      const result = await this.applyPaymentOutcome(client, tenant, provider, verified, true);
      return { ...result, eventId: verified.eventId };
    });
    return this.finish(tenantId, outcome);
  }

  /** Runs after COMMIT: gives released stock back in Redis, then strips internal fields. */
  private async finish(tenantId: string, outcome: Outcome): Promise<WebhookResponse> {
    const { restock, commit, ...response } = outcome;
    if (restock?.length) await this.inventory.releaseReservations(tenantId, restock);
    if (commit?.length) await this.inventory.commitReservations(tenantId, commit);

    // Wake up the checkout workflow waiting for this order (no-op if Temporal is off or the workflow is gone).
    if (response.orderGroupId && ['CONFIRMED', 'FAILED', 'CANCELLED'].includes(response.status)) {
      const signalStatus = response.status === 'CONFIRMED' ? 'SUCCEEDED' : response.status;
      await this.temporal?.signalPaymentResult(response.orderGroupId, {
        status: signalStatus as 'SUCCEEDED' | 'FAILED' | 'CANCELLED',
      });
    }
    return response;
  }

  /**
   * Dev-only: lets the web console and smoke test move an order without a real
   * gateway. Disabled in production because it is not signed by any provider.
   */
  async simulatePayment(tenant: TenantContext, input: SimulatePaymentInput): Promise<WebhookResponse> {
    if (process.env.NODE_ENV === 'production') {
      throw new NotFoundException();
    }
    if (!input.orderGroupId) {
      throw new BadRequestException('orderGroupId is required');
    }

    const type = String(input.eventType || '').toUpperCase();
    const status: WebhookVerificationResult['status'] = type.includes('REFUND')
      ? 'REFUNDED'
      : type.includes('CANCEL')
        ? 'CANCELLED'
        : type.includes('FAIL')
          ? 'FAILED'
          : 'SUCCEEDED';

    const outcome = await this.tenantDb.withTenantTransaction(tenant.id, async (client): Promise<Outcome> => {
      const order = await client.query(
        `SELECT total_amount_minor, currency FROM order_groups WHERE id = $1 AND tenant_id = $2`,
        [input.orderGroupId, tenant.id],
      );
      if (order.rowCount === 0) {
        throw new NotFoundException(`Order ${input.orderGroupId} not found for tenant`);
      }
      const total = Number(order.rows[0].total_amount_minor);
      // The simulator always pays the exact order total, like a real successful payment.
      return this.applyPaymentOutcome(
        client,
        tenant,
        input.provider,
        {
          isValid: true,
          eventId: input.eventId || `sim_${uuidv7()}`,
          eventType: `SIMULATED_${type || 'PAYMENT_SUCCEEDED'}`,
          tenantId: tenant.id,
          orderGroupId: input.orderGroupId,
          status,
          amountMinor: total,
          refundedAmountMinor: total,
          currency: this.normalizeCurrency(order.rows[0].currency, tenant.currency),
        },
        false,
      );
    });
    return this.finish(tenant.id, outcome);
  }

  private async applyPaymentOutcome(
    client: PoolClient,
    tenant: TenantContext,
    provider: PaymentGatewayName,
    event: WebhookVerificationResult,
    enforceProvider: boolean,
  ): Promise<Outcome> {
    const orderGroupId = event.orderGroupId!;
    const orderRes = await client.query(
      `SELECT id, total_amount_minor, currency, status, payment_provider
       FROM order_groups
       WHERE id = $1 AND tenant_id = $2
       FOR UPDATE`,
      [orderGroupId, tenant.id],
    );
    const base = { received: true as const, orderGroupId };

    if (orderRes.rows.length === 0) {
      this.logger.warn(`Webhook for unknown order ${orderGroupId} (tenant ${tenant.id})`);
      return { ...base, status: 'IGNORED', reason: 'ORDER_NOT_FOUND' };
    }

    const order = orderRes.rows[0];
    const currentStatus = String(order.status || 'PENDING');
    const totalAmountMinor = Number(order.total_amount_minor || 0);
    const currency = this.normalizeCurrency(order.currency, tenant.currency);

    if (enforceProvider && order.payment_provider !== provider) {
      return { ...base, status: 'IGNORED', reason: 'PROVIDER_MISMATCH' };
    }

    if (event.status === 'SUCCEEDED') {
      if (currentStatus === 'CONFIRMED') return { ...base, status: 'ALREADY_CONFIRMED' };

      if (currentStatus !== 'PENDING') {
        // Money arrived for an order we already cancelled: never auto-confirm, send to finance.
        await this.emitReview(client, tenant.id, orderGroupId, 'LATE_PAYMENT_REVIEW', {
          provider, eventId: event.eventId, orderStatus: currentStatus, amountMinor: event.amountMinor,
        });
        return { ...base, status: 'LATE_PAYMENT_REVIEW' };
      }

      if (event.amountMinor !== totalAmountMinor || (event.currency && event.currency !== currency)) {
        await this.emitReview(client, tenant.id, orderGroupId, 'PAYMENT_AMOUNT_MISMATCH', {
          provider, eventId: event.eventId,
          expected: { amountMinor: totalAmountMinor, currency },
          received: { amountMinor: event.amountMinor, currency: event.currency },
        });
        return { ...base, status: 'AMOUNT_MISMATCH' };
      }

      const { journalId, committed } = await this.confirmPendingOrder(
        client, tenant, orderGroupId, totalAmountMinor, currency, provider, event.eventType,
      );
      if (event.providerIntentId) {
        await client.query(
          `UPDATE order_groups SET provider_intent_id = $1 WHERE id = $2 AND tenant_id = $3`,
          [event.providerIntentId, orderGroupId, tenant.id],
        );
      }
      return { ...base, status: 'CONFIRMED', journalId, commit: committed };
    }

    if (event.status === 'FAILED' || event.status === 'CANCELLED') {
      // A failed retry after a successful payment must not cancel a paid order.
      if (currentStatus !== 'PENDING') return { ...base, status: 'IGNORED', reason: `ORDER_IS_${currentStatus}` };

      await client.query(
        `UPDATE order_groups SET status = $1, updated_at = NOW(), version = version + 1
         WHERE id = $2 AND tenant_id = $3`,
        [event.status, orderGroupId, tenant.id],
      );
      await this.insertOutbox(client, tenant.id, 'ORDER_CANCELLED', orderGroupId, {
        orderGroupId, provider, eventType: event.eventType, status: event.status,
      });
      // The customer didn't pay: the held stock goes back on sale (Redis, after commit).
      const restock = await this.inventory.settleReservedItems(client, tenant.id, orderGroupId, 'RELEASED');
      return { ...base, status: event.status, restock };
    }

    if (event.status === 'REFUNDED') {
      if (currentStatus !== 'CONFIRMED') return { ...base, status: 'IGNORED', reason: `ORDER_IS_${currentStatus}` };

      if ((event.refundedAmountMinor ?? 0) < totalAmountMinor) {
        // Partial refunds need a per-seller split decision: a human does that, not the webhook.
        await this.emitReview(client, tenant.id, orderGroupId, 'PARTIAL_REFUND_REVIEW', {
          provider, eventId: event.eventId,
          refundedAmountMinor: event.refundedAmountMinor, totalAmountMinor,
        });
        return { ...base, status: 'PARTIAL_REFUND_REVIEW' };
      }

      const journalId = await this.postRefundReversal(
        client, tenant.id, orderGroupId, totalAmountMinor, currency, `PSP refund via ${provider}`,
      );
      await client.query(
        `UPDATE order_groups SET status = 'CANCELLED', updated_at = NOW(), version = version + 1
         WHERE id = $1 AND tenant_id = $2`,
        [orderGroupId, tenant.id],
      );
      await this.insertOutbox(client, tenant.id, 'ORDER_REFUNDED', orderGroupId, {
        orderGroupId, journalId, reason: 'PSP_REFUND', provider,
      });
      return { ...base, status: 'REFUNDED', journalId: journalId ?? undefined };
    }

    return { ...base, status: 'IGNORED', reason: 'UNHANDLED_STATUS' };
  }

  private async confirmPendingOrder(
    client: PoolClient,
    tenant: TenantContext,
    orderGroupId: string,
    totalAmountMinor: number,
    currency: CurrencyCode,
    provider: string,
    eventType: string,
  ): Promise<{ journalId: string; committed: StockLine[] }> {
    // Commission was fixed per sub-order at checkout (sub_orders.commission_bps snapshot).
    const subRes = await client.query(
      `SELECT seller_id, subtotal_minor, commission_minor, seller_net_minor
       FROM sub_orders WHERE order_group_id = $1 AND tenant_id = $2`,
      [orderGroupId, tenant.id],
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
      const commission = Number(row.commission_minor || 0);
      const sellerShare = Number(row.seller_net_minor || 0);
      // Ledger lines must be > 0, so a 0% (or 100%) rate simply skips that line.
      if (sellerShare > 0) {
        lines.push({ accountCode: `seller_payable:${row.seller_id}`, direction: 'CREDIT', amountMinor: sellerShare });
      }
      if (commission > 0) {
        lines.push({ accountCode: 'platform_commission_revenue', direction: 'CREDIT', amountMinor: commission });
      }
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
      referenceId: orderGroupId,
      description: `Webhook confirmation via ${provider} (${eventType})`,
      currency,
      lines,
    });

    await client.query(
      `UPDATE order_groups SET status = 'CONFIRMED', updated_at = NOW(), version = version + 1
       WHERE id = $1 AND tenant_id = $2`,
      [orderGroupId, tenant.id],
    );
    await client.query(
      `UPDATE sub_orders SET status = 'CONFIRMED', updated_at = NOW()
       WHERE order_group_id = $1 AND tenant_id = $2`,
      [orderGroupId, tenant.id],
    );
    // Paid: the reservation becomes a real sale (stock was already taken at checkout);
    // hotpath-go is told after COMMIT, via finish().
    const committed = await this.inventory.settleReservedItems(client, tenant.id, orderGroupId, 'COMMITTED');

    await this.insertOutbox(client, tenant.id, DomainEventType.ORDER_CONFIRMED, orderGroupId, {
      orderGroupId, journalId, provider, eventType,
    });

    return { journalId, committed };
  }

  private async loadActiveTenant(client: PoolClient, tenantId: string): Promise<TenantContext | null> {
    const { rows } = await client.query(
      `SELECT id, slug, currency, payment_provider, max_sellers_per_cart, custom_domain
       FROM tenants WHERE id = $1 AND status = 'ACTIVE'`,
      [tenantId],
    );
    if (!rows[0]) return null;
    return {
      id: String(rows[0].id),
      slug: String(rows[0].slug),
      currency: rows[0].currency,
      paymentProvider: rows[0].payment_provider,
      maxSellersPerCart: Number(rows[0].max_sellers_per_cart ?? 20),
      customDomain: rows[0].custom_domain ?? null,
    };
  }

  private async emitReview(
    client: PoolClient,
    tenantId: string,
    orderGroupId: string,
    eventType: string,
    payload: Record<string, unknown>,
  ) {
    this.logger.warn(`${eventType} for order ${orderGroupId}: ${JSON.stringify(payload)}`);
    await this.insertOutbox(client, tenantId, eventType, orderGroupId, { orderGroupId, ...payload });
  }

  private async payableBalance(client: PoolClient, sellerId: string) {
    const delivered = await client.query(
      `SELECT COALESCE(SUM(so.seller_net_minor), 0)::bigint AS total
         FROM sub_orders so
         JOIN order_groups og ON og.id = so.order_group_id
        WHERE so.seller_id = $1 AND so.status = 'DELIVERED' AND og.status = 'CONFIRMED'`,
      [sellerId],
    );
    const paid = await client.query(
      `SELECT COALESCE(SUM(amount_minor), 0)::bigint AS total FROM seller_payouts WHERE seller_id = $1`,
      [sellerId],
    );
    const deliveredMinor = Number(delivered.rows[0].total);
    const paidMinor = Number(paid.rows[0].total);
    return { deliveredMinor, paidMinor, payableMinor: deliveredMinor - paidMinor };
  }

  /** Admin view of what a seller can be paid now. A negative value means refunds still to net off. */
  async getPayableBalance(tenant: TenantContext, sellerId: string) {
    if (!UUID_RE.test(sellerId)) throw new BadRequestException('sellerId must be a UUID');
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const seller = await client.query(`SELECT id FROM sellers WHERE id = $1`, [sellerId]);
      if (seller.rowCount === 0) throw new NotFoundException('Seller not found in this store');
      return { sellerId, currency: tenant.currency, ...(await this.payableBalance(client, sellerId)) };
    });
  }

  private async insertOutbox(
    client: PoolClient,
    tenantId: string,
    eventType: string,
    aggregateId: string,
    payload: Record<string, unknown>,
  ) {
    await client.query(
      `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
       VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), tenantId, eventType, aggregateId, JSON.stringify(payload)],
    );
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
        journalId = await this.postRefundReversal(
          client,
          tenant.id,
          input.orderGroupId,
          totalAmountMinor,
          currency,
          `Refund issued (${input.reason || 'CUSTOMER_REQUEST'})`,
        );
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
          'ORDER_REFUNDED',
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
      // Idempotent per order+line: calling refund twice puts the goods back once.
      await this.inventory.returnToStock(
        tenant.id, `refund:${input.orderGroupId}:${input.sellerId}:${input.sku}`, input.sellerId, input.sku, qty,
      );
    }

    return result;
  }

  /** Reverses an ORDER_CONFIRMED journal: seller payable + commission back to clearing. */
  private async postRefundReversal(
    client: PoolClient,
    tenantId: string,
    orderGroupId: string,
    totalAmountMinor: number,
    currency: CurrencyCode,
    description: string,
  ): Promise<string | null> {
    if (totalAmountMinor <= 0) return null;

    // Reverse exactly what confirmation posted: the stored per-sub-order split, not today's rate.
    const subRes = await client.query(
      `SELECT seller_id, commission_minor, seller_net_minor
       FROM sub_orders WHERE order_group_id = $1 AND tenant_id = $2`,
      [orderGroupId, tenantId],
    );

    const lines: LedgerPostingLine[] = [];
    let totalDebits = 0;

    for (const row of subRes.rows) {
      const commission = Number(row.commission_minor || 0);
      const sellerShare = Number(row.seller_net_minor || 0);
      if (sellerShare > 0) {
        lines.push({ accountCode: `seller_payable:${row.seller_id}`, direction: 'DEBIT', amountMinor: sellerShare });
      }
      if (commission > 0) {
        lines.push({ accountCode: 'platform_commission_revenue', direction: 'DEBIT', amountMinor: commission });
      }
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

    return this.ledger.postJournalEntry(client, {
      tenantId,
      referenceType: 'REFUND_ISSUED',
      referenceId: orderGroupId,
      description,
      currency,
      lines,
    });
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
      // Lock the seller row so two payouts cannot both pass the balance check at the same time.
      const seller = await client.query(`SELECT id FROM sellers WHERE id = $1 FOR UPDATE`, [input.sellerId]);
      if (seller.rowCount === 0) throw new NotFoundException('Seller not found in this store');

      // Payable = delivered sub-orders of CONFIRMED orders minus payouts already made.
      // A refund after a payout lowers this figure, so the refunded amount is netted off future payouts.
      const { payableMinor } = await this.payableBalance(client, input.sellerId);
      if (amountMinor > payableMinor) {
        throw new BadRequestException(
          `Payout ${amountMinor} is more than the payable balance ${payableMinor} for this seller`,
        );
      }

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
        `INSERT INTO seller_payouts (id, tenant_id, seller_id, amount_minor, currency, reference, journal_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [payoutId, tenant.id, input.sellerId, amountMinor, currency, reference, journalId],
      );

      await client.query(
        `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          uuidv7(),
          tenant.id,
          'SELLER_PAYOUT_SETTLED',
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
