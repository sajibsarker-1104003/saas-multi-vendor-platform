import { Injectable, BadRequestException } from '@nestjs/common';
import { PaymentGatewayName, PaymentProviderAdapter } from '@platform/contracts';
import { StripePaymentAdapter } from './adapters/stripe.adapter';
import { SslCommerzPaymentAdapter } from './adapters/sslcommerz.adapter';

@Injectable()
export class PaymentGatewayRegistry {
  private readonly adapters = new Map<PaymentGatewayName, PaymentProviderAdapter>();

  constructor(
    stripeAdapter: StripePaymentAdapter,
    sslCommerzAdapter: SslCommerzPaymentAdapter,
  ) {
    this.adapters.set('stripe', stripeAdapter);
    this.adapters.set('sslcommerz', sslCommerzAdapter);
  }

  getAdapter(provider: PaymentGatewayName): PaymentProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new BadRequestException(`Unsupported payment provider: ${provider}`);
    }
    return adapter;
  }
}
