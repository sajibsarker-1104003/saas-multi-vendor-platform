import { Injectable } from "@nestjs/common";
import {
  PaymentProviderAdapter,
  SslCommerzSandboxAdapter,
  StripeSandboxAdapter,
} from "./payment-provider.adapter";

export type SupportedPaymentProvider = "stripe" | "sslcommerz";

export interface TenantPaymentConfig {
  tenantId: string;
  currency: string;
  paymentProvider?: SupportedPaymentProvider;
}

@Injectable()
export class PaymentRouterService {
  private readonly configs = new Map<string, TenantPaymentConfig>();
  private readonly stripeAdapter: PaymentProviderAdapter;
  private readonly sslCommerzAdapter: PaymentProviderAdapter;

  constructor(
    stripeAdapter?: PaymentProviderAdapter,
    sslCommerzAdapter?: PaymentProviderAdapter,
  ) {
    this.stripeAdapter = stripeAdapter ?? new StripeSandboxAdapter();
    this.sslCommerzAdapter = sslCommerzAdapter ?? new SslCommerzSandboxAdapter();
  }

  setTenantConfig(config: TenantPaymentConfig): void {
    this.configs.set(config.tenantId, {
      ...config,
      currency: config.currency.toUpperCase(),
    });
  }

  resolveAdapter(tenantId: string, fallbackCurrency = "BDT"): {
    provider: SupportedPaymentProvider;
    adapter: PaymentProviderAdapter;
  } {
    const cfg = this.configs.get(tenantId);
    const currency = (cfg?.currency ?? fallbackCurrency).toUpperCase();
    const provider: SupportedPaymentProvider =
      cfg?.paymentProvider ?? (currency === "USD" ? "stripe" : "sslcommerz");

    return {
      provider,
      adapter: provider === "stripe" ? this.stripeAdapter : this.sslCommerzAdapter,
    };
  }
}
