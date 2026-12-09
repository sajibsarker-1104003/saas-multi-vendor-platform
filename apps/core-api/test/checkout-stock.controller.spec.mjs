import test from "node:test";
import assert from "node:assert/strict";
import { CheckoutStockController } from "../dist/modules/settlement/checkout-stock.controller.js";

test("CheckoutStockController delegates reserve and release with headers and defaults", async () => {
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

  const controller = new CheckoutStockController(mockHotpathClient);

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
  assert.deepEqual(calls[0], {
    method: "reserveStock",
    payload: {
      offerId: "offer-1",
      quantity: 3,
      tenantId: "dhakamart",
      reservationId: "idem-chk-1",
    },
  });
  assert.deepEqual(calls[1], {
    method: "releaseStock",
    payload: {
      offerId: "offer-1",
      quantity: 3,
      tenantId: "dhakamart",
      reservationId: "idem-chk-1",
    },
  });
});
