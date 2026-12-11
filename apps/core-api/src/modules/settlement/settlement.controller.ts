import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  RawBodyRequest,
  Req,
} from '@nestjs/common';
import { Request } from 'express';
import { Public, Roles } from '../auth/auth.guard';
import {
  RefundOrderInput,
  SellerPayoutInput,
  SettlementService,
  SimulatePaymentInput,
} from './settlement.service';

@Controller('api/v1')
export class SettlementController {
  constructor(private readonly settlementService: SettlementService) {}

  /**
   * Called by Stripe / SSLCommerz, never by a browser. No JWT and no tenant header:
   * the adapter verifies the signature and the tenant comes from verified metadata.
   */
  @Public()
  @Post('webhooks/:provider')
  @HttpCode(200)
  async handleWebhook(@Req() req: RawBodyRequest<Request>, @Param('provider') provider: string) {
    const headers = req.headers as Record<string, string>;

    if (provider === 'stripe') {
      if (!req.rawBody) {
        throw new BadRequestException('Raw body unavailable (rawBody must be enabled in main.ts)');
      }
      return this.settlementService.processProviderWebhook('stripe', req.rawBody, headers);
    }
    if (provider === 'sslcommerz') {
      // SSLCommerz posts application/x-www-form-urlencoded; Nest has already parsed it.
      return this.settlementService.processProviderWebhook('sslcommerz', req.body, headers);
    }
    throw new NotFoundException(`Unknown payment provider: ${provider}`);
  }

  /** Dev-only replacement for the old unsigned webhook (used by the web console + smoke test). */
  @Post('dev/payments/simulate')
  @HttpCode(200)
  async simulatePayment(@Req() req: Request, @Body() body: SimulatePaymentInput) {
    const provider = body.provider === 'stripe' ? 'stripe' : 'sslcommerz';
    return this.settlementService.simulatePayment(req.tenant!, { ...body, provider });
  }

  @Roles('TENANT_ADMIN') // money leaves the store: admin of THIS store only
  @Post('orders/:orderGroupId/refund')
  async refundOrder(
    @Req() req: Request,
    @Param('orderGroupId') orderGroupId: string,
    @Body() body: Omit<RefundOrderInput, 'orderGroupId'>,
  ) {
    return this.settlementService.refundOrder(req.tenant!, {
      ...body,
      orderGroupId,
    });
  }

  @Roles('TENANT_ADMIN')
  @Post('payouts/seller')
  async settleSellerPayout(@Req() req: Request, @Body() body: SellerPayoutInput) {
    return this.settlementService.settleSellerPayout(req.tenant!, body);
  }
  @Roles('TENANT_ADMIN')
  @Get('payouts/seller/:sellerId/balance')
  async sellerBalance(@Req() req: Request, @Param('sellerId') sellerId: string) {
    return this.settlementService.getPayableBalance(req.tenant!, sellerId);
  }
}
