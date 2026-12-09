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

export interface WebhookVerificationResult {
  isValid: boolean;
  eventId: string;
  orderGroupId: string;
  providerIntentId: string;
  status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED';
  amountMinor: number;
  currency: CurrencyCode;
  rawPayload: unknown;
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
  status: 'COMPLETED' | 'QUEUED_MANUAL_SETTLEMENT' | 'FAILED';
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
