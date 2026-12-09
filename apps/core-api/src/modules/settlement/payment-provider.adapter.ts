import { createHmac, timingSafeEqual } from "node:crypto";
import { randomUUID } from "node:crypto";

export interface CreateIntentInput {
  orderGroupId: string;
  tenantId: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
  sellerSplits?: Array<{ sellerId: string; amountMinor: number }>;
}

export interface PaymentIntentResult {
  provider: "stripe" | "sslcommerz";
  intentId: string;
  status: "REQUIRES_ACTION" | "SUCCEEDED";
  clientSecretOrGatewayUrl: string;
}

export interface WebhookVerificationResult {
  valid: boolean;
  eventId?: string;
  eventType?: "payment.succeeded" | "payment.failed";
  referenceId?: string;
  reason?: string;
}

export interface RefundInput {
  intentId: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
  reason?: string;
}

export interface RefundResult {
  provider: "stripe" | "sslcommerz";
  refundId: string;
  status: "SUCCEEDED" | "FAILED";
}

export interface PayoutInput {
  payoutId: string;
  tenantId: string;
  sellerId: string;
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
}

export interface PayoutResult {
  provider: "stripe" | "sslcommerz";
  transferId: string;
  status: "SUCCEEDED" | "FAILED";
}

export interface PaymentProviderAdapter {
  createIntent(params: CreateIntentInput): Promise<PaymentIntentResult>;
  verifyWebhook(
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<WebhookVerificationResult>;
  refund(params: RefundInput): Promise<RefundResult>;
  transferPayout(params: PayoutInput): Promise<PayoutResult>;
}

export class StripeSandboxAdapter implements PaymentProviderAdapter {
  constructor(private readonly webhookSecret = "whsec_sandbox_test_secret") {}

  async createIntent(params: CreateIntentInput): Promise<PaymentIntentResult> {
    const intentId = `pi_sandbox_${params.idempotencyKey}_${randomUUID().slice(0, 8)}`;
    return {
      provider: "stripe",
      intentId,
      status: "REQUIRES_ACTION",
      clientSecretOrGatewayUrl: `${intentId}_secret_sandbox`,
    };
  }

  async verifyWebhook(
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<WebhookVerificationResult> {
    const normalizedHeaders = Object.fromEntries(
      Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const sig = normalizedHeaders["stripe-signature"];
    const rawBody = typeof payload === "string" ? payload : JSON.stringify(payload ?? {});
    const expected = createHmac("sha256", this.webhookSecret).update(rawBody).digest("hex");

    if (!sig || sig.length !== expected.length) {
      return { valid: false, reason: "INVALID_STRIPE_SIGNATURE" };
    }
    const ok = timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
    if (!ok) {
      return { valid: false, reason: "SIGNATURE_MISMATCH" };
    }

    const parsed = typeof payload === "string" ? JSON.parse(payload) : (payload as Record<string, unknown>);
    return {
      valid: true,
      eventId: String(parsed?.id ?? `evt_${randomUUID()}`),
      eventType: (parsed?.type as "payment.succeeded" | "payment.failed") ?? "payment.succeeded",
      referenceId: String(parsed?.referenceId ?? ""),
    };
  }

  async refund(params: RefundInput): Promise<RefundResult> {
    return {
      provider: "stripe",
      refundId: `re_sandbox_${params.idempotencyKey}`,
      status: "SUCCEEDED",
    };
  }

  async transferPayout(params: PayoutInput): Promise<PayoutResult> {
    return {
      provider: "stripe",
      transferId: `tr_sandbox_${params.payoutId}`,
      status: "SUCCEEDED",
    };
  }
}

export class SslCommerzSandboxAdapter implements PaymentProviderAdapter {
  constructor(private readonly storePasswd = "sandbox_store_passwd") {}

  async createIntent(params: CreateIntentInput): Promise<PaymentIntentResult> {
    const sessionKey = `ssl_sbx_${params.idempotencyKey}_${randomUUID().slice(0, 8)}`;
    return {
      provider: "sslcommerz",
      intentId: sessionKey,
      status: "REQUIRES_ACTION",
      clientSecretOrGatewayUrl: `https://sandbox.sslcommerz.com/gwprocess/v4/api.php?tran_id=${encodeURIComponent(sessionKey)}`,
    };
  }

  async verifyWebhook(
    payload: unknown,
    _headers: Record<string, string>,
  ): Promise<WebhookVerificationResult> {
    const body = (typeof payload === "string" ? JSON.parse(payload) : payload) as Record<string, unknown>;
    if (!body || body.store_passwd !== this.storePasswd) {
      return { valid: false, reason: "INVALID_SSLCOMMERZ_STORE_PASSWD" };
    }
    const ipnStatus = String(body.status ?? "VALID").toUpperCase();
    return {
      valid: true,
      eventId: String(body.val_id ?? body.tran_id ?? `ipn_${randomUUID()}`),
      eventType: ipnStatus === "VALID" ? "payment.succeeded" : "payment.failed",
      referenceId: String(body.tran_id ?? ""),
    };
  }

  async refund(params: RefundInput): Promise<RefundResult> {
    return {
      provider: "sslcommerz",
      refundId: `ssl_ref_${params.idempotencyKey}`,
      status: "SUCCEEDED",
    };
  }

  async transferPayout(params: PayoutInput): Promise<PayoutResult> {
    return {
      provider: "sslcommerz",
      transferId: `ssl_stl_${params.payoutId}`,
      status: "SUCCEEDED",
    };
  }
}
