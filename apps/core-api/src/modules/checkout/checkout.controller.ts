import { Body, Controller, Headers, Param, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { CheckoutItemInput, CheckoutService } from './checkout.service';

@Controller('api/v1/checkout')
export class CheckoutController {
  constructor(private readonly checkoutService: CheckoutService) {}

  @Post()
  async createCheckout(
    @Req() req: Request,
    @Headers('idempotency-key') idempotencyKey: string,
    @Body() body: { customerEmail: string; items: CheckoutItemInput[] },
  ) {
    return this.checkoutService.initiateCheckout(
      req.tenant!,
      idempotencyKey,
      body.customerEmail,
      body.items,
    );
  }

  @Post(':orderGroupId/confirm')
  async confirmCheckout(
    @Req() req: Request,
    @Param('orderGroupId') orderGroupId: string,
  ) {
    return this.checkoutService.confirmOrderPayment(req.tenant!, orderGroupId);
  }
}
