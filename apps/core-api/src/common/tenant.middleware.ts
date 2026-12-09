import { Injectable, NestMiddleware, BadRequestException } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { Pool } from 'pg';

export interface TenantContext {
  id: string;
  slug: string;
  currency: 'USD' | 'BDT';
  paymentProvider: 'stripe' | 'sslcommerz';
  maxSellersPerCart: number;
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
  constructor(private readonly pool: Pool) {}

  async use(req: Request, _res: Response, next: NextFunction) {
    const explicitTenantId = req.header('x-tenant-id');
    const host = (req.header('x-forwarded-host') || req.header('host') || '').split(':')[0];

    let queryResult;
    if (explicitTenantId) {
      queryResult = await this.pool.query(
        `SELECT id, slug, currency, payment_provider, max_sellers_per_cart
         FROM tenants WHERE id = $1 AND status = 'ACTIVE'`,
        [explicitTenantId],
      );
    } else if (host) {
      const subdomain = host.split('.')[0];
      queryResult = await this.pool.query(
        `SELECT id, slug, currency, payment_provider, max_sellers_per_cart
         FROM tenants WHERE (custom_domain = $1 OR slug = $2) AND status = 'ACTIVE'`,
        [host, subdomain],
      );
    }

    if (!queryResult || queryResult.rowCount === 0) {
      throw new BadRequestException(
        'Unable to resolve active tenant from Host or x-tenant-id header',
      );
    }

    const row = queryResult.rows[0];
    req.tenant = {
      id: row.id,
      slug: row.slug,
      currency: row.currency,
      paymentProvider: row.payment_provider,
      maxSellersPerCart: row.max_sellers_per_cart,
    };

    next();
  }
}
