import { CurrencyCode } from './money';

export type PaymentGatewayName = 'stripe' | 'sslcommerz';

export interface CreateIntentInput {
  tenantId: string;
  orderGroupId: string;
  idempotencyKey: string;
  amountMinor: number;
  currency: CurrencyCode;
  customerEmail: string;
  customerName: string;
  customerPhone?: string;
  successUrl: string;
  failUrl: string;
  cancelUrl: string;
  metadata?: Record<string, string>;
}

export interface PaymentIntentResult {
  provider: PaymentGatewayName;
  providerIntentId: string;
  status: 'REQUIRES_ACTION' | 'PROCESSING' | 'SUCCEEDED' | 'FAILED';
  clientSecret?: string;
  redirectUrl?: string;
  rawResponse?: unknown;
}

export type WebhookOutcomeStatus = 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'REFUNDED' | 'IGNORED';

/**
 * Normalized, provider-neutral result of a webhook/IPN that has ALREADY been
 * authenticated by the adapter. Nothing provider-specific leaves the adapter.
 */
export interface WebhookVerificationResult {
  isValid: boolean;
  /** Why verification failed (isValid=false) or why the event is ignored. */
  reason?: string;
  /** Provider event id (Stripe evt_..., SSLCommerz val_id). Used for dedupe. */
  eventId: string;
  /** Raw provider event type, for logs/audit only. */
  eventType: string;
  /** Read from verified provider metadata — never from an unverified body. */
  tenantId?: string;
  orderGroupId?: string;
  /** Stripe PaymentIntent id, or SSLCommerz bank_tran_id (needed for refunds). */
  providerIntentId?: string;
  status: WebhookOutcomeStatus;
  amountMinor: number;
  /** Amount refunded so far (REFUNDED events only). */
  refundedAmountMinor?: number;
  currency?: CurrencyCode;
}

export interface RefundInput {
  tenantId: string;
  providerIntentId: string;
  amountMinor: number;
  currency: CurrencyCode;
  reason: string;
  idempotencyKey: string;
}

export interface RefundResult {
  providerRefundId: string;
  status: 'SUCCEEDED' | 'PENDING' | 'FAILED';
}

export interface PayoutInput {
  tenantId: string;
  payoutId: string;
  sellerId: string;
  destinationAccountId: string;
  amountMinor: number;
  currency: CurrencyCode;
}

export interface PayoutResult {
  providerTransferId: string;
  status: 'COMPLETED' | 'PENDING_MANUAL' | 'FAILED';
}

export interface PaymentProviderAdapter {
  readonly providerName: PaymentGatewayName;
  createIntent(params: CreateIntentInput): Promise<PaymentIntentResult>;
  verifyWebhook(
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<WebhookVerificationResult>;
  refund(params: RefundInput): Promise<RefundResult>;
  transferPayout(params: PayoutInput): Promise<PayoutResult>;
}
