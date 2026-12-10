import { Body, Controller, Get, NotFoundException, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtService } from './jwt.service';
import { Public } from './auth.guard';
import { PlatformRole } from '@platform/contracts';

class LocalLoginDto {
  email!: string;
  role?: PlatformRole;
  tenantId?: string;
  sellerId?: string;
}

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(private readonly jwt: JwtService) {}

  @Public()
  @Post('local/login')
  @ApiOperation({
    summary: 'Issue local HS256 JWT (dev only)',
    description:
      'Maps email → demo users. Use when Keycloak is not running. Set AUTH_MODE=local.',
  })
  localLogin(@Body() body: LocalLoginDto) {
    // Hands out any role to anyone: only in AUTH_MODE=local outside production. Otherwise it does not exist.
    if (this.jwt.authMode !== 'local' || process.env.NODE_ENV === 'production') throw new NotFoundException();
    const role = body.role ?? 'TENANT_ADMIN';
    const token = this.jwt.signLocal({
      sub: body.email,
      email: body.email,
      preferred_username: body.email.split('@')[0],
      tid: body.tenantId,
      roles: [role],
      seller_id: body.sellerId,
    });
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_in: 28800,
      claims: { email: body.email, roles: [role], tid: body.tenantId },
    };
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Current authenticated principal' })
  me(@Req() req: { user?: unknown; tenant?: unknown }) {
    return { user: req.user ?? null, tenant: req.tenant ?? null };
  }
}
