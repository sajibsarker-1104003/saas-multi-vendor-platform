import { Body, Controller, Headers, Post } from "@nestjs/common";
import { HotpathClientService, HotpathReserveInput } from "./hotpath-client.service";

@Controller("checkout")
export class CheckoutStockController {
  constructor(private readonly hotpathClient: HotpathClientService) {}

  @Post("reserve")
  reserve(
    @Body() body: HotpathReserveInput,
    @Headers("x-tenant-id") tenantHeader?: string,
    @Headers("x-idempotency-key") idempotencyHeader?: string,
  ) {
    return this.hotpathClient.reserveStock({
      ...body,
      tenantId: body.tenantId ?? tenantHeader ?? "default",
      reservationId: body.reservationId ?? idempotencyHeader,
    });
  }

  @Post("release")
  release(
    @Body() body: HotpathReserveInput,
    @Headers("x-tenant-id") tenantHeader?: string,
    @Headers("x-idempotency-key") idempotencyHeader?: string,
  ) {
    return this.hotpathClient.releaseStock({
      ...body,
      tenantId: body.tenantId ?? tenantHeader ?? "default",
      reservationId: body.reservationId ?? idempotencyHeader,
    });
  }
}
