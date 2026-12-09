import { Controller, Get, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { LedgerReadService } from './ledger-read.service';

@Controller('api/v1/ledger')
export class LedgerReadController {
  constructor(private readonly ledgerReadService: LedgerReadService) {}

  @Get('overview')
  async getOverview(@Req() req: Request, @Query('limit') limit?: string) {
    return this.ledgerReadService.getOrdersAndLedger(req.tenant!, limit ? Number(limit) : 20);
  }
}
