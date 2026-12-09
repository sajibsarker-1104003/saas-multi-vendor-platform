import { CheckoutStockController } from "./modules/settlement/checkout-stock.controller";
import { HotpathClientService } from "./modules/settlement/hotpath-client.service";
import { ReconciliationService } from "./modules/settlement/reconciliation.service";
import { VendorFulfillmentService } from "./modules/settlement/vendor-fulfillment.service";
import { PayoutEligibilityService } from "./modules/settlement/payout-eligibility.service";
import { ReservationSweeperService } from "./modules/settlement/reservation-sweeper.service";
import { IdempotentConsumerService } from "./modules/outbox/idempotent-consumer.service";
import { OutboxRelayService } from "./modules/outbox/outbox-relay.service";
import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { TenantDatabase } from '@platform/database';
import { TenantResolutionMiddleware } from './common/tenant.middleware';
import { InventoryService } from './modules/inventory/inventory.service';
import { StripePaymentAdapter } from './modules/payment/adapters/stripe.adapter';
import { SslCommerzPaymentAdapter } from './modules/payment/adapters/sslcommerz.adapter';
import { PaymentGatewayRegistry } from './modules/payment/payment.service';
import { LedgerService } from './modules/ledger/ledger.service';
import { CheckoutService } from './modules/checkout/checkout.service';
import { CheckoutController } from './modules/checkout/checkout.controller';
import { LedgerReadService } from './modules/ledger-read/ledger-read.service';
import { LedgerReadController } from './modules/ledger-read/ledger-read.controller';
import { SettlementService } from './modules/settlement/settlement.service';
import { SettlementController } from './modules/settlement/settlement.controller';

@Module({
  controllers: [
    CheckoutStockController,CheckoutController, LedgerReadController, SettlementController],
  providers: [
    HotpathClientService,
    {
      provide: Pool,
      useFactory: () =>
        new Pool({
          connectionString:
            process.env.DATABASE_URL ||
            'postgresql://app_user:app_password@localhost:5432/marketplace',
        }),
    },
    {
      provide: TenantDatabase,
      useFactory: (pool: Pool) => new TenantDatabase(pool),
      inject: [Pool],
    },
    {
      provide: Redis,
      useFactory: () => new Redis(process.env.REDIS_URL || 'redis://localhost:6379'),
    },
    InventoryService,
    StripePaymentAdapter,
    SslCommerzPaymentAdapter,
    PaymentGatewayRegistry,
    LedgerService,
    CheckoutService,
    LedgerReadService,
    SettlementService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TenantResolutionMiddleware).forRoutes('*');
  }
}
