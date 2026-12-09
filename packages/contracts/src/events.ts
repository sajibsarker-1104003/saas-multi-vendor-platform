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
  ORDER_GROUP_CREATED = 'com.platform.order.group_created',
  PAYMENT_SUCCEEDED = 'com.platform.payment.succeeded',
  PAYMENT_FAILED = 'com.platform.payment.failed',
  ORDER_CONFIRMED = 'com.platform.order.confirmed',
  COMMISSION_CALCULATED = 'com.platform.commission.calculated',
  REFUND_ISSUED = 'com.platform.returns.refund_issued',
  PAYOUT_COMPLETED = 'com.platform.payout.completed',
}

export function eventTypeToTopic(eventType: string): string {
  // Maps `com.platform.order.confirmed` -> `platform.order.confirmed`
  return eventType.startsWith('com.') ? eventType.slice(4) : eventType;
}
