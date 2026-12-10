import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Kafka, Producer, logLevel } from 'kafkajs';
import { eventTypeToTopic, buildCloudEvent } from '@platform/contracts';

@Injectable()
export class KafkaPublisherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaPublisherService.name);
  private producer: Producer | null = null;
  private readonly brokers = (process.env.KAFKA_BROKERS || 'localhost:19092').split(',');

  async onModuleInit() {
    if (process.env.KAFKA_ENABLED === 'false') {
      this.logger.log('Kafka publisher disabled');
      return;
    }
    try {
      const kafka = new Kafka({
        clientId: 'core-api-publisher',
        brokers: this.brokers,
        logLevel: logLevel.ERROR,
        retry: { retries: 3 },
      });
      this.producer = kafka.producer({ allowAutoTopicCreation: true });
      await this.producer.connect();
      this.logger.log(`Kafka producer connected → ${this.brokers.join(',')}`);
    } catch (err) {
      this.logger.warn(`Kafka producer unavailable: ${(err as Error).message}`);
      this.producer = null;
    }
  }

  async onModuleDestroy() {
    await this.producer?.disconnect();
  }

  get isConnected(): boolean {
    return this.producer !== null;
  }

  async publishDomainEvent(params: {
    id: string;
    type: string;
    tenantId: string;
    aggregateId: string;
    payload: Record<string, unknown>;
    traceId?: string;
  }): Promise<boolean> {
    if (!this.producer) return false;
    const topic = eventTypeToTopic(params.type);
    const envelope = buildCloudEvent({
      id: params.id,
      type: params.type,
      tenantId: params.tenantId,
      traceId: params.traceId,
      payload: {
        aggregate_id: params.aggregateId,
        ...params.payload,
      },
    });

    try {
      await this.producer.send({
        topic,
        messages: [
          {
            key: `${params.tenantId}:${params.aggregateId}`,
            value: JSON.stringify(envelope),
            headers: {
              'ce-id': params.id,
              'ce-type': params.type,
              'ce-tenantid': params.tenantId,
              'content-type': 'application/cloudevents+json',
            },
          },
        ],
      });
      return true;
    } catch (err) {
      this.logger.warn(`Kafka publish failed topic=${topic}: ${(err as Error).message}`);
      return false;
    }
  }
}
