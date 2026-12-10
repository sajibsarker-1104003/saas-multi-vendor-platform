import { BadRequestException, Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { Public } from '../auth/auth.guard';
import { caller } from '../sellers/seller-kyc.controller';
import { CatalogService } from './catalog.service';

/** Seller side: needs a login that owns a KYC-verified store in this marketplace. */
@Controller('api/v1/sellers/me')
export class SellerCatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Post('products')
  createProduct(@Req() req: Request, @Body() body: { title: string; description?: string; category?: string }) {
    const { tenant, user } = caller(req);
    return this.catalog.createProduct(tenant, user.sub, body);
  }

  @Get('offers')
  myOffers(@Req() req: Request) {
    const { tenant, user } = caller(req);
    return this.catalog.myOffers(tenant, user.sub);
  }

  @Post('offers')
  createOffer(@Req() req: Request, @Body() body: { productId: string; sku: string; priceMinor: number }) {
    const { tenant, user } = caller(req);
    return this.catalog.createOffer(tenant, user.sub, body);
  }

  @Patch('offers/:id')
  updateOffer(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: { priceMinor?: number; status?: string }) {
    const { tenant, user } = caller(req);
    return this.catalog.updateOffer(tenant, user.sub, id, body);
  }

  @Post('offers/:id/stock')
  adjustStock(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string, @Body() body: { delta: number; requestId: string }) {
    const { tenant, user } = caller(req);
    return this.catalog.adjustStock(tenant, user.sub, id, body);
  }
}

/** Buyer side: public, but always scoped to the store resolved from the request. */
@Public()
@Controller('api/v1/catalog')
export class CatalogController {
  constructor(private readonly catalog: CatalogService) {}

  @Get('products')
  list(@Req() req: Request, @Query() query: { q?: string; category?: string; limit?: string; offset?: string }) {
    if (!req.tenant) throw new BadRequestException('Unknown store');
    return this.catalog.listProducts(req.tenant, query);
  }

  @Get('products/:id')
  get(@Req() req: Request, @Param('id', ParseUUIDPipe) id: string) {
    if (!req.tenant) throw new BadRequestException('Unknown store');
    return this.catalog.getProduct(req.tenant, id);
  }
}
