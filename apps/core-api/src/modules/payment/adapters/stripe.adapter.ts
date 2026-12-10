import { Inject, Injectable, Optional } from '@nestjs/common';
import Stripe from 'stripe';
import {
  CreateIntentInput,
  CurrencyCode,
  PaymentIntentResult,
  PaymentProviderAdapter,
  PayoutInput,
  PayoutResult,
  RefundInput,
  RefundResult,
  WebhookVerificationResult,
} from '@platform/contracts';

export const STRIPE_ADAPTER_OPTIONS = 'STRIPE_ADAPTER_OPTIONS';

export interface StripeAdapterOptions {
  secretKey?: string;
  webhookSecret?: string;
  /** Tests inject a fake client; production builds a real one from secretKey. */
  client?: Pick<Stripe, 'paymentIntents' | 'refunds' | 'transfers' | 'webhooks'>;
}

/** Stripe event types this platform acts on. Everything else is acknowledged and ignored. */
const HANDLED_EVENTS = new Set([
  'payment_intent.succeeded',
  'payment_intent.payment_failed',
  'charge.refunded',
]);

@Injectable()
export class StripePaymentAdapter implements PaymentProviderAdapter {
  readonly providerName = 'stripe' as const;
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly client: NonNullable<StripeAdapterOptions['client']>;

  constructor(@Optional() @Inject(STRIPE_ADAPTER_OPTIONS) options?: StripeAdapterOptions) {
    this.secretKey = options?.secretKey ?? process.env.STRIPE_SECRET_KEY ?? '';
    this.webhookSecret = options?.webhookSecret ?? process.env.STRIPE_WEBHOOK_SECRET ?? '';
    // A placeholder key still lets webhook signature checks run (they need no network).
    this.client = options?.client ?? new Stripe(this.secretKey || 'sk_test_not_configured');
  }

  private assertConfigured() {
    if (!this.secretKey || this.secretKey.includes('replace_me')) {
      throw new Error('STRIPE_SECRET_KEY is not configured (set a sk_test_... key in .env)');
    }
  }

  async createIntent(params: CreateIntentInput): Promise<PaymentIntentResult> {
    this.assertConfigured();
    const intent = await this.client.paymentIntents.create(
      {
        amount: params.amountMinor,
        currency: params.currency.toLowerCase(),
        // payment_method_types is rejected on API 2026-11-18; methods come from the Dashboard.
        automatic_payment_methods: { enabled: true },
        receipt_email: params.customerEmail || undefined,
        metadata: {
          ...(params.metadata ?? {}),
          tenant_id: params.tenantId,
          order_group_id: params.orderGroupId,
        },
      },
      // Scope the client's key by tenant so two tenants can never collide.
      { idempotencyKey: `pi:${params.tenantId}:${params.idempotencyKey}` },
    );

    return {
      provider: 'stripe',
      providerIntentId: intent.id,
      status: mapIntentStatus(intent.status),
      clientSecret: intent.client_secret ?? undefined,
    };
  }

  async verifyWebhook(
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<WebhookVerificationResult> {
    const signature = headerValue(headers, 'stripe-signature');
    const invalid = (reason: string): WebhookVerificationResult => ({
      isValid: false,
      reason,
      eventId: '',
      eventType: '',
      status: 'IGNORED',
      amountMinor: 0,
    });

    if (!this.webhookSecret || this.webhookSecret.includes('replace_me')) {
      return invalid('STRIPE_WEBHOOK_SECRET_NOT_CONFIGURED');
    }
    if (!signature) return invalid('MISSING_STRIPE_SIGNATURE');
    // Signature is computed over the exact bytes Stripe sent, so a parsed object cannot be verified.
    if (!Buffer.isBuffer(payload) && typeof payload !== 'string') {
      return invalid('RAW_BODY_REQUIRED');
    }

    let event: Stripe.Event;
    try {
      event = this.client.webhooks.constructEvent(payload, signature, this.webhookSecret);
    } catch (err) {
      return invalid(`SIGNATURE_VERIFICATION_FAILED: ${(err as Error).message}`);
    }

    const base = { isValid: true, eventId: event.id, eventType: event.type };
    if (!HANDLED_EVENTS.has(event.type)) {
      return { ...base, status: 'IGNORED', reason: 'UNHANDLED_EVENT_TYPE', amountMinor: 0 };
    }

    if (event.type === 'charge.refunded') {
      const charge = event.data.object as Stripe.Charge;
      return {
        ...base,
        status: 'REFUNDED',
        tenantId: charge.metadata?.tenant_id,
        orderGroupId: charge.metadata?.order_group_id,
        providerIntentId:
          typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id,
        amountMinor: charge.amount,
        refundedAmountMinor: charge.amount_refunded,
        currency: toCurrency(charge.currency),
      };
    }

    const intent = event.data.object as Stripe.PaymentIntent;
    const succeeded = event.type === 'payment_intent.succeeded';
    return {
      ...base,
      status: succeeded ? 'SUCCEEDED' : 'FAILED',
      tenantId: intent.metadata?.tenant_id,
      orderGroupId: intent.metadata?.order_group_id,
      providerIntentId: intent.id,
      amountMinor: succeeded ? intent.amount_received : intent.amount,
      currency: toCurrency(intent.currency),
    };
  }

  async refund(params: RefundInput): Promise<RefundResult> {
    this.assertConfigured();
    const refund = await this.client.refunds.create(
      {
        payment_intent: params.providerIntentId,
        amount: params.amountMinor,
        metadata: { tenant_id: params.tenantId, reason: params.reason },
      },
      { idempotencyKey: `re:${params.tenantId}:${params.idempotencyKey}` },
    );
    const status =
      refund.status === 'succeeded' ? 'SUCCEEDED' : refund.status === 'failed' ? 'FAILED' : 'PENDING';
    return { providerRefundId: refund.id, status };
  }

  async transferPayout(params: PayoutInput): Promise<PayoutResult> {
    this.assertConfigured();
    const transfer = await this.client.transfers.create(
      {
        amount: params.amountMinor,
        currency: params.currency.toLowerCase(),
        destination: params.destinationAccountId, // seller's connected account (acct_...)
        metadata: { tenant_id: params.tenantId, seller_id: params.sellerId, payout_id: params.payoutId },
      },
      // payout_id is the idempotency key: a retried payout can never pay twice.
      { idempotencyKey: `po:${params.tenantId}:${params.payoutId}` },
    );
    return { providerTransferId: transfer.id, status: 'COMPLETED' };
  }
}

function mapIntentStatus(status: Stripe.PaymentIntent.Status): PaymentIntentResult['status'] {
  if (status === 'succeeded') return 'SUCCEEDED';
  if (status === 'processing') return 'PROCESSING';
  if (status === 'canceled') return 'FAILED';
  return 'REQUIRES_ACTION';
}

function toCurrency(raw: string | undefined): CurrencyCode | undefined {
  const upper = String(raw ?? '').toUpperCase();
  return upper === 'USD' || upper === 'BDT' ? upper : undefined;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const found = Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === name);
  const value = found?.[1] as unknown;
  return Array.isArray(value) ? value[0] : (value as string | undefined);
}
