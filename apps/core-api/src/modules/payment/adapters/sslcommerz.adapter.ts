import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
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

export const SSLCOMMERZ_ADAPTER_OPTIONS = 'SSLCOMMERZ_ADAPTER_OPTIONS';

export interface SslCommerzAdapterOptions {
  storeId?: string;
  storePassword?: string;
  isLive?: boolean;
  /** Public base URL of this API, used for the IPN callback. */
  publicApiUrl?: string;
  /** Tests inject a fake fetch; production uses Node's global fetch. */
  fetchFn?: typeof fetch;
}

type Fields = Record<string, string>;

@Injectable()
export class SslCommerzPaymentAdapter implements PaymentProviderAdapter {
  readonly providerName = 'sslcommerz' as const;
  private readonly storeId: string;
  private readonly storePassword: string;
  private readonly baseUrl: string;
  private readonly publicApiUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(@Optional() @Inject(SSLCOMMERZ_ADAPTER_OPTIONS) options?: SslCommerzAdapterOptions) {
    this.storeId = options?.storeId ?? process.env.SSLCOMMERZ_STORE_ID ?? '';
    this.storePassword = options?.storePassword ?? process.env.SSLCOMMERZ_STORE_PASSWORD ?? '';
    const isLive = options?.isLive ?? process.env.SSLCOMMERZ_IS_LIVE === 'true';
    this.baseUrl = isLive ? 'https://securepay.sslcommerz.com' : 'https://sandbox.sslcommerz.com';
    this.publicApiUrl = (options?.publicApiUrl ?? process.env.PUBLIC_API_URL ?? 'http://localhost:4000')
      .replace(/\/$/, '');
    this.fetchFn = options?.fetchFn ?? fetch;
  }

  private assertConfigured() {
    if (!this.storeId || !this.storePassword) {
      throw new Error('SSLCOMMERZ_STORE_ID / SSLCOMMERZ_STORE_PASSWORD are not configured');
    }
  }

  async createIntent(params: CreateIntentInput): Promise<PaymentIntentResult> {
    // DEV ONLY: skip the SSLCommerz network call so checkout works offline.
    // Refused in production, so real payments can never be faked.
    if (process.env.DEV_MOCK_PAYMENTS === 'true') {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('DEV_MOCK_PAYMENTS cannot be enabled in production');
      }
      return {
        provider: 'sslcommerz',
        providerIntentId: `mock_${params.orderGroupId}`,
        status: 'REQUIRES_ACTION',
        redirectUrl: params.successUrl,
      };
    }

    this.assertConfigured();
    const form = new URLSearchParams({
      store_id: this.storeId,
      store_passwd: this.storePassword,
      total_amount: minorToDecimal(params.amountMinor),
      currency: params.currency,
      tran_id: params.orderGroupId,
      success_url: params.successUrl,
      fail_url: params.failUrl,
      cancel_url: params.cancelUrl,
      ipn_url: `${this.publicApiUrl}/api/v1/webhooks/sslcommerz`,
      cus_name: params.customerName || 'Customer',
      cus_email: params.customerEmail,
      cus_phone: params.customerPhone || '01700000000',
      cus_add1: 'N/A',
      cus_city: 'Dhaka',
      cus_country: 'Bangladesh',
      shipping_method: 'NO',
      product_name: `Order ${params.orderGroupId}`,
      product_category: 'marketplace',
      product_profile: 'general',
      // Echoed back by SSLCommerz in the validated IPN: this is how we find the tenant.
      value_a: params.tenantId,
      value_b: params.orderGroupId,
    });

    const res = await this.fetchFn(`${this.baseUrl}/gwprocess/v4/api.php`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const data = (await res.json()) as Fields;

    if (String(data.status).toUpperCase() !== 'SUCCESS' || !data.GatewayPageURL) {
      throw new Error(`SSLCommerz session failed: ${data.failedreason || data.status || res.status}`);
    }

    return {
      provider: 'sslcommerz',
      providerIntentId: data.sessionkey,
      status: 'REQUIRES_ACTION',
      redirectUrl: data.GatewayPageURL,
    };
  }

  async verifyWebhook(
    payload: unknown,
    _headers: Record<string, string>,
  ): Promise<WebhookVerificationResult> {
    const ipn = toFields(payload);
    const status = String(ipn.status || '').toUpperCase();
    const invalid = (reason: string): WebhookVerificationResult => ({
      isValid: false,
      reason,
      eventId: '',
      eventType: status,
      status: 'IGNORED',
      amountMinor: 0,
    });

    if (!this.storePassword) return invalid('SSLCOMMERZ_NOT_CONFIGURED');
    // Every IPN is signed: verify_sign = md5 over the listed fields + md5(store password).
    if (!this.hashMatches(ipn)) return invalid('IPN_HASH_MISMATCH');

    if (status === 'VALID' || status === 'VALIDATED') {
      return this.validateWithServer(ipn);
    }

    if (status === 'FAILED' || status === 'CANCELLED' || status === 'UNATTEMPTED' || status === 'EXPIRED') {
      return {
        isValid: true,
        eventId: `${ipn.tran_id}:${status}`,
        eventType: status,
        tenantId: ipn.value_a,
        orderGroupId: ipn.value_b || ipn.tran_id,
        status: status === 'CANCELLED' ? 'CANCELLED' : 'FAILED',
        amountMinor: decimalToMinor(ipn.amount),
        currency: toCurrency(ipn.currency),
      };
    }

    return {
      isValid: true,
      eventId: `${ipn.tran_id}:${status}`,
      eventType: status,
      status: 'IGNORED',
      reason: 'UNHANDLED_IPN_STATUS',
      amountMinor: 0,
    };
  }

