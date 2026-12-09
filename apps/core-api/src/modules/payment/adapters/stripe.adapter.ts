import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';
import {
  CreateIntentInput,
  PaymentIntentResult,
  PaymentProviderAdapter,
  PayoutInput,
  PayoutResult,
  RefundInput,
  RefundResult,
  WebhookVerificationResult,
} from '@platform/contracts';

@Injectable()
export class StripePaymentAdapter implements PaymentProviderAdapter {
  readonly providerName = 'stripe' as const;

  async createIntent(params: CreateIntentInput): Promise<PaymentIntentResult> {
    const mockIntentId = `pi_test_${crypto.randomBytes(8).toString('hex')}`;
    return {
      provider: 'stripe',
      providerIntentId: mockIntentId,
      status: 'REQUIRES_ACTION',
      clientSecret: `${mockIntentId}_secret_sandbox`,
    };
  }

  async verifyWebhook(
    payload: any,
    headers: Record<string, string>,
  ): Promise<WebhookVerificationResult> {
    const signature = headers['stripe-signature'];
    if (!signature && process.env.NODE_ENV === 'production') {
      throw new Error('Missing stripe-signature header');
    }

    return {
      isValid: true,
      eventId: payload.id || `evt_${Date.now()}`,
      orderGroupId: payload.data?.object?.metadata?.order_group_id,
      providerIntentId: payload.data?.object?.id,
      status: payload.type === 'payment_intent.succeeded' ? 'SUCCEEDED' : 'FAILED',
      amountMinor: Number(payload.data?.object?.amount_received || 0),
      currency: 'USD',
      rawPayload: payload,
    };
  }

  async refund(params: RefundInput): Promise<RefundResult> {
    return {
      providerRefundId: `re_test_${crypto.randomBytes(8).toString('hex')}`,
      status: 'SUCCEEDED',
    };
  }

  async transferPayout(params: PayoutInput): Promise<PayoutResult> {
    return {
      providerTransferId: `tr_test_${crypto.randomBytes(8).toString('hex')}`,
      status: 'COMPLETED',
    };
  }
}
