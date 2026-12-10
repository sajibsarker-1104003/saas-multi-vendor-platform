import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
  SetMetadata,
  ForbiddenException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PlatformRole, hasMinRole } from '@platform/contracts';
import { JwtService } from './jwt.service';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ROLES_KEY = 'roles';
export const Roles = (...roles: PlatformRole[]) => SetMetadata(ROLES_KEY, roles);

/**
 * Login is optional: no token -> anonymous (req.user unset); a token -> verified like anywhere else
 * (a bad or foreign-store token is still refused). Unlike @Public(), which ignores tokens entirely.
 */
export const OPTIONAL_AUTH_KEY = 'optionalAuth';
export const OptionalAuth = () => SetMetadata(OPTIONAL_AUTH_KEY, true);

export const REQUIRE_TENANT_KEY = 'requireTenant';
export const RequireTenant = () => SetMetadata(REQUIRE_TENANT_KEY, true);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const authHeader = (req.headers['authorization'] as string | undefined) || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

    // Allow local unauthenticated mode for smoke tests when AUTH_OPTIONAL=true
    if (!token) {
      const optional = this.reflector.getAllAndOverride<boolean>(OPTIONAL_AUTH_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
      if (optional || process.env.AUTH_OPTIONAL === 'true') {
        return true;
      }
      throw new UnauthorizedException('Missing Bearer token');
    }

    const user = await this.jwt.verifyBearerToken(token);
    req.user = user;

    // If JWT carries tid, it must match resolved tenant (anti cross-tenant token reuse)
    if (user.tenantId && req.tenant?.id && user.tenantId !== req.tenant.id) {
      if (!user.roles.includes('SUPER_ADMIN')) {
        throw new ForbiddenException('JWT tid does not match resolved tenant');
      }
    }

    const requiredRoles = this.reflector.getAllAndOverride<PlatformRole[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requiredRoles?.length) {
      const ok = requiredRoles.some((r) => hasMinRole(user.roles, r));
      if (!ok) {
        throw new ForbiddenException(`Requires one of roles: ${requiredRoles.join(', ')}`);
      }
      // A store role only counts in its own store: a TENANT_ADMIN token without a tid claim
      // used to work in every store.
      if (!user.roles.includes('SUPER_ADMIN') && (!user.tenantId || user.tenantId !== req.tenant?.id)) {
        throw new ForbiddenException('This token is not for this store');
      }
    }

    const requireTenant = this.reflector.getAllAndOverride<boolean>(REQUIRE_TENANT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (requireTenant && !req.tenant?.id && !user.tenantId) {
      throw new ForbiddenException('Tenant context required');
    }

    return true;
  }
}
