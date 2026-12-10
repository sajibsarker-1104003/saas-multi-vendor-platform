import { Controller, Get, Inject, Optional } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { Public } from '../auth/auth.guard';
import { TemporalClientService } from '../temporal/temporal.client';
import { KafkaPublisherService } from '../events/kafka-publisher.service';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    @Inject('PG_POOL') private readonly pool: Pool,
    @Optional() private readonly redis?: Redis,
    @Optional() private readonly temporal?: TemporalClientService,
    @Optional() private readonly kafka?: KafkaPublisherService,
  ) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Liveness + dependency probes' })
  async check() {
    const checks: Record<string, string> = { api: 'ok' };

    try {
      await this.pool.query('SELECT 1');
      checks.postgres = 'ok';
    } catch {
      checks.postgres = 'down';
    }

    try {
      if (this.redis) {
        await this.redis.ping();
        checks.redis = 'ok';
      } else {
        checks.redis = 'skipped';
      }
    } catch {
      checks.redis = 'down';
    }

    checks.temporal = this.temporal?.isEnabled ? 'ok' : 'disabled';
    checks.kafka = this.kafka?.isConnected ? 'ok' : 'disabled';

    const healthy = checks.postgres === 'ok';
    return {
      status: healthy ? 'ok' : 'degraded',
      checks,
      version: '0.3.0-phase0',
      timestamp: new Date().toISOString(),
    };
  }
}
