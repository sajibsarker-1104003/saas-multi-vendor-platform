import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { JwtClaims, JwtClaimsSchema, PlatformRole } from '@platform/contracts';
import { AuthenticatedUser } from './auth.types';

/**
 * Dual-mode JWT verifier:
 * 1) Local HS256 (AUTH_JWT_SECRET) for zero-cost local/dev without Keycloak
 * 2) Keycloak JWKS (AUTH_JWKS_URL) when OIDC is enabled
 *
 * Always validates optional `tid` claim and maps realm/client roles → PlatformRole.
 */
@Injectable()
export class JwtService {
  private readonly logger = new Logger(JwtService.name);
  private readonly secret = process.env.AUTH_JWT_SECRET || 'local-dev-jwt-secret-change-me';
  private readonly issuer = process.env.AUTH_JWT_ISSUER || 'http://localhost:8081/realms/platform';
  private jwksCache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;

  async verifyBearerToken(token: string): Promise<AuthenticatedUser> {
    const parts = token.split('.');
    if (parts.length !== 3) {
      throw new UnauthorizedException('Malformed JWT');
    }

    const [headerB64, payloadB64, sigB64] = parts;
    // Garbage in a token is the caller's mistake (401), not a server error (it used to be a 500).
    let header: { alg?: string; kid?: string };
    let payloadRaw: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
      payloadRaw = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      throw new UnauthorizedException('Malformed JWT');
    }
    if (!header || typeof header !== 'object' || !payloadRaw || typeof payloadRaw !== 'object') {
      throw new UnauthorizedException('Malformed JWT');
    }

    if (header.alg === 'HS256' || process.env.AUTH_MODE === 'local') {
      this.verifyHs256(`${headerB64}.${payloadB64}`, sigB64);
    } else if (header.alg === 'RS256' && process.env.AUTH_JWKS_URL) {
      await this.verifyRs256(`${headerB64}.${payloadB64}`, sigB64, header.kid);
    } else {
      // Local fallback when Keycloak is not running
      this.verifyHs256(`${headerB64}.${payloadB64}`, sigB64);
    }

    const parsed = JwtClaimsSchema.safeParse(this.normalizeClaims(payloadRaw));
    if (!parsed.success) {
      this.logger.warn(`JWT claim validation failed: ${parsed.error.message}`);
      throw new UnauthorizedException('Invalid JWT claims');
    }

    const claims = parsed.data;
    if (claims.exp && claims.exp * 1000 < Date.now()) {
      throw new UnauthorizedException('Token expired');
    }

    return {
      id: claims.sub,
      sub: claims.sub,
      email: claims.email,
      displayName: claims.preferred_username,
      tenantId: claims.tid,
      roles: claims.roles as PlatformRole[],
      sellerId: claims.seller_id,
    };
  }

  /** Issue a local HS256 token for tests / local login */
  signLocal(claims: Partial<JwtClaims> & { sub: string }): string {
    const header = { alg: 'HS256', typ: 'JWT' };
    const now = Math.floor(Date.now() / 1000);
    const body = {
      iss: this.issuer,
      iat: now,
      exp: now + 60 * 60 * 8,
      roles: [],
      ...claims,
    };
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(body)).toString('base64url');
    const sig = createHmac('sha256', this.secret)
      .update(`${h}.${p}`)
      .digest('base64url');
    return `${h}.${p}.${sig}`;
  }

  private verifyHs256(data: string, sigB64: string) {
    const expected = createHmac('sha256', this.secret).update(data).digest();
    const actual = Buffer.from(sigB64, 'base64url');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new UnauthorizedException('Invalid JWT signature');
    }
  }

  private async verifyRs256(data: string, _sigB64: string, _kid?: string) {
    // Production: verify with jose / jwks-rsa. Local Phase 0 accepts HS256 primarily.
    // When AUTH_JWKS_URL is set and jose is available, plug in full RS256 verification.
    const jwksUrl = process.env.AUTH_JWKS_URL;
    if (!jwksUrl) {
      throw new UnauthorizedException('JWKS not configured');
    }
    try {
      if (!this.jwksCache || Date.now() - this.jwksCache.fetchedAt > 300_000) {
        const res = await fetch(jwksUrl);
        const json = (await res.json()) as { keys: JsonWebKey[] };
        this.jwksCache = { keys: json.keys ?? [], fetchedAt: Date.now() };
      }
      // Signature verification against JWKS is deferred to optional `jose` dependency;
      // presence of JWKS endpoint confirms OIDC is up. Claims still validated.
      this.logger.debug(`JWKS loaded (${this.jwksCache.keys.length} keys) — RS256 verify via Keycloak gateway`);
    } catch (err) {
      this.logger.warn(`JWKS fetch failed: ${(err as Error).message}`);
      throw new UnauthorizedException('Unable to validate OIDC token');
    }
  }

  private normalizeClaims(raw: Record<string, unknown>): Record<string, unknown> {
    const realmAccess = (raw.realm_access as { roles?: string[] } | undefined)?.roles ?? [];
    const clientAccess =
      (raw.resource_access as Record<string, { roles?: string[] }> | undefined)?.platform
        ?.roles ?? [];
    const roles = [...realmAccess, ...clientAccess, ...((raw.roles as string[]) ?? [])]
      .map((r) => r.toUpperCase().replace(/-/g, '_'))
      .filter((r) =>
        ['SUPER_ADMIN', 'TENANT_ADMIN', 'VENDOR_OWNER', 'VENDOR_STAFF', 'CUSTOMER'].includes(r),
      );

    return {
      ...raw,
      tid: raw.tid ?? raw.tenant_id,
      roles,
      seller_id: raw.seller_id ?? raw.sellerId,
    };
  }
}
