import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { Request } from 'express';
import { Roles } from '../auth/auth.guard';
import { KycInput, SellerKycService } from './seller-kyc.service';

/**
 * These routes always need a real login, even with AUTH_OPTIONAL=true (that flag lets
 * requests with no token through the guard, roles included), and a tenant.
 */
export function caller(req: Request) {
  if (!req.user?.sub) throw new UnauthorizedException('Login required');
  if (!req.tenant) throw new BadRequestException('Unknown store');
  return { tenant: req.tenant, user: req.user };
}

@Controller('api/v1/sellers')
export class SellerController {
  constructor(private readonly kyc: SellerKycService) {}

  /** Open a store (status PENDING until a store admin approves its KYC). */
  @Post()
  apply(@Req() req: Request, @Body() body: { storeName: string }) {
    const { tenant, user } = caller(req);
    return this.kyc.apply(tenant, user.sub, body?.storeName);
  }

  @Get('me')
  mine(@Req() req: Request) {
    const { tenant, user } = caller(req);
    return this.kyc.getMine(tenant, user.sub);
  }

  @Post('me/kyc')
  submit(@Req() req: Request, @Body() body: KycInput) {
    const { tenant, user } = caller(req);
    return this.kyc.submitKyc(tenant, user.sub, body);
  }
}

@Controller('api/v1/admin/kyc')
@Roles('TENANT_ADMIN')
export class KycAdminController {
  constructor(private readonly kyc: SellerKycService) {}

  /** A store admin reviews only their own store: the token's tenant must be this one. */
  private admin(req: Request) {
    const { tenant, user } = caller(req);
    if (!user.roles.includes('SUPER_ADMIN') && user.tenantId !== tenant.id) {
      throw new ForbiddenException('Your admin token is not for this store');
    }
    return { tenant, user };
  }

  @Get()
  list(@Req() req: Request, @Query('status') status?: string, @Query('limit') limit?: string) {
    const { tenant } = this.admin(req);
    return this.kyc.listForReview(tenant, status ?? 'SUBMITTED', Number(limit ?? 50));
  }

  @Post(':id/approve')
  approve(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    const { tenant, user } = this.admin(req);
    return this.kyc.approve(tenant, user.sub, id);
  }

  @Post(':id/reject')
  reject(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: { reason: string }) {
    const { tenant, user } = this.admin(req);
    return this.kyc.reject(tenant, user.sub, id, body?.reason);
  }
}
