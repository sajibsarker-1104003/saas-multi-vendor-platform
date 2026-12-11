import { Body, Controller, HttpCode, NotFoundException, Param, Post, Req } from '@nestjs/common';
import { Request } from 'express';
import { Roles } from '../auth/auth.guard';
import { CourierService, CourierStatus } from './courier.service';

@Controller('api/v1')
export class CourierController {
  constructor(private readonly courier: CourierService) {}

  /** A seller (VENDOR_OWNER) ships its own sub-orders; a store admin (TENANT_ADMIN) can ship any. */
  @Roles('VENDOR_OWNER')
  @Post('sub-orders/:subOrderId/ship')
  @HttpCode(200)
  async shipSubOrder(@Req() req: Request, @Param('subOrderId') subOrderId: string) {
    const user = req.user;
    const actor = user
      ? {
          sub: user.sub,
          isAdmin: user.roles.some((r) => r === 'TENANT_ADMIN' || r === 'SUPER_ADMIN'),
        }
      : undefined;
    return this.courier.shipSubOrder(req.tenant!, subOrderId, actor);
  }

  /** Dev only: stands in for the courier's status webhook. Not reachable in production. */
  @Post('dev/courier/simulate')
  @HttpCode(200)
  async simulateCourier(
    @Req() req: Request,
    @Body() body: { courier?: string; consignmentId: string; status: CourierStatus },
  ) {
    if (process.env.NODE_ENV === 'production') throw new NotFoundException();
    return this.courier.updateFromCourier(req.tenant!, {
      courier: body.courier ?? 'dev-mock',
      consignmentId: body.consignmentId,
      status: body.status,
    });
  }
}
