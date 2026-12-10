import { Body, Controller, Headers, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { CheckoutItemInput, CheckoutService } from './checkout.service';
import { OptionalAuth } from '../auth/auth.guard';

// Guests may check out (prices come from the catalog, never from the request).
@OptionalAuth()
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

  // POST /:orderGroupId/confirm was removed: it confirmed orders without any payment.
  // Orders are confirmed only by a verified provider webhook (or, in dev, /api/v1/dev/payments/simulate).
}
