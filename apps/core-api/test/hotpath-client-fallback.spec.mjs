import test from "node:test";
import assert from "node:assert/strict";
import { HotpathClientService } from "../dist/modules/settlement/hotpath-client.service.js";

test("reserveStock and releaseStock fall back when hotpath-go is unreachable", async () => {
  process.env.HOTPATH_URL = "http://127.0.0.1:59999";
  process.env.HOTPATH_TIMEOUT_MS = "100";
  process.env.HOTPATH_FALLBACK_ENABLED = "true";

  const client = new HotpathClientService();
  const res = await client.reserveStock({
    reservationId: "res-fallback-1",
    tenantId: "dhakamart",
    offerId: "offer-1",
    quantity: 2,
  });
  assert.equal(res.reserved, true);
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.reason, "HOTPATH_RESERVE_FALLBACK");

  const rel = await client.releaseStock({
    reservationId: "res-fallback-1",
    tenantId: "dhakamart",
    offerId: "offer-1",
    quantity: 2,
  });
  assert.equal(rel.reserved, true);
  assert.equal(rel.fallbackUsed, true);
  assert.equal(rel.reason, "HOTPATH_RELEASE_FALLBACK");
});

test("returns HOTPATH_UNAVAILABLE when fallback is disabled", async () => {
  process.env.HOTPATH_URL = "http://127.0.0.1:59999";
  process.env.HOTPATH_TIMEOUT_MS = "100";
  process.env.HOTPATH_FALLBACK_ENABLED = "false";

  const client = new HotpathClientService();
  const res = await client.reserveStock({
    reservationId: "res-no-fallback-1",
    tenantId: "dhakamart",
    offerId: "offer-1",
    quantity: 1,
  });
  assert.equal(res.reserved, false);
  assert.equal(res.fallbackUsed, false);
  assert.equal(res.reason, "HOTPATH_UNAVAILABLE");
});
