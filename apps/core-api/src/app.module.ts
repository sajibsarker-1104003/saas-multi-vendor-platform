import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { TenantDatabase } from '@platform/database';

import { TenantResolutionMiddleware } from './common/tenant.middleware';
import { JwtService } from './modules/auth/jwt.service';
import { AuthGuard } from './modules/auth/auth.guard';
import { AuthController } from './modules/auth/auth.controller';
import { HealthController } from './modules/health/health.controller';
import { TemporalClientService } from './modules/temporal/temporal.client';
import { KafkaPublisherService } from './modules/events/kafka-publisher.service';

import { CheckoutStockController } from './modules/settlement/checkout-stock.controller';
import { HotpathClientService } from './modules/settlement/hotpath-client.service';
import { ReconciliationService } from './modules/settlement/reconciliation.service';
import { VendorFulfillmentService } from './modules/settlement/vendor-fulfillment.service';
import { PayoutEligibilityService } from './modules/settlement/payout-eligibility.service';
import { ReservationSweeperService } from './modules/settlement/reservation-sweeper.service';
import { IdempotentConsumerService } from './modules/outbox/idempotent-consumer.service';
import { OutboxRelayService } from './modules/outbox/outbox-relay.service';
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
import { CheckoutSagaService } from './modules/settlement/checkout-saga.service';
import { OutboxInboxService } from './modules/settlement/outbox-inbox.service';
import { LedgerCommissionService } from './modules/settlement/ledger-commission.service';
import { PayoutReconciliationService } from './modules/settlement/payout-reconciliation.service';

import { SellerKycService } from './modules/sellers/seller-kyc.service';
import { KycAdminController, SellerController } from './modules/sellers/seller-kyc.controller';

import { CatalogService } from './modules/catalog/catalog.service';
import { CatalogController, SellerCatalogController } from './modules/catalog/catalog.controller';

import { SearchService } from './modules/search/search.service';
import { SearchController } from './modules/search/search.controller';

import { CartService } from './modules/cart/cart.service';

import { CourierService } from './modules/courier/courier.service';
import { CourierController } from './modules/courier/courier.controller';
import { CartController } from './modules/cart/cart.controller';

export const PG_POOL = 'PG_POOL';

@Module({
  controllers: [
    AuthController,
    HealthController,
    CheckoutController,
    CheckoutStockController,
    LedgerReadController,
    SettlementController,
    SellerController,
    KycAdminController,
    SellerCatalogController,
    CatalogController,
    SearchController,
    CartController,
    CourierController,
  ],
  providers: [
    {
      provide: PG_POOL,
      useFactory: () =>
        new Pool({
          connectionString:
            process.env.DATABASE_URL ||
            'postgresql://app_user:app_password@localhost:5432/marketplace',
        }),
    },
    {
      provide: Pool,
      useExisting: PG_POOL,
    },
    {
      provide: TenantDatabase,
      useFactory: (pool: Pool) => new TenantDatabase(pool),
      inject: [PG_POOL],
    },
    {
      provide: Redis,
      useFactory: () => new Redis(process.env.REDIS_URL || 'redis://localhost:6379'),
    },
    TenantResolutionMiddleware,
    JwtService,
    { provide: APP_GUARD, useClass: AuthGuard },
    TemporalClientService,
    KafkaPublisherService,
    InventoryService,
    SellerKycService,
    CatalogService,
    SearchService,
    CartService,
    CourierService,
    StripePaymentAdapter,
    SslCommerzPaymentAdapter,
    PaymentGatewayRegistry,
    LedgerService,
    CheckoutService,
    LedgerReadService,
    SettlementService,
    HotpathClientService,
    ReconciliationService,
    VendorFulfillmentService,
    PayoutEligibilityService,
    ReservationSweeperService,
    IdempotentConsumerService,
    OutboxRelayService,
    CheckoutSagaService,
    OutboxInboxService,
    LedgerCommissionService,
    PayoutReconciliationService,
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(TenantResolutionMiddleware).forRoutes('*');
  }
}