  /** A VALID IPN is only trusted after SSLCommerz's own validation API confirms it. */
  private async validateWithServer(ipn: Fields): Promise<WebhookVerificationResult> {
    if (!ipn.val_id) {
      return { isValid: false, reason: 'MISSING_VAL_ID', eventId: '', eventType: ipn.status, status: 'IGNORED', amountMinor: 0 };
    }
    const qs = new URLSearchParams({
      val_id: ipn.val_id,
      store_id: this.storeId,
      store_passwd: this.storePassword,
      format: 'json',
    });
    const res = await this.fetchFn(`${this.baseUrl}/validator/api/validationserverAPI.php?${qs}`);
    const v = (await res.json()) as Fields;
    const vStatus = String(v.status || '').toUpperCase();

    if ((vStatus !== 'VALID' && vStatus !== 'VALIDATED') || v.tran_id !== ipn.tran_id) {
      return { isValid: false, reason: `VALIDATION_API_REJECTED:${vStatus}`, eventId: '', eventType: ipn.status, status: 'IGNORED', amountMinor: 0 };
    }

    // currency_type/currency_amount are what we charged; amount/currency are BDT after conversion.
    return {
      isValid: true,
      eventId: ipn.val_id,
      eventType: vStatus,
      tenantId: v.value_a,
      orderGroupId: v.value_b || v.tran_id,
      providerIntentId: v.bank_tran_id,
      status: 'SUCCEEDED',
      amountMinor: decimalToMinor(v.currency_amount || v.amount),
      currency: toCurrency(v.currency_type || v.currency),
    };
  }

  private hashMatches(ipn: Fields): boolean {
    if (!ipn.verify_sign || !ipn.verify_key) return false;
    const data: Fields = {};
    for (const key of ipn.verify_key.split(',')) data[key] = ipn[key] ?? '';
    data.store_passwd = md5(this.storePassword);
    const hashString = Object.keys(data)
      .sort()
      .map((k) => `${k}=${data[k]}`)
      .join('&');
    return md5(hashString) === ipn.verify_sign;
  }

  async refund(params: RefundInput): Promise<RefundResult> {
    this.assertConfigured();
    const qs = new URLSearchParams({
      bank_tran_id: params.providerIntentId,
      refund_amount: minorToDecimal(params.amountMinor),
      refund_remarks: params.reason || 'Customer refund',
      refe_id: params.idempotencyKey,
      store_id: this.storeId,
      store_passwd: this.storePassword,
      format: 'json',
    });
    const res = await this.fetchFn(`${this.baseUrl}/validator/api/merchantTransIDvalidationAPI.php?${qs}`);
    const data = (await res.json()) as Fields;
    const s = String(data.status || '').toLowerCase();
    return {
      providerRefundId: data.refund_ref_id || params.idempotencyKey,
      status: s === 'success' ? 'SUCCEEDED' : s === 'processing' ? 'PENDING' : 'FAILED',
    };
  }

  /** SSLCommerz has no payout API: the payout batch settles these by bank/bKash file. */
  async transferPayout(params: PayoutInput): Promise<PayoutResult> {
    return { providerTransferId: `manual:${params.payoutId}`, status: 'PENDING_MANUAL' };
  }
}

/** 150050 -> "1500.50" without floating point. */
export function minorToDecimal(amountMinor: number): string {
  const major = Math.floor(amountMinor / 100);
  return `${major}.${String(amountMinor % 100).padStart(2, '0')}`;
}

/** "1500.5" -> 150050 without floating point. */
export function decimalToMinor(raw: string | undefined): number {
  const [major, fraction = ''] = String(raw ?? '0').trim().split('.');
  return Number(major || 0) * 100 + Number((fraction + '00').slice(0, 2));
}

function toFields(payload: unknown): Fields {
  if (typeof payload === 'string') return Object.fromEntries(new URLSearchParams(payload));
  if (Buffer.isBuffer(payload)) return Object.fromEntries(new URLSearchParams(payload.toString('utf8')));
  const out: Fields = {};
  for (const [k, v] of Object.entries((payload as Record<string, unknown>) ?? {})) out[k] = String(v ?? '');
  return out;
}

function toCurrency(raw: string | undefined): CurrencyCode | undefined {
  const upper = String(raw ?? '').toUpperCase();
  return upper === 'USD' || upper === 'BDT' ? upper : undefined;
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
}
