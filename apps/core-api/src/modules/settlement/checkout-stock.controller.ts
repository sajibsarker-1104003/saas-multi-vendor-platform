import { BadRequestException, Body, Controller, Headers, Optional, Post, Req } from "@nestjs/common";
import { Request } from "express";
import { HotpathClientService, HotpathReserveInput } from "./hotpath-client.service";
import { OutboxInboxService } from "./outbox-inbox.service";
import { Roles } from "../auth/auth.guard";

// Raw stock reserve/release (older API). Checkout uses the inventory service directly, so this
// is an operator tool: anyone else could take or free any store's stock with it.
@Roles("SUPER_ADMIN")
@Controller("checkout")
export class CheckoutStockController {
  constructor(
    private readonly hotpathClient: HotpathClientService,
    @Optional() private readonly outboxInbox?: OutboxInboxService,
  ) {}

  /**
   * The tenant comes ONLY from the tenant middleware (host / x-tenant-id resolved against the
   * DB). It used to be taken from the request body, so a caller could act on any store's stock.
   */
  private tenantOf(req: Request): string {
    const tenantId = req.tenant?.id;
    if (!tenantId) throw new BadRequestException("Unable to resolve tenant");
    return tenantId;
  }

  @Post("reserve")
  async reserve(
    @Req() req: Request,
    @Body() body: HotpathReserveInput,
    @Headers("x-idempotency-key") idempotencyHeader?: string,
  ) {
    const tenantId = this.tenantOf(req);
    const reservationId = body.reservationId ?? idempotencyHeader;
    const result = await this.hotpathClient.reserveStock({
      ...body,
      tenantId, // overrides any tenantId sent in the body
      reservationId,
    });
    if (this.outboxInbox && result?.reserved) {
      this.outboxInbox.enqueueOutbox("InventoryReserved", tenantId, {
        reservationId,
        offerId: body.offerId,
        quantity: body.quantity,
        remainingStock: result.remainingStock,
        fallbackUsed: Boolean(result.fallbackUsed),
      });
    }
    return result;
  }

  @Post("release")
  async release(
    @Req() req: Request,
    @Body() body: HotpathReserveInput,
    @Headers("x-idempotency-key") idempotencyHeader?: string,
  ) {
    const tenantId = this.tenantOf(req);
    const reservationId = body.reservationId ?? idempotencyHeader;
    const result = await this.hotpathClient.releaseStock({
      ...body,
      tenantId,
      reservationId,
    });
    if (this.outboxInbox && result?.reserved) {
      this.outboxInbox.enqueueOutbox("StockReleased", tenantId, {
        reservationId,
        offerId: body.offerId,
        quantity: body.quantity,
        remainingStock: result.remainingStock,
        fallbackUsed: Boolean(result.fallbackUsed),
      });
    }
    return result;
  }
}
