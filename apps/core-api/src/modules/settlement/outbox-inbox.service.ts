import { Injectable } from "@nestjs/common";
import { randomUUID } from "node:crypto";

export interface CloudEventEnvelope<T = Record<string, unknown>> {
  id: string;
  type: string;
  tenant_id: string;
  occurred_at: string;
  version: number;
  trace_id?: string;
  payload: T;
}

@Injectable()
export class OutboxInboxService {
  private readonly outbox: CloudEventEnvelope<unknown>[] = [];
  private readonly processed = new Set<string>();

  buildEnvelope<T>(
    type: string,
    tenantId: string,
    payload: T,
    traceId?: string,
    version = 1,
  ): CloudEventEnvelope<T> {
    return {
      id: randomUUID(),
      type,
      tenant_id: tenantId,
      occurred_at: new Date().toISOString(),
      version,
      trace_id: traceId,
      payload,
    };
  }

  enqueueOutbox<T>(
    type: string,
    tenantId: string,
    payload: T,
    traceId?: string,
  ): CloudEventEnvelope<T> {
    const evt = this.buildEnvelope(type, tenantId, payload, traceId);
    this.outbox.push(evt);
    return evt;
  }

  listOutbox(): CloudEventEnvelope<unknown>[] {
    return [...this.outbox];
  }

  markProcessed(eventId: string): boolean {
    if (this.processed.has(eventId)) {
      return false;
    }
    this.processed.add(eventId);
    return true;
  }
}
