import { BadRequestException, Body, Controller, Get, Headers, Post, Put, Req, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { OptionalAuth } from '../auth/auth.guard';
import { CartOwner, CartService } from './cart.service';

/**
 * The buyer's cart. Logged in: the cart belongs to the login. Guest: send the cartToken you got when
 * the cart was created in the x-cart-token header. (A logged-in buyer's x-cart-token is ignored,
 * except by /merge.)
 */
@OptionalAuth()
@Controller('api/v1/cart')
export class CartController {
  constructor(private readonly carts: CartService) {}

  private who(req: Request, cartToken?: string) {
    if (!req.tenant) throw new BadRequestException('Unknown store');
    const owner: CartOwner = req.user?.sub ? { ownerSub: req.user.sub } : { guestToken: cartToken || undefined };
    return { tenant: req.tenant, owner };
  }

  @Get()
  view(@Req() req: Request, @Headers('x-cart-token') token?: string) {
    const { tenant, owner } = this.who(req, token);
    return this.carts.view(tenant, owner);
  }

  /** Body {sellerId, sku, qty}: sets that line's quantity; qty 0 removes it. */
  @Put('items')
  setItem(@Req() req: Request, @Headers('x-cart-token') token: string | undefined, @Body() body: { sellerId: string; sku: string; qty: number }) {
    const { tenant, owner } = this.who(req, token);
    return this.carts.setItem(tenant, owner, body);
  }

  @Post('accept-prices')
  acceptPrices(@Req() req: Request, @Headers('x-cart-token') token?: string) {
    const { tenant, owner } = this.who(req, token);
    return this.carts.acceptPrices(tenant, owner);
  }

  /** Logged in, with the old guest token in x-cart-token: moves the guest cart into yours. */
  @Post('merge')
  merge(@Req() req: Request, @Headers('x-cart-token') token?: string) {
    if (!req.user?.sub) throw new UnauthorizedException('Login required to merge a guest cart');
    if (!req.tenant) throw new BadRequestException('Unknown store');
    return this.carts.mergeGuestCart(req.tenant, req.user.sub, token);
  }

  @Post('checkout')
  checkout(
    @Req() req: Request,
    @Headers('x-cart-token') token: string | undefined,
    @Headers('idempotency-key') idempotencyKey: string,
    @Body() body: { customerEmail?: string },
  ) {
    const { tenant, owner } = this.who(req, token);
    // A logged-in buyer pays with their account email unless they give another one.
    const email = body?.customerEmail ?? req.user?.email;
    return this.carts.checkoutCart(tenant, owner, email, idempotencyKey);
  }
}
