import { Injectable, NestMiddleware, BadRequestException, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';
import Redis from 'ioredis';

export interface TenantContext {
  id: string;
  slug: string;
  currency: 'USD' | 'BDT';
  paymentProvider: 'stripe' | 'sslcommerz';
  maxSellersPerCart: number;
  customDomain?: string | null;
}

declare global {
  namespace Express {
    interface Request {
      tenant?: TenantContext;
    }
  }
}

@Injectable()
export class TenantResolutionMiddleware implements NestMiddleware {
  private readonly logger = new Logger(TenantResolutionMiddleware.name);
  private redis: Redis | null = null;

  constructor(private readonly pool: Pool) {
    try {
      this.redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
        maxRetriesPerRequest: 1,
        lazyConnect: true,
      });
      this.redis.connect().catch(() => {
        this.redis = null;
      });
    } catch {
      this.redis = null;
    }
  }

  async use(req: Request, _res: Response, next: NextFunction) {
    // originalUrl, not req.path: Nest mounts this middleware with a wildcard, which makes
    // req.path always "/" — that made every route look public and left req.tenant unset.
    const path = (req.originalUrl || req.url || '').split('?')[0];
    const isPublicPath =
      path === '/' ||
      path.startsWith('/health') ||
      path.startsWith('/docs') ||
      path.startsWith('/api-json') ||
      path.startsWith('/auth') ||
      // Payment providers send no tenant header; the webhook handler reads the tenant
      // from signature-verified metadata instead.
      path.startsWith('/api/v1/webhooks/');

    // Public routes: never block on tenant/DB
    if (isPublicPath) {
      return next();
    }

    const explicitTenantId = req.header('x-tenant-id');
    const slugHeader = req.header('x-tenant-slug');
    const host = (req.header('x-forwarded-host') || req.header('host') || '')
      .split(',')[0]
      .trim()
      .split(':')[0]
      .toLowerCase();

    let tenant: TenantContext | null = null;

    try {
      if (explicitTenantId) {
        tenant = await this.loadById(explicitTenantId);
      } else if (host) {
        tenant = await this.loadByHost(host);
      }
      if (!tenant && slugHeader) {
        tenant = await this.loadBySlug(slugHeader);
      }
    } catch (err) {
      this.logger.warn(`Tenant resolve failed: ${(err as Error).message}`);
      throw new BadRequestException('Tenant resolution failed (database error)');
    }

    if (!tenant) {
      throw new BadRequestException(
        'Unable to resolve active tenant from Host, x-tenant-id, or x-tenant-slug',
      );
    }

    req.tenant = tenant;
    next();
  }

  private async loadById(id: string): Promise<TenantContext | null> {
    const cacheKey = `tenant:id:${id}`;
    const cached = await this.cacheGet(cacheKey);
    if (cached) return cached;

    const { rows } = await this.pool.query(
      `SELECT id, slug, currency, payment_provider, max_sellers_per_cart, custom_domain
       FROM tenants WHERE id = $1 AND status = 'ACTIVE'`,
      [id],
    );
    if (!rows[0]) return null;
    const ctx = this.mapRow(rows[0]);
    await this.cacheSet(cacheKey, ctx);
    return ctx;
  }

  private async loadBySlug(slug: string): Promise<TenantContext | null> {
    const cacheKey = `tenant:slug:${slug}`;
    const cached = await this.cacheGet(cacheKey);
    if (cached) return cached;

    const { rows } = await this.pool.query(
      `SELECT id, slug, currency, payment_provider, max_sellers_per_cart, custom_domain
       FROM tenants WHERE slug = $1 AND status = 'ACTIVE'`,
      [slug],
    );
    if (!rows[0]) return null;
    const ctx = this.mapRow(rows[0]);
    await this.cacheSet(cacheKey, ctx);
    return ctx;
  }

  private async loadByHost(host: string): Promise<TenantContext | null> {
    const cacheKey = `tenant:domain:${host}`;
    const cached = await this.cacheGet(cacheKey);
    if (cached) return cached;

    let result = await this.pool.query(
      `SELECT t.id, t.slug, t.currency, t.payment_provider, t.max_sellers_per_cart, t.custom_domain
       FROM tenants t
       LEFT JOIN tenant_domains d ON d.tenant_id = t.id
       WHERE t.status = 'ACTIVE'
         AND (t.custom_domain = $1 OR d.domain = $1)
       LIMIT 1`,
      [host],
    );

    if (result.rowCount === 0) {
      const subdomain = host.split('.')[0];
      if (subdomain && subdomain !== 'localhost' && subdomain !== 'www') {
        result = await this.pool.query(
          `SELECT id, slug, currency, payment_provider, max_sellers_per_cart, custom_domain
           FROM tenants WHERE slug = $1 AND status = 'ACTIVE'`,
          [subdomain],
        );
      }
    }

    if (!result.rows[0]) return null;
    const ctx = this.mapRow(result.rows[0]);
    await this.cacheSet(cacheKey, ctx);
    return ctx;
  }

  private mapRow(row: Record<string, unknown>): TenantContext {
    return {
      id: String(row.id),
      slug: String(row.slug),
      currency: row.currency as 'USD' | 'BDT',
      paymentProvider: row.payment_provider as 'stripe' | 'sslcommerz',
      maxSellersPerCart: Number(row.max_sellers_per_cart ?? 20),
      customDomain: (row.custom_domain as string) ?? null,
    };
  }

  private async cacheGet(key: string): Promise<TenantContext | null> {
    if (!this.redis) return null;
    try {
      const raw = await this.redis.get(key);
      return raw ? (JSON.parse(raw) as TenantContext) : null;
    } catch {
      return null;
    }
  }

  private async cacheSet(key: string, value: TenantContext) {
    if (!this.redis) return;
    try {
      await this.redis.set(key, JSON.stringify(value), 'EX', 60);
    } catch {
      /* ignore */
    }
  }
}
