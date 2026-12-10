import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { KeyObject, createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
import type { JsonWebKey as NodeJwk } from 'node:crypto';
import { JwtClaims, JwtClaimsSchema, PlatformRole } from '@platform/contracts';
import { AuthenticatedUser } from './auth.types';

export type AuthMode = 'local' | 'oidc';
export const DEV_JWT_SECRET = 'local-dev-jwt-secret-change-me';
const CLOCK_SKEW_SECONDS = 60;
const JWKS_TTL_MS = 5 * 60_000;
/** An unknown `kid` may mean Keycloak rotated its keys: refetch, but at most this often. */
const JWKS_MIN_REFRESH_MS = 30_000;

/** AUTH_MODE: `local` (dev, HS256 with AUTH_JWT_SECRET) or `oidc` (Keycloak, RS256 checked against JWKS). */
export function authMode(env: NodeJS.ProcessEnv = process.env): AuthMode {
  const mode = (env.AUTH_MODE ?? 'local').trim().toLowerCase();
  if (mode !== 'local' && mode !== 'oidc') throw new Error(`AUTH_MODE must be "local" or "oidc", got "${env.AUTH_MODE}"`);
  return mode;
}

/**
 * Checked once at startup. In production the API refuses to start with a setup that lets
 * anyone forge a login; in development it only warns.
 */
export function checkAuthConfig(env: NodeJS.ProcessEnv = process.env): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const production = env.NODE_ENV === 'production';
  let mode: AuthMode = 'local';
  try {
    mode = authMode(env);
  } catch (e) {
    errors.push((e as Error).message);
  }
  if (production) {
    if (mode !== 'oidc') errors.push('AUTH_MODE must be "oidc" in production (local HS256 logins are dev only)');
    if (env.AUTH_OPTIONAL === 'true') errors.push('AUTH_OPTIONAL=true is not allowed in production (it skips role checks)');
  }
  if (mode === 'oidc') {
    if (!env.AUTH_JWKS_URL) errors.push('AUTH_MODE=oidc needs AUTH_JWKS_URL');
    if (!env.AUTH_JWT_ISSUER) errors.push('AUTH_MODE=oidc needs AUTH_JWT_ISSUER (tokens from any other issuer are refused)');
  } else {
    const secret = env.AUTH_JWT_SECRET ?? '';
    if (!secret || secret === DEV_JWT_SECRET) warnings.push('AUTH_JWT_SECRET is the public dev default: anyone can mint tokens. Dev only.');
    else if (secret.length < 32) warnings.push('AUTH_JWT_SECRET is shorter than 32 characters');
    warnings.push('AUTH_MODE=local: /auth/local/login hands out any role. Dev only.');
  }
  if (!production && env.AUTH_OPTIONAL !== 'false') {
    warnings.push('AUTH_OPTIONAL is on: requests without a token skip role checks. Dev only.');
  }
  return { errors, warnings };
}

type Jwk = NodeJwk & { kid?: string; use?: string; alg?: string };

/**
 * Verifies Bearer tokens. Exactly one algorithm per mode, never chosen by the token:
 *   local -> HS256 with AUTH_JWT_SECRET;  oidc -> RS256 with a key from AUTH_JWKS_URL.
 * (Before: an HS256 token was accepted in every mode, and RS256 signatures were not checked at all.)
 * Also checks exp (required), nbf, iss, and aud when AUTH_JWT_AUDIENCE is set.
 */
@Injectable()
export class JwtService {
  private readonly logger = new Logger(JwtService.name);
  private readonly mode = authMode();
  private readonly secret = process.env.AUTH_JWT_SECRET || DEV_JWT_SECRET;
  private readonly issuer = process.env.AUTH_JWT_ISSUER || 'http://localhost:8081/realms/platform';
  private readonly audience = process.env.AUTH_JWT_AUDIENCE || '';
  private readonly jwksUrl = process.env.AUTH_JWKS_URL || '';
  private jwks: { keys: Map<string, KeyObject>; single?: KeyObject; fetchedAt: number } | null = null;
  private jwksLoading: Promise<void> | null = null;

  get authMode(): AuthMode {
    return this.mode;
  }

