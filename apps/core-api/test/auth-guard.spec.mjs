/** AuthGuard: who gets through to which route. */
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { AuthGuard, Roles, Public, OptionalAuth } from "../dist/modules/auth/auth.guard.js";

const require = createRequire(import.meta.url);
const { Reflector } = require("@nestjs/core");

const A = "018f45a0-9c12-7000-85f2-984e1b8c01aa";
const B = "018f45a0-9c12-7000-85f2-984e1b8c02bb";
// The JWT service is faked: the token text IS the user, as JSON. Signature checks are tested in auth-jwt.spec.
const jwt = { async verifyBearerToken(t) { return JSON.parse(t); } };
const guard = new AuthGuard(jwt, new Reflector());

function route(...decorators) {
  class C { handler() {} }
  for (const d of decorators) d(C.prototype.handler);
  return C;
}
async function call(Cls, { user, tenant = A, optionalEnv = "false" } = {}) {
  const before = process.env.AUTH_OPTIONAL;
  process.env.AUTH_OPTIONAL = optionalEnv;
  const req = { headers: user ? { authorization: `Bearer ${JSON.stringify(user)}` } : {}, tenant: { id: tenant } };
  const ctx = { getHandler: () => Cls.prototype.handler, getClass: () => Cls, switchToHttp: () => ({ getRequest: () => req }) };
  try { return await guard.canActivate(ctx); } finally { process.env.AUTH_OPTIONAL = before; }
}
const status = (code) => (e) => e.getStatus?.() === code;
const admin = (tenantId) => ({ sub: "adm", roles: ["TENANT_ADMIN"], tenantId });

test("admin route: own-store admin passes; other store, no tid, customer and no token do not", async () => {
  const R = route(Roles("TENANT_ADMIN"));
  assert.equal(await call(R, { user: admin(A) }), true);
  await assert.rejects(() => call(R, { user: admin(B) }), status(403));
  await assert.rejects(() => call(R, { user: admin(undefined) }), status(403));
  await assert.rejects(() => call(R, { user: { sub: "c", roles: ["CUSTOMER"], tenantId: A } }), status(403));
  await assert.rejects(() => call(R), status(401));
  assert.equal(await call(R, { user: { sub: "root", roles: ["SUPER_ADMIN"] } }), true, "super admin works in any store");
});

test("public and optional-login routes let guests in; a plain route needs a token", async () => {
  assert.equal(await call(route(Public())), true);
  assert.equal(await call(route(OptionalAuth())), true);
  await assert.rejects(() => call(route()), status(401));
});

test("AUTH_OPTIONAL=true (dev only) still lets token-less requests through", async () => {
  assert.equal(await call(route(Roles("TENANT_ADMIN")), { optionalEnv: "true" }), true);
});
