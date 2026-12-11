import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { v7 as uuidv7 } from 'uuid';
import { TenantDatabase } from '@platform/database';
import { DomainEventType } from '@platform/contracts';
import { TenantContext } from '../../common/tenant.middleware';
import { InventoryService } from '../inventory/inventory.service';
import { SearchService } from '../search/search.service';

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> };

const SKU_RE = /^[A-Za-z0-9._-]{1,100}$/; // no ':' (it is part of the hotpath stock key)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PRICE_MINOR = 1_000_000_000; // 10,000,000.00: a typo guard, not a business rule
const MAX_STOCK_DELTA = 100_000;
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

function text(value: unknown, field: string, min: number, max: number): string {
  const s = String(value ?? '').trim();
  if (s.length < min || s.length > max) throw new BadRequestException(`${field} must be ${min}-${max} characters`);
  return s;
}
function optionalText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  return text(value, field, 1, max);
}
function price(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > MAX_PRICE_MINOR) {
    throw new BadRequestException(`priceMinor must be a whole number from 1 to ${MAX_PRICE_MINOR} (in paisa/cents)`);
  }
  return value as number;
}
function uuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new BadRequestException(`${field} must be a UUID`);
  return value;
}

@Injectable()
export class CatalogService {
  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly inventory: InventoryService,
    @Optional() private readonly search?: SearchService,
  ) {}

  // ---------- seller side (login + own VERIFIED store) ----------

  async createProduct(tenant: TenantContext, ownerSub: string, body: { title?: string; description?: string; category?: string }) {
    const title = text(body?.title, 'title', 2, 200);
    const description = optionalText(body?.description, 'description', 5000);
    const category = optionalText(body?.category, 'category', 100);
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const seller = await this.verifiedSeller(client, tenant.id, ownerSub);
      const { rows } = await client.query(
        `INSERT INTO products (id, tenant_id, created_by_seller_id, title, description, category)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, title, description, category, status, created_at`,
        [uuidv7(), tenant.id, seller.id, title, description, category],
      );
      await this.outbox(client, tenant.id, DomainEventType.PRODUCT_PUBLISHED, rows[0].id, { productId: rows[0].id, sellerId: seller.id });
      return rows[0];
    });
  }

  /** Sell an ACTIVE product (yours or another seller's) under your own SKU and price. */
  async createOffer(tenant: TenantContext, ownerSub: string, body: { productId?: string; sku?: string; priceMinor?: number }) {
    const productId = uuid(body?.productId, 'productId');
    const sku = String(body?.sku ?? '').trim();
    if (!SKU_RE.test(sku)) throw new BadRequestException('sku must be 1-100 letters, digits, ".", "_" or "-"');
    const priceMinor = price(body?.priceMinor);
    let created: any;
    try {
      created = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
        const seller = await this.verifiedSeller(client, tenant.id, ownerSub);
        const p = await client.query(`SELECT status FROM products WHERE tenant_id = $1 AND id = $2`, [tenant.id, productId]);
        if (!p.rows[0]) throw new NotFoundException('Product not found');
        if (p.rows[0].status !== 'ACTIVE') throw new ConflictException('Product is archived');
        const { rows } = await client.query(
          `INSERT INTO offers (id, tenant_id, product_id, seller_id, sku, price_minor, currency)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id, product_id, sku, price_minor, currency, status, created_at`,
          [uuidv7(), tenant.id, productId, seller.id, sku, priceMinor, tenant.currency],
        );
        await this.outbox(client, tenant.id, DomainEventType.OFFER_CHANGED, rows[0].id, { offerId: rows[0].id, sku, priceMinor, status: 'ACTIVE' });
        return { ...rows[0], price_minor: Number(rows[0].price_minor) };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw new ConflictException(`You already sell SKU ${sku}`);
      throw err;
    }
    // After COMMIT, so the index reads the saved offer.
    await this.search?.indexProduct(tenant.id, productId);
    return created;
  }

  /** Change your offer's price and/or turn it on/off. Orders already placed keep their price. */
  async updateOffer(tenant: TenantContext, ownerSub: string, offerId: string, body: { priceMinor?: number; status?: string }) {
    const sets: string[] = [];
    const params: unknown[] = [tenant.id, offerId];
    if (body?.priceMinor !== undefined) { params.push(price(body.priceMinor)); sets.push(`price_minor = $${params.length}`); }
    if (body?.status !== undefined) {
      if (!['ACTIVE', 'INACTIVE'].includes(body.status)) throw new BadRequestException('status must be ACTIVE or INACTIVE');
      params.push(body.status); sets.push(`status = $${params.length}`);
    }
    if (sets.length === 0) throw new BadRequestException('Nothing to change: send priceMinor and/or status');
    const updated = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const seller = await this.verifiedSeller(client, tenant.id, ownerSub);
      params.push(seller.id);
      const { rows } = await client.query(
        `UPDATE offers SET ${sets.join(', ')}, updated_at = NOW(), version = version + 1
         WHERE tenant_id = $1 AND id = $2 AND seller_id = $${params.length}
         RETURNING id, product_id, sku, price_minor, currency, status, updated_at`,
        params,
      );
      if (!rows[0]) throw new NotFoundException('Offer not found among your offers');
      await this.outbox(client, tenant.id, DomainEventType.OFFER_CHANGED, offerId, {
        offerId, sku: rows[0].sku, priceMinor: Number(rows[0].price_minor), status: rows[0].status,
      });
      return { ...rows[0], price_minor: Number(rows[0].price_minor) };
    });
    // After COMMIT: price or on/off changes show up in search (and disappear when the offer is off).
    await this.search?.indexProduct(tenant.id, updated.product_id);
    return updated;
  }

  /**
   * Add (+delta) or remove (-delta) units of your offer. requestId: any unique string per change;
   * sending the same requestId again (a retry) does not change stock twice.
   */
  async adjustStock(tenant: TenantContext, ownerSub: string, offerId: string, body: { delta?: number; requestId?: string }) {
    const delta = body?.delta;
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta as number) > MAX_STOCK_DELTA) {
      throw new BadRequestException(`delta must be a non-zero whole number between -${MAX_STOCK_DELTA} and ${MAX_STOCK_DELTA}`);
    }
    const requestId = text(body?.requestId, 'requestId', 8, 100);
    const offer = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const seller = await this.verifiedSeller(client, tenant.id, ownerSub);
      const { rows } = await client.query(
        `SELECT id, seller_id, sku FROM offers WHERE tenant_id = $1 AND id = $2 AND seller_id = $3`,
        [tenant.id, offerId, seller.id],
      );
      if (!rows[0]) throw new NotFoundException('Offer not found among your offers');
      return rows[0];
    });
    const available = await this.inventory.adjust(tenant.id, offer.seller_id, offer.sku, delta as number, requestId);
    await this.tenantDb.withTenantTransaction(tenant.id, (client) =>
      this.outbox(client, tenant.id, DomainEventType.STOCK_CHANGED, offerId, { offerId, sku: offer.sku, delta, available, requestId }),
    );
    return { offerId, sku: offer.sku, available };
  }

  /** Your offers with live stock (null = stock service unreachable right now). */
  async myOffers(tenant: TenantContext, ownerSub: string) {
    const offers = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const seller = await this.ownedSeller(client, tenant.id, ownerSub);
      const { rows } = await client.query(
        `SELECT o.id, o.product_id, p.title AS product_title, o.seller_id, o.sku, o.price_minor, o.currency, o.status
         FROM offers o JOIN products p ON p.tenant_id = o.tenant_id AND p.id = o.product_id
         WHERE o.tenant_id = $1 AND o.seller_id = $2 ORDER BY o.created_at DESC LIMIT 500`,
        [tenant.id, seller.id],
      );
      return rows;
    });
    return Promise.all(
      offers.map(async ({ seller_id, ...o }) => ({
        ...o,
        price_minor: Number(o.price_minor),
        available: await this.inventory.available(tenant.id, seller_id, o.sku),
      })),
    );
  }

  // ---------- buyer side (public) ----------

  /** Products that can be bought: active, with at least one active offer from a verified seller. */
  async listProducts(tenant: TenantContext, query: { q?: string; category?: string; limit?: string; offset?: string }) {
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const offset = Math.min(Math.max(Number(query.offset) || 0, 0), 1000);
    const params: unknown[] = [tenant.id];
    let where = '';
    if (query.q?.trim()) {
      params.push(`%${query.q.trim().slice(0, 100).replace(/[\\%_]/g, (c) => '\\' + c)}%`);
      where += ` AND p.title ILIKE $${params.length}`;
    }
    if (query.category?.trim()) {
      params.push(query.category.trim().slice(0, 100));
      where += ` AND p.category = $${params.length}`;
    }
    params.push(limit, offset);
    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const { rows } = await client.query(
        `SELECT p.id, p.title, p.category, min(o.price_minor) AS min_price_minor, max(o.currency) AS currency,
                count(*)::int AS offer_count
         FROM products p
         JOIN offers o ON o.tenant_id = p.tenant_id AND o.product_id = p.id AND o.status = 'ACTIVE'
         JOIN sellers s ON s.tenant_id = o.tenant_id AND s.id = o.seller_id AND s.kyc_status = 'VERIFIED'
         WHERE p.tenant_id = $1 AND p.status = 'ACTIVE'${where}
         GROUP BY p.id
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
      );
      return rows.map((r: any) => ({ ...r, min_price_minor: Number(r.min_price_minor) }));
    });
  }

  /** One product with every offer a buyer can choose (cheapest first) and whether it is in stock. */
  async getProduct(tenant: TenantContext, productId: string) {
    uuid(productId, 'productId');
    const { product, offers } = await this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const p = await client.query(
        `SELECT id, title, description, category FROM products WHERE tenant_id = $1 AND id = $2 AND status = 'ACTIVE'`,
        [tenant.id, productId],
      );
      if (!p.rows[0]) throw new NotFoundException('Product not found');
      const o = await client.query(
        `SELECT o.id, o.seller_id, s.store_name, o.sku, o.price_minor, o.currency
         FROM offers o JOIN sellers s ON s.tenant_id = o.tenant_id AND s.id = o.seller_id
         WHERE o.tenant_id = $1 AND o.product_id = $2 AND o.status = 'ACTIVE' AND s.kyc_status = 'VERIFIED'
         ORDER BY o.price_minor ASC, o.id ASC`,
        [tenant.id, productId],
      );
      return { product: p.rows[0], offers: o.rows };
    });
    const withStock = await Promise.all(
      offers.map(async (o: any) => {
        const available = await this.inventory.available(tenant.id, o.seller_id, o.sku);
        // Buyers see in/out of stock, not the seller's exact count. null = unknown right now.
        return { ...o, price_minor: Number(o.price_minor), in_stock: available === null ? null : available > 0 };
      }),
    );
    const buyBox = withStock.find((o: any) => o.in_stock === true) ?? null;
    return { ...product, offers: withStock, buy_box_offer_id: buyBox?.id ?? null };
  }

  // ---------- helpers ----------

  private async ownedSeller(client: Db, tenantId: string, ownerSub: string) {
    const { rows } = await client.query(
      `SELECT id, kyc_status FROM sellers WHERE tenant_id = $1 AND owner_sub = $2`,
      [tenantId, ownerSub],
    );
    if (!rows[0]) throw new NotFoundException('You have no store in this marketplace yet: POST /api/v1/sellers first');
    return rows[0];
  }

  private async verifiedSeller(client: Db, tenantId: string, ownerSub: string) {
    const seller = await this.ownedSeller(client, tenantId, ownerSub);
    if (seller.kyc_status !== 'VERIFIED') throw new ForbiddenException('Your store must pass KYC before it can sell');
    return seller;
  }

  private async outbox(client: Db, tenantId: string, eventType: string, aggregateId: string, payload: Record<string, unknown>) {
    await client.query(
      `INSERT INTO outbox_events (id, tenant_id, event_type, aggregate_id, payload) VALUES ($1, $2, $3, $4, $5)`,
      [uuidv7(), tenantId, eventType, aggregateId, JSON.stringify(payload)],
    );
  }
}
