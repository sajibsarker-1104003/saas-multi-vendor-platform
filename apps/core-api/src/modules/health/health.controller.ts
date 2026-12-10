import { Controller, Get, Inject, Optional, Res } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { Public } from '../auth/auth.guard';
import { authMode } from '../auth/jwt.service';
import { TemporalClientService } from '../temporal/temporal.client';
import { KafkaPublisherService } from '../events/kafka-publisher.service';
import { HotpathClientService } from '../settlement/hotpath-client.service';
import { buildInfo } from '../../common/build-info';

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))]);

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject('PG_POOL') private readonly pool: Pool,
    @Optional() private readonly redis?: Redis,
    @Optional() private readonly temporal?: TemporalClientService,
    @Optional() private readonly kafka?: KafkaPublisherService,
    @Optional() private readonly hotpath?: HotpathClientService,
  ) {}

  /**
   * 200 when the API can take orders (Postgres + hotpath-go reachable), 503 otherwise,
   * so a load balancer / docker healthcheck can act on it. Also says which code is running.
   */
  @Public()
  @Get()
  @ApiOperation({ summary: 'Liveness + dependency probes + running version' })
  async check(@Res({ passthrough: true }) res: Response) {
    const [postgres, redis, hotpath] = await Promise.all([
      withTimeout(this.pool.query('SELECT 1'), 2000).then(() => 'ok', () => 'down'),
      this.redis ? withTimeout(this.redis.ping(), 2000).then(() => 'ok', () => 'down') : Promise.resolve('skipped'),
      this.hotpath ? this.hotpath.health() : Promise.resolve({ status: 'skipped' as const }),
    ]);
    const checks = {
      api: 'ok',
      postgres,
      redis,
      hotpath: hotpath.status,
      temporal: this.temporal?.isEnabled ? 'ok' : 'disabled',
      kafka: this.kafka?.isConnected ? 'ok' : 'disabled',
    };
    const healthy = postgres === 'ok' && hotpath.status === 'ok'; // checkout needs both
    res.status(healthy ? 200 : 503);
    return {
      status: healthy ? 'ok' : 'degraded',
      checks,
      commit: buildInfo.commit,
      startedAt: buildInfo.startedAt,
      authMode: authMode(),
      timestamp: new Date().toISOString(),
    };
  }
}
