import test from "node:test";
import assert from "node:assert/strict";
import { CheckoutStockController } from "../dist/modules/settlement/checkout-stock.controller.js";
import { OutboxInboxService } from "../dist/modules/settlement/outbox-inbox.service.js";

test("CheckoutStockController delegates reserve/release and emits outbox events", async () => {
  const calls = [];
  const mockHotpathClient = {
    async reserveStock(payload) {
      calls.push({ method: "reserveStock", payload });
      return { reserved: true, fallbackUsed: false, remainingStock: 997 };
    },
    async releaseStock(payload) {
      calls.push({ method: "releaseStock", payload });
      return { reserved: true, fallbackUsed: false, remainingStock: 1000 };
    },
  };

  const outboxInbox = new OutboxInboxService();
  const controller = new CheckoutStockController(mockHotpathClient, outboxInbox);

  const reserveRes = await controller.reserve(
    { offerId: "offer-1", quantity: 3 },
    "dhakamart",
    "idem-chk-1",
  );
  assert.equal(reserveRes.reserved, true);
  assert.equal(reserveRes.remainingStock, 997);

  const releaseRes = await controller.release(
    { offerId: "offer-1", quantity: 3 },
    "dhakamart",
    "idem-chk-1",
  );
  assert.equal(releaseRes.reserved, true);
  assert.equal(releaseRes.remainingStock, 1000);

  assert.equal(calls.length, 2);

  const events = outboxInbox.listOutbox();
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "InventoryReserved");
  assert.equal(events[0].tenant_id, "dhakamart");
  assert.equal(events[0].payload.reservationId, "idem-chk-1");
  assert.equal(events[1].type, "StockReleased");
  assert.equal(events[1].tenant_id, "dhakamart");
  assert.equal(events[1].payload.remainingStock, 1000);
});
