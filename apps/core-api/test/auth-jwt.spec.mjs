/**
 * JwtService against real attacks: each mode accepts exactly one algorithm, RS256 signatures are
 * really checked against a JWKS (served here by a tiny local HTTP server), and unsafe production
 * settings stop the API from starting.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import http from "node:http";
import { JwtService, checkAuthConfig, DEV_JWT_SECRET } from "../dist/modules/auth/jwt.service.js";
import { AuthController } from "../dist/modules/auth/auth.controller.js";

const ISS = "http://kc.test/realms/platform";
const TID = "018f45a0-9c12-7000-85f2-984e1b8c01aa";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = () => Math.floor(Date.now() / 1000);
const claims = (extra = {}) => ({ sub: "u1", iss: ISS, exp: now() + 600, tid: TID, roles: ["TENANT_ADMIN"], ...extra });

function hs256(payload, secret, header = { alg: "HS256", typ: "JWT" }) {
  const data = `${b64(header)}.${b64(payload)}`;
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
}
function rs256(payload, privateKey, kid = "k1") {
  const data = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64(payload)}`;
  return `${data}.${createSign("RSA-SHA256").update(data).sign(privateKey).toString("base64url")}`;
}
const unauthorized = (e) => e.getStatus?.() === 401;

/** Build a JwtService with these env vars, then put the old env back. */
function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return fn(); } finally { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

describe("AUTH_MODE=local (HS256 only)", () => {
  const SECRET = "a-long-local-test-secret-0123456789abcdef";
  const jwt = withEnv({ AUTH_MODE: "local", AUTH_JWT_SECRET: SECRET, AUTH_JWT_ISSUER: ISS, AUTH_JWT_AUDIENCE: undefined }, () => new JwtService());

  it("accepts a correctly signed token and reads tid + roles", async () => {
    const user = await jwt.verifyBearerToken(hs256(claims(), SECRET));
    assert.equal(user.tenantId, TID);
    assert.deepEqual(user.roles, ["TENANT_ADMIN"]);
  });

  it("refuses: wrong secret, alg none, RS256 header, no exp, expired, foreign issuer", async () => {
    const bad = [
      hs256(claims(), "some-other-secret"),
      `${b64({ alg: "none" })}.${b64(claims())}.`,
      hs256(claims(), SECRET, { alg: "RS256" }),
      hs256(claims({ exp: undefined }), SECRET),
      hs256(claims({ exp: now() - 3600 }), SECRET),
      hs256(claims({ iss: "http://evil" }), SECRET),
    ];
    for (const t of bad) await assert.rejects(() => jwt.verifyBearerToken(t), unauthorized);
  });

  it("signLocal tokens verify (the dev login keeps working)", async () => {
    const t = jwt.signLocal({ sub: "dev", tid: TID, roles: ["CUSTOMER"] });
    assert.equal((await jwt.verifyBearerToken(t)).sub, "dev");
  });
});

describe("AUTH_MODE=oidc (RS256 checked against JWKS)", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let server, jwt, jwksHits = 0;

  before(async () => {
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" };
    server = http.createServer((_req, res) => { jwksHits++; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${server.address().port}/certs`;
    jwt = withEnv({ AUTH_MODE: "oidc", AUTH_JWKS_URL: url, AUTH_JWT_ISSUER: ISS, AUTH_JWT_AUDIENCE: "platform-api" }, () => new JwtService());
  });
  after(() => server?.close());

  it("accepts a Keycloak-style token signed by the realm key (roles from realm_access)", async () => {
    const t = rs256(claims({ roles: undefined, aud: ["platform-api", "account"], realm_access: { roles: ["tenant-admin", "offline_access"] } }), privateKey);
    const user = await jwt.verifyBearerToken(t);
    assert.deepEqual(user.roles, ["TENANT_ADMIN"]);
  });

  it("refuses a token signed by any other key (this used to be accepted)", async () => {
    await assert.rejects(() => jwt.verifyBearerToken(rs256(claims({ aud: "platform-api" }), attacker.privateKey)), unauthorized);
  });

  it("refuses HS256 tokens, even signed with the well-known dev secret (alg confusion)", async () => {
    await assert.rejects(() => jwt.verifyBearerToken(hs256(claims({ aud: "platform-api" }), DEV_JWT_SECRET)), unauthorized);
  });

  it("refuses an unknown key id, a wrong audience and a wrong issuer", async () => {
    await assert.rejects(() => jwt.verifyBearerToken(rs256(claims({ aud: "platform-api" }), privateKey, "k-unknown")), unauthorized);
    await assert.rejects(() => jwt.verifyBearerToken(rs256(claims({ aud: "other-app" }), privateKey)), unauthorized);
    await assert.rejects(() => jwt.verifyBearerToken(rs256(claims({ aud: "platform-api", iss: "http://evil" }), privateKey)), unauthorized);
  });

  it("caches the JWKS: many logins, few downloads", async () => {
    const before = jwksHits;
    for (let i = 0; i < 20; i++) await jwt.verifyBearerToken(rs256(claims({ aud: "platform-api" }), privateKey));
    assert.ok(jwksHits - before <= 1, `JWKS fetched ${jwksHits - before} times`);
  });

  it("the dev login endpoint does not exist in oidc mode", () => {
    assert.throws(() => new AuthController(jwt).localLogin({ email: "x@y.z", role: "SUPER_ADMIN" }), (e) => e.getStatus() === 404);
  });
});

describe("startup check", () => {
  it("production refuses local mode, AUTH_OPTIONAL=true and oidc without JWKS/issuer", () => {
    assert.ok(checkAuthConfig({ NODE_ENV: "production", AUTH_MODE: "local" }).errors.length > 0);
    assert.ok(checkAuthConfig({ NODE_ENV: "production", AUTH_MODE: "oidc", AUTH_JWKS_URL: "x", AUTH_JWT_ISSUER: "y", AUTH_OPTIONAL: "true" }).errors.length > 0);
    assert.ok(checkAuthConfig({ NODE_ENV: "production", AUTH_MODE: "oidc" }).errors.length >= 2);
    assert.ok(checkAuthConfig({ NODE_ENV: "production", AUTH_MODE: "banana" }).errors.length > 0);
  });

  it("production with oidc set up starts; dev local only warns", () => {
    assert.deepEqual(checkAuthConfig({ NODE_ENV: "production", AUTH_MODE: "oidc", AUTH_JWKS_URL: "x", AUTH_JWT_ISSUER: "y" }), { errors: [], warnings: [] });
    const dev = checkAuthConfig({ NODE_ENV: "development" });
    assert.equal(dev.errors.length, 0);
    assert.ok(dev.warnings.some((w) => w.includes("public dev default")));
  });
});
