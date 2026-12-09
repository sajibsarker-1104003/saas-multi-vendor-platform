import { Body, Controller, Param, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import {
  RefundOrderInput,
  SellerPayoutInput,
  SettlementService,
  WebhookEventInput,
} from './settlement.service';

@Controller('api/v1')
export class SettlementController {
  constructor(private readonly settlementService: SettlementService) {}

  @Post('webhooks/:provider')
  async handleWebhook(
    @Req() req: Request,
    @Param('provider') provider: string,
    @Body() body: Omit<WebhookEventInput, 'provider'>,
  ) {
    const normalizedProvider = provider === 'sslcommerz' ? 'sslcommerz' : 'stripe';
    return this.settlementService.handlePaymentWebhook(req.tenant!, {
      ...body,
      provider: normalizedProvider,
    });
  }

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

  @Post('payouts/seller')
  async settleSellerPayout(@Req() req: Request, @Body() body: SellerPayoutInput) {
    return this.settlementService.settleSellerPayout(req.tenant!, body);
  }
}
