import test from "node:test";
import assert from "node:assert/strict";
import { HotpathClientService } from "../dist/modules/settlement/hotpath-client.service.js";

test("hotpath-go unreachable -> reserve FAILS (fail closed, never a fake success)", async () => {
  process.env.HOTPATH_URL = "http://127.0.0.1:59999";
  process.env.HOTPATH_TIMEOUT_MS = "100";

  const client = new HotpathClientService();
  const res = await client.reserveStock({
    reservationId: "res-down-1",
    tenantId: "dhakamart",
    offerId: "offer-1",
    quantity: 2,
  });
  assert.equal(res.reserved, false, "a down stock service must never approve a reservation");
  assert.equal(res.fallbackUsed, false);
  assert.equal(res.reason, "HOTPATH_UNAVAILABLE");

  const rel = await client.releaseStock({
    reservationId: "res-down-1",
    tenantId: "dhakamart",
    offerId: "offer-1",
    quantity: 2,
  });
  assert.equal(rel.reserved, false);
  assert.equal(rel.reason, "HOTPATH_UNAVAILABLE");
});
