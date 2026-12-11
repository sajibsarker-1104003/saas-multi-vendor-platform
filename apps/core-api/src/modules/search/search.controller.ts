import { BadRequestException, Controller, Get, Logger, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { Public } from '../auth/auth.guard';
import { CatalogService } from '../catalog/catalog.service';
import { SearchService } from './search.service';

/** Buyer side: public product search inside the current store. */
@Public()
@Controller('api/v1/catalog')
export class SearchController {
  private readonly logger = new Logger(SearchController.name);

  constructor(
    private readonly search: SearchService,
    private readonly catalog: CatalogService,
  ) {}

  @Get('search')
  async find(@Req() req: Request, @Query() query: { q?: string; limit?: string; offset?: string }) {
    if (!req.tenant) throw new BadRequestException('Unknown store');
    const q = String(query.q ?? '').trim().slice(0, 100);
    if (!q) throw new BadRequestException('q is required');
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);
    const offset = Math.min(Math.max(Number(query.offset) || 0, 0), 1000);

    try {
      return await this.search.search(req.tenant.id, q, limit, offset);
    } catch (err) {
      // Search engine down: fall back to the plain database search so buyers still get results.
      this.logger.warn(`Meilisearch unavailable, using database search: ${(err as Error).message}`);
      const hits = await this.catalog.listProducts(req.tenant, { q, limit: String(limit), offset: String(offset) });
      return { source: 'database', total: hits.length, hits };
    }
  }
}
