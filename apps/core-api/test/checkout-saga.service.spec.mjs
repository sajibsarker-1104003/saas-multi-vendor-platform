import test from "node:test";
import assert from "node:assert/strict";
import { CheckoutSagaService } from "../dist/modules/settlement/checkout-saga.service.js";
import { OutboxInboxService } from "../dist/modules/settlement/outbox-inbox.service.js";

test("CheckoutSagaService creates OrderGroup and seller Suborders idempotently", async () => {
  const reserved = [];
  const released = [];
  const mockHotpath = {
    async reserveStock(input) {
      reserved.push(input);
      return { reserved: true, fallbackUsed: false, remainingStock: 90 };
    },
    async releaseStock(input) {
      released.push(input);
      return { reserved: true, fallbackUsed: false, remainingStock: 100 };
    },
  };

  const outbox = new OutboxInboxService();
  const saga = new CheckoutSagaService(mockHotpath, outbox);

  const items = [
    { sellerId: "seller-a", offerId: "offer-1", quantity: 2, unitAmountMinor: 50000 },
    { sellerId: "seller-b", offerId: "offer-2", quantity: 1, unitAmountMinor: 120000 },
  ];

  const first = await saga.startCheckout({
    idempotencyKey: "chk-idem-100",
    tenantId: "dhakamart",
    customerId: "cust-1",
    currency: "BDT",
    items,
  });

  assert.equal(first.idempotentReplay, false);
  assert.equal(first.status, "PENDING");
  assert.equal(first.orderGroup.suborders.length, 2);
  assert.equal(first.orderGroup.totalAmountMinor, 220000);
  assert.equal(reserved.length, 2);
  assert.equal(released.length, 0);

  const replay = await saga.startCheckout({
    idempotencyKey: "chk-idem-100",
    tenantId: "dhakamart",
    customerId: "cust-1",
    currency: "BDT",
    items,
  });

  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.orderGroup.orderGroupId, first.orderGroup.orderGroupId);
  assert.equal(reserved.length, 2);

  const events = outbox.listOutbox();
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "OrderGroupCreated");
  assert.equal(events[0].tenant_id, "dhakamart");
});
