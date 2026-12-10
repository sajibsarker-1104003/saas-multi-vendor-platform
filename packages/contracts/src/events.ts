import { z } from 'zod';

export const CloudEventEnvelopeSchema = z.object({
  id: z.string().uuid(),
  source: z.string(),
  type: z.string(),
  specversion: z.literal('1.0'),
  datacontenttype: z.literal('application/json'),
  tenant_id: z.string().uuid(),
  occurred_at: z.string().datetime(),
  version: z.string().default('1.0.0'),
  trace_id: z.string(),
  payload: z.record(z.unknown()),
});

export type CloudEventEnvelope<T = Record<string, unknown>> = Omit<
  z.infer<typeof CloudEventEnvelopeSchema>,
  'payload'
> & {
  payload: T;
};

export enum DomainEventType {
  SELLER_APPROVED = 'com.platform.seller.approved',
  PRODUCT_PUBLISHED = 'com.platform.catalog.product_published',
  OFFER_CHANGED = 'com.platform.offer.changed',
  STOCK_CHANGED = 'com.platform.inventory.stock_changed',
  INVENTORY_RESERVED = 'com.platform.inventory.reserved',
  STOCK_RELEASED = 'com.platform.inventory.released',
  ORDER_GROUP_CREATED = 'com.platform.order.group_created',
  ORDER_GROUP_CANCELLED = 'com.platform.order.group_cancelled',
  PAYMENT_SUCCEEDED = 'com.platform.payment.succeeded',
  PAYMENT_FAILED = 'com.platform.payment.failed',
  ORDER_CONFIRMED = 'com.platform.order.confirmed',
  COMMISSION_CALCULATED = 'com.platform.commission.calculated',
  REFUND_ISSUED = 'com.platform.returns.refund_issued',
  PAYOUT_COMPLETED = 'com.platform.payout.completed',
  TENANT_CONFIG_CHANGED = 'com.platform.tenant.config_changed',
}

export const EventFieldTags = {
  id: 1,
  type: 2,
  tenant_id: 3,
  occurred_at: 4,
  version: 5,
  trace_id: 6,
  payload: 7,
} as const;

export function eventTypeToTopic(eventType: string): string {
  return eventType.startsWith('com.') ? eventType.slice(4) : eventType;
}

export function buildCloudEvent<T extends Record<string, unknown>>(params: {
  id: string;
  type: string;
  tenantId: string;
  traceId?: string;
  source?: string;
  payload: T;
}): CloudEventEnvelope<T> {
  return {
    id: params.id,
    source: params.source ?? 'urn:platform:core-api',
    type: params.type,
    specversion: '1.0',
    datacontenttype: 'application/json',
    tenant_id: params.tenantId,
    occurred_at: new Date().toISOString(),
    version: '1.0.0',
    trace_id: params.traceId ?? params.id,
    payload: params.payload,
  };
}
