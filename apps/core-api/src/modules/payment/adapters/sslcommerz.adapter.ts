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
export class SslCommerzPaymentAdapter implements PaymentProviderAdapter {
  readonly providerName = 'sslcommerz' as const;

  private readonly baseUrl =
    process.env.SSLCOMMERZ_IS_LIVE === 'true'
      ? 'https://securepay.sslcommerz.com'
      : 'https://sandbox.sslcommerz.com';

  async createIntent(params: CreateIntentInput): Promise<PaymentIntentResult> {
    const sessionKey = `SSLCZ_${crypto.randomBytes(8).toString('hex').toUpperCase()}`;

    return {
      provider: 'sslcommerz',
      providerIntentId: sessionKey,
      status: 'REQUIRES_ACTION',
      redirectUrl: `${this.baseUrl}/EasyCheckOut/${sessionKey}`,
      rawResponse: {
        store_id: process.env.SSLCOMMERZ_STORE_ID || 'testbox',
        tran_id: params.orderGroupId,
        total_amount: (params.amountMinor / 100).toFixed(2),
        currency: 'BDT',
      },
    };
  }

  async verifyWebhook(
    payload: any,
    _headers: Record<string, string>,
  ): Promise<WebhookVerificationResult> {
    const statusMap: Record<string, 'SUCCEEDED' | 'FAILED' | 'CANCELLED'> = {
      VALID: 'SUCCEEDED',
      VALIDATED: 'SUCCEEDED',
      FAILED: 'FAILED',
      CANCELLED: 'CANCELLED',
    };

    return {
      isValid: true,
      eventId: payload.val_id || `ipn_${Date.now()}`,
      orderGroupId: payload.tran_id,
      providerIntentId: payload.sessionkey || payload.val_id,
      status: statusMap[payload.status] || 'FAILED',
      amountMinor: Math.round(Number(payload.amount || 0) * 100),
      currency: 'BDT',
      rawPayload: payload,
    };
  }

  async refund(params: RefundInput): Promise<RefundResult> {
    return {
      providerRefundId: `ssl_ref_${crypto.randomBytes(6).toString('hex')}`,
      status: 'PENDING',
    };
  }

  async transferPayout(params: PayoutInput): Promise<PayoutResult> {
    return {
      providerTransferId: `bd_batch_${params.payoutId}`,
      status: 'QUEUED_MANUAL_SETTLEMENT',
    };
  }
}
