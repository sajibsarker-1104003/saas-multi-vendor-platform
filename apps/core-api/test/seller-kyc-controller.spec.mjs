import test from "node:test";
import assert from "node:assert/strict";
import { KycAdminController, SellerController } from "../dist/modules/sellers/seller-kyc.controller.js";

const T = { id: "t-a" };
const calls = [];
const kyc = new Proxy({}, { get: (_, name) => (...args) => { calls.push([name, ...args]); return "ok"; } });

test("no login -> 401, even when AUTH_OPTIONAL lets the request through the guard", () => {
  const sellers = new SellerController(kyc);
  const admin = new KycAdminController(kyc);
  assert.throws(() => sellers.apply({ tenant: T }, { storeName: "x" }), (e) => e.getStatus() === 401);
  assert.throws(() => admin.approve({ tenant: T }, "id"), (e) => e.getStatus() === 401);
});

test("an admin token for another store (or with no store) cannot review here", () => {
  const admin = new KycAdminController(kyc);
  const other = { tenant: T, user: { sub: "a", roles: ["TENANT_ADMIN"], tenantId: "t-b" } };
  const none = { tenant: T, user: { sub: "a", roles: ["TENANT_ADMIN"] } };
  assert.throws(() => admin.approve(other, "id"), (e) => e.getStatus() === 403);
  assert.throws(() => admin.list(none), (e) => e.getStatus() === 403);
});

test("own-store admin and super admin pass; the reviewer is the token's sub", () => {
  const admin = new KycAdminController(kyc);
  admin.approve({ tenant: T, user: { sub: "boss", roles: ["TENANT_ADMIN"], tenantId: "t-a" } }, "id-1");
  admin.reject({ tenant: T, user: { sub: "root", roles: ["SUPER_ADMIN"] } }, "id-2", { reason: "blurry photo" });
  assert.deepEqual(calls.slice(-2), [["approve", T, "boss", "id-1"], ["reject", T, "root", "id-2", "blurry photo"]]);
});

test("a garbage Bearer token is a 401, not a 500", async () => {
  const { JwtService } = await import("../dist/modules/auth/jwt.service.js");
  const jwt = new JwtService();
  for (const token of ["abc.def.ghi", "e30.bm90LWpzb24.x", "bnVsbA.e30.x", "e30.bnVsbA.x"]) {
    await assert.rejects(() => jwt.verifyBearerToken(token), (e) => e.getStatus?.() === 401, token);
  }
});
