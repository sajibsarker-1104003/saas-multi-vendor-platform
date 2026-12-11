import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Pool } from 'pg';
import { TenantDatabase } from '@platform/database';

const INDEX = 'products';

/**
 * Product search on Meilisearch. Postgres stays the source of truth: every write to a product
 * or offer re-reads that product and pushes it to the index (or removes it when it is no longer
 * for sale). Every document carries tenantId, and every search filters on it, so stores never
 * see each other's products.
 */
@Injectable()
export class SearchService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SearchService.name);
  private readonly host = process.env.MEILISEARCH_HOST || 'http://localhost:7700';
  private readonly apiKey = process.env.MEILISEARCH_API_KEY || '';
  private ready: Promise<void> | null = null;

  constructor(
    private readonly tenantDb: TenantDatabase,
    private readonly pool: Pool,
  ) {}

  /** On every start, re-index all active products in the background, so existing data is searchable. */
  onApplicationBootstrap() {
    if (process.env.SEARCH_REINDEX_ON_BOOT === 'false') return;
    this.reindexAll().catch((err) => this.logger.warn(`Search reindex failed: ${(err as Error).message}`));
  }

  async reindexAll(): Promise<number> {
    const { rows: tenants } = await this.pool.query(`SELECT id FROM tenants WHERE status = 'ACTIVE'`);
    let count = 0;
    for (const t of tenants) {
      const tenantId = String(t.id);
      const { rows } = await this.tenantDb.withTenantTransaction(tenantId, (client) =>
        client.query(`SELECT id FROM products WHERE tenant_id = $1 AND status = 'ACTIVE'`, [tenantId]),
      );
      for (const p of rows) {
        await this.indexProduct(tenantId, String(p.id));
        count++;
      }
    }
    this.logger.log(`Search index: ${count} product(s) checked`);
    return count;
  }

  private async call(method: string, path: string, body?: unknown) {
    const res = await fetch(`${this.host}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Meilisearch ${method} ${path} -> ${res.status}: ${await res.text()}`);
    return res.status === 204 ? null : res.json();
  }

  /** Creates the index and tells Meilisearch which fields may be filtered and searched. Runs once. */
  private ensureIndex(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        await this.call('POST', '/indexes', { uid: INDEX, primaryKey: 'docId' }).catch(() => null); // exists already
        await this.call('PATCH', `/indexes/${INDEX}/settings`, {
          filterableAttributes: ['tenantId'],
          searchableAttributes: ['title', 'description', 'category'],
        });
      })().catch((err) => {
        this.ready = null; // try again next time
        throw err;
      });
    }
    return this.ready;
  }

  /** Re-reads one product from Postgres and makes the index match it. Never throws: search is not critical. */
  async indexProduct(tenantId: string, productId: string): Promise<void> {
    try {
      await this.ensureIndex();
      const { rows } = await this.tenantDb.withTenantTransaction(tenantId, (client) =>
        client.query(
          `SELECT p.id, p.title, p.description, p.category, min(o.price_minor) AS min_price_minor, count(o.id)::int AS offer_count
           FROM products p
           JOIN offers o ON o.tenant_id = p.tenant_id AND o.product_id = p.id AND o.status = 'ACTIVE'
           JOIN sellers s ON s.tenant_id = o.tenant_id AND s.id = o.seller_id AND s.kyc_status = 'VERIFIED'
           WHERE p.tenant_id = $1 AND p.id = $2 AND p.status = 'ACTIVE'
           GROUP BY p.id`,
          [tenantId, productId],
        ),
      );

      const docId = `${tenantId}_${productId}`; // Meilisearch ids allow letters, digits, - and _ only
      if (rows.length === 0) {
        await this.call('DELETE', `/indexes/${INDEX}/documents/${docId}`).catch(() => null);
        return;
      }
      const r = rows[0];
      await this.call('POST', `/indexes/${INDEX}/documents?primaryKey=docId`, [
        {
          docId,
          tenantId,
          id: r.id,
          title: r.title,
          description: r.description ?? '',
          category: r.category ?? '',
          minPriceMinor: Number(r.min_price_minor),
          offerCount: Number(r.offer_count),
        },
      ]);
    } catch (err) {
      this.logger.warn(`Search index update failed for product ${productId}: ${(err as Error).message}`);
    }
  }

  /** Products of one store matching the text. Throws if Meilisearch is down (caller decides the fallback). */
  async search(tenantId: string, q: string, limit: number, offset: number) {
    await this.ensureIndex();
    const result: any = await this.call('POST', `/indexes/${INDEX}/search`, {
      q,
      filter: `tenantId = "${tenantId}"`,
      limit,
      offset,
    });
    return {
      source: 'meilisearch',
      total: result.estimatedTotalHits ?? result.hits.length,
      hits: result.hits.map((h: any) => ({
        id: h.id,
        title: h.title,
        category: h.category || null,
        min_price_minor: h.minPriceMinor,
        offer_count: h.offerCount,
      })),
    };
  }
}