  async verifyBearerToken(token: string): Promise<AuthenticatedUser> {
    const parts = token.split('.');
    if (parts.length !== 3) throw new UnauthorizedException('Malformed JWT');

    const [headerB64, payloadB64, sigB64] = parts;
    // Garbage in a token is the caller's mistake (401), not a server error.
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

    const signed = `${headerB64}.${payloadB64}`;
    if (this.mode === 'local') {
      if (header.alg !== 'HS256') throw new UnauthorizedException('Only HS256 tokens are accepted in AUTH_MODE=local');
      this.verifyHs256(signed, sigB64);
    } else {
      if (header.alg !== 'RS256') throw new UnauthorizedException('Only RS256 tokens are accepted');
      await this.verifyRs256(signed, sigB64, header.kid);
    }

    this.checkTimeAndIssuer(payloadRaw);

    const parsed = JwtClaimsSchema.safeParse(this.normalizeClaims(payloadRaw));
    if (!parsed.success) {
      this.logger.warn(`JWT claim validation failed: ${parsed.error.message}`);
      throw new UnauthorizedException('Invalid JWT claims');
    }
    const claims = parsed.data;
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

  /** Issue a local HS256 token (dev login and tests). Refused outside AUTH_MODE=local. */
  signLocal(claims: Partial<JwtClaims> & { sub: string }): string {
    if (this.mode !== 'local') throw new Error('signLocal is only available in AUTH_MODE=local');
    const header = { alg: 'HS256', typ: 'JWT' };
    const now = Math.floor(Date.now() / 1000);
    const body = { iss: this.issuer, iat: now, exp: now + 60 * 60 * 8, roles: [], ...claims };
    const h = Buffer.from(JSON.stringify(header)).toString('base64url');
    const p = Buffer.from(JSON.stringify(body)).toString('base64url');
    const sig = createHmac('sha256', this.secret).update(`${h}.${p}`).digest('base64url');
    return `${h}.${p}.${sig}`;
  }

  private verifyHs256(data: string, sigB64: string) {
    const expected = createHmac('sha256', this.secret).update(data).digest();
    const actual = Buffer.from(sigB64, 'base64url');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new UnauthorizedException('Invalid JWT signature');
    }
  }

  private async verifyRs256(data: string, sigB64: string, kid?: string) {
    const key = await this.publicKeyFor(kid);
    const ok = verify('RSA-SHA256', Buffer.from(data), key, Buffer.from(sigB64, 'base64url'));
    if (!ok) throw new UnauthorizedException('Invalid JWT signature');
  }

  private checkTimeAndIssuer(raw: Record<string, unknown>) {
    const now = Math.floor(Date.now() / 1000);
    if (typeof raw.exp !== 'number') throw new UnauthorizedException('Token has no expiry');
    if (raw.exp + CLOCK_SKEW_SECONDS < now) throw new UnauthorizedException('Token expired');
    if (typeof raw.nbf === 'number' && raw.nbf - CLOCK_SKEW_SECONDS > now) throw new UnauthorizedException('Token not valid yet');
    if (raw.iss !== this.issuer) throw new UnauthorizedException('Token issuer not accepted');
    if (this.audience) {
      const aud = Array.isArray(raw.aud) ? raw.aud : [raw.aud];
      if (!aud.includes(this.audience)) throw new UnauthorizedException('Token audience not accepted');
    }
  }

  /** The JWKS key for `kid` (or the only key, when the token names none). Cached; refetched on an unknown kid. */
  private async publicKeyFor(kid?: string): Promise<KeyObject> {
    const pick = () => (kid ? this.jwks?.keys.get(kid) : this.jwks?.single);
    const age = this.jwks ? Date.now() - this.jwks.fetchedAt : Infinity;
    if (!this.jwks || age > JWKS_TTL_MS || (!pick() && age > JWKS_MIN_REFRESH_MS)) {
      await this.loadJwks();
    }
    const key = pick();
    if (!key) throw new UnauthorizedException('Unknown signing key');
    return key;
  }

  private async loadJwks() {
    // Many requests at once share one download.
    this.jwksLoading ??= (async () => {
      try {
        const res = await fetch(this.jwksUrl, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { keys?: Jwk[] };
        const keys = new Map<string, KeyObject>();
        const rsa = (body.keys ?? []).filter((k) => k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
        for (const jwk of rsa) {
          if (jwk.kid) keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
        }
        const single = rsa.length === 1 ? createPublicKey({ key: rsa[0], format: 'jwk' }) : undefined;
        this.jwks = { keys, single, fetchedAt: Date.now() };
      } catch (err) {
        // Keep using the keys we had (if any): Keycloak being briefly down must not log everyone out.
        this.logger.warn(`JWKS fetch from ${this.jwksUrl} failed: ${(err as Error).message}`);
        if (!this.jwks) throw new UnauthorizedException('Unable to validate token right now');
      } finally {
        this.jwksLoading = null;
      }
    })();
    return this.jwksLoading;
  }

  private normalizeClaims(raw: Record<string, unknown>): Record<string, unknown> {
    const realmAccess = (raw.realm_access as { roles?: string[] } | undefined)?.roles ?? [];
    const clientAccess =
      (raw.resource_access as Record<string, { roles?: string[] }> | undefined)?.platform?.roles ?? [];
    const ownRoles = Array.isArray(raw.roles) ? (raw.roles as unknown[]) : [];
    const roles = [...realmAccess, ...clientAccess, ...ownRoles]
      .filter((r): r is string => typeof r === 'string')
      .map((r) => r.toUpperCase().replace(/-/g, '_'))
      .filter((r) => ['SUPER_ADMIN', 'TENANT_ADMIN', 'VENDOR_OWNER', 'VENDOR_STAFF', 'CUSTOMER'].includes(r));
    return { ...raw, tid: raw.tid ?? raw.tenant_id, roles, seller_id: raw.seller_id ?? raw.sellerId };
  }
}
