import { Body, Controller, Headers, Optional, Post } from "@nestjs/common";
import { HotpathClientService, HotpathReserveInput } from "./hotpath-client.service";
import { OutboxInboxService } from "./outbox-inbox.service";

@Controller("checkout")
export class CheckoutStockController {
  constructor(
    private readonly hotpathClient: HotpathClientService,
    @Optional() private readonly outboxInbox?: OutboxInboxService,
  ) {}

  @Post("reserve")
  async reserve(
    @Body() body: HotpathReserveInput,
    @Headers("x-tenant-id") tenantHeader?: string,
    @Headers("x-idempotency-key") idempotencyHeader?: string,
  ) {
    const tenantId = body.tenantId ?? tenantHeader ?? "default";
    const reservationId = body.reservationId ?? idempotencyHeader;
    const result = await this.hotpathClient.reserveStock({
      ...body,
      tenantId,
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
    @Body() body: HotpathReserveInput,
    @Headers("x-tenant-id") tenantHeader?: string,
    @Headers("x-idempotency-key") idempotencyHeader?: string,
  ) {
    const tenantId = body.tenantId ?? tenantHeader ?? "default";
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
