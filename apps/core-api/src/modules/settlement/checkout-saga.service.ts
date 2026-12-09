import { Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { HotpathClientService } from "./hotpath-client.service";
import { OutboxInboxService } from "./outbox-inbox.service";

export interface CheckoutItemInput {
  sellerId: string;
  offerId: string;
  quantity: number;
  unitAmountMinor: number;
}

export interface StartCheckoutSagaInput {
  idempotencyKey: string;
  tenantId?: string;
  customerId?: string;
  currency?: string;
  maxSellers?: number;
  items: CheckoutItemInput[];
  failAfterReserve?: boolean;
}

export interface SuborderRecord {
  suborderId: string;
  sellerId: string;
  status: "PENDING" | "CANCELLED";
  amountMinor: number;
  items: CheckoutItemInput[];
}

export interface OrderGroupRecord {
  orderGroupId: string;
  tenantId: string;
  customerId: string;
  currency: string;
  idempotencyKey: string;
  status: "PENDING" | "CANCELLED";
  totalAmountMinor: number;
  reservationIds: string[];
  suborders: SuborderRecord[];
  createdAt: string;
}

export interface CheckoutSagaResult {
  idempotentReplay: boolean;
  status: "PENDING" | "CANCELLED";
  reason?: string;
  orderGroup: OrderGroupRecord;
}

@Injectable()
export class CheckoutSagaService {
  private readonly byIdempotencyKey = new Map<string, OrderGroupRecord>();
  private readonly maxDefaultSellers = 20;

  constructor(
    private readonly hotpathClient: HotpathClientService,
    @Optional() private readonly outboxInbox?: OutboxInboxService,
  ) {}

  async startCheckout(input: StartCheckoutSagaInput): Promise<CheckoutSagaResult> {
    const tenantId = input.tenantId ?? "default";
    const customerId = input.customerId ?? "guest";
    const currency = input.currency ?? "BDT";
    const maxSellers = input.maxSellers ?? this.maxDefaultSellers;
    const scopeKey = `${tenantId}:${input.idempotencyKey}`;

    const existing = this.byIdempotencyKey.get(scopeKey);
    if (existing) {
      return {
        idempotentReplay: true,
        status: existing.status,
        orderGroup: existing,
      };
    }

    const sellerGroups = new Map<string, CheckoutItemInput[]>();
    for (const item of input.items ?? []) {
      const list = sellerGroups.get(item.sellerId) ?? [];
      list.push(item);
      sellerGroups.set(item.sellerId, list);
    }

    if (sellerGroups.size > maxSellers) {
      throw new Error(`SELLER_LIMIT_EXCEEDED: ${sellerGroups.size} > ${maxSellers}`);
    }

    const reservationIds: string[] = [];
    for (const item of input.items ?? []) {
      const reservationId = `${input.idempotencyKey}:${item.sellerId}:${item.offerId}:${reservationIds.length}`;
      const res = await this.hotpathClient.reserveStock({
        reservationId,
        tenantId,
        offerId: item.offerId,
        quantity: item.quantity,
      });
      if (!res?.reserved) {
        await this.compensateReservations(reservationIds, tenantId, input.items ?? []);
        throw new Error(`STOCK_RESERVATION_FAILED:${res?.reason ?? "UNKNOWN"}`);
      }
      reservationIds.push(reservationId);
    }

    const suborders: SuborderRecord[] = [];
    let totalAmountMinor = 0;

    for (const [sellerId, sellerItems] of sellerGroups.entries()) {
      const amountMinor = sellerItems.reduce(
        (sum, it) => sum + it.unitAmountMinor * it.quantity,
        0,
      );
      totalAmountMinor += amountMinor;
      suborders.push({
        suborderId: `sub_${randomUUID()}`,
        sellerId,
        status: "PENDING",
        amountMinor,
        items: sellerItems,
      });
    }

    const orderGroup: OrderGroupRecord = {
      orderGroupId: `og_${randomUUID()}`,
      tenantId,
      customerId,
      currency,
      idempotencyKey: input.idempotencyKey,
      status: "PENDING",
      totalAmountMinor,
      reservationIds,
      suborders,
      createdAt: new Date().toISOString(),
    };

    if (input.failAfterReserve) {
      await this.compensateReservations(reservationIds, tenantId, input.items ?? []);
      orderGroup.status = "CANCELLED";
      for (const sub of orderGroup.suborders) {
        sub.status = "CANCELLED";
      }
      this.byIdempotencyKey.set(scopeKey, orderGroup);
      this.outboxInbox?.enqueueOutbox("OrderGroupCancelled", tenantId, {
        orderGroupId: orderGroup.orderGroupId,
        idempotencyKey: input.idempotencyKey,
        reason: "COMPENSATED_AFTER_RESERVE",
      });
      return {
        idempotentReplay: false,
        status: "CANCELLED",
        reason: "COMPENSATED_AFTER_RESERVE",
        orderGroup,
      };
    }

    this.byIdempotencyKey.set(scopeKey, orderGroup);
    this.outboxInbox?.enqueueOutbox("OrderGroupCreated", tenantId, {
      orderGroupId: orderGroup.orderGroupId,
      idempotencyKey: input.idempotencyKey,
      suborderCount: orderGroup.suborders.length,
      totalAmountMinor: orderGroup.totalAmountMinor,
      currency,
    });

    return {
      idempotentReplay: false,
      status: "PENDING",
      orderGroup,
    };
  }

  private async compensateReservations(
    reservationIds: string[],
    tenantId: string,
    items: CheckoutItemInput[],
  ): Promise<void> {
    for (let i = 0; i < reservationIds.length; i++) {
      const item = items[i];
      if (!item) continue;
      await this.hotpathClient.releaseStock({
        reservationId: reservationIds[i],
        tenantId,
        offerId: item.offerId,
        quantity: item.quantity,
      });
    }
  }
}
