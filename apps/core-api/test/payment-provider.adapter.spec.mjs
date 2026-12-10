import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import Stripe from "stripe";
import { StripePaymentAdapter } from "../dist/modules/payment/adapters/stripe.adapter.js";
import {
  SslCommerzPaymentAdapter,
  minorToDecimal,
  decimalToMinor,
} from "../dist/modules/payment/adapters/sslcommerz.adapter.js";

const WHSEC = "whsec_unit_test_secret";
const TENANT = "018f45a0-9c12-7000-85f2-984e1b8c02bb";
const ORDER = "019a0000-0000-7000-8000-000000000001";
const realStripe = new Stripe("sk_test_unit");

// Fake Stripe client: records calls, reuses the real SDK's webhook verifier (pure crypto, no network).
function fakeStripeClient() {
  const calls = [];
  return {
    calls,
    webhooks: realStripe.webhooks,
    paymentIntents: {
      create: async (params, opts) => {
        calls.push({ api: "paymentIntents.create", params, opts });
        return { id: "pi_123", status: "requires_payment_method", client_secret: "pi_123_secret_x" };
      },
    },
    refunds: {
      create: async (params, opts) => {
        calls.push({ api: "refunds.create", params, opts });
        return { id: "re_123", status: "succeeded" };
      },
    },
    transfers: {
      create: async (params, opts) => {
        calls.push({ api: "transfers.create", params, opts });
        return { id: "tr_123" };
      },
    },
  };
}

function signedStripeEvent(event, secret = WHSEC) {
  const payload = JSON.stringify(event);
  const header = realStripe.webhooks.generateTestHeaderString({ payload, secret });
  return { raw: Buffer.from(payload), headers: { "stripe-signature": header } };
}

function piEvent(type, metadata, extra = {}) {
  return {
    id: `evt_${type}`,
    object: "event",
    type,
    data: {
      object: {
        id: "pi_123",
        object: "payment_intent",
        amount: 2000,
        amount_received: type === "payment_intent.succeeded" ? 2000 : 0,
        currency: "usd",
        metadata,
        ...extra,
      },
    },
  };
}

test("Stripe createIntent uses automatic payment methods, tenant metadata and a tenant-scoped idempotency key", async () => {
  const client = fakeStripeClient();
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_x", webhookSecret: WHSEC, client });

  const intent = await stripe.createIntent({
    tenantId: TENANT, orderGroupId: ORDER, idempotencyKey: "idem-1",
    amountMinor: 2000, currency: "USD", customerEmail: "a@b.com", customerName: "a",
    successUrl: "s", failUrl: "f", cancelUrl: "c",
  });

  assert.equal(intent.providerIntentId, "pi_123");
  assert.equal(intent.clientSecret, "pi_123_secret_x");
  const { params, opts } = client.calls[0];
  assert.deepEqual(params.automatic_payment_methods, { enabled: true });
  assert.equal(params.payment_method_types, undefined, "rejected by API 2026-11-18");
  assert.equal(params.currency, "usd");
  assert.equal(params.metadata.tenant_id, TENANT);
  assert.equal(params.metadata.order_group_id, ORDER);
  assert.equal(opts.idempotencyKey, `pi:${TENANT}:idem-1`);
});

test("Stripe createIntent refuses to run with the placeholder key", async () => {
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_replace_me", webhookSecret: WHSEC, client: fakeStripeClient() });
  await assert.rejects(() => stripe.createIntent({ tenantId: TENANT, orderGroupId: ORDER, idempotencyKey: "k", amountMinor: 1, currency: "USD", customerEmail: "", customerName: "", successUrl: "", failUrl: "", cancelUrl: "" }), /STRIPE_SECRET_KEY/);
});

test("Stripe verifyWebhook accepts a correctly signed payment_intent.succeeded and reads tenant from metadata", async () => {
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_x", webhookSecret: WHSEC, client: fakeStripeClient() });
  const { raw, headers } = signedStripeEvent(piEvent("payment_intent.succeeded", { tenant_id: TENANT, order_group_id: ORDER }));

  const res = await stripe.verifyWebhook(raw, headers);
  assert.equal(res.isValid, true);
  assert.equal(res.status, "SUCCEEDED");
  assert.equal(res.eventId, "evt_payment_intent.succeeded");
  assert.equal(res.tenantId, TENANT);
  assert.equal(res.orderGroupId, ORDER);
  assert.equal(res.amountMinor, 2000);
  assert.equal(res.currency, "USD");
});

test("Stripe verifyWebhook rejects a bad signature, a wrong secret, a missing header and a parsed body", async () => {
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_x", webhookSecret: WHSEC, client: fakeStripeClient() });
  const event = piEvent("payment_intent.succeeded", { tenant_id: TENANT, order_group_id: ORDER });

  const wrongSecret = signedStripeEvent(event, "whsec_attacker");
  assert.equal((await stripe.verifyWebhook(wrongSecret.raw, wrongSecret.headers)).isValid, false);

  const ok = signedStripeEvent(event);
  const tampered = Buffer.from(ok.raw.toString().replace("2000", "1"));
  assert.equal((await stripe.verifyWebhook(tampered, ok.headers)).isValid, false);

  assert.equal((await stripe.verifyWebhook(ok.raw, {})).reason, "MISSING_STRIPE_SIGNATURE");
  assert.equal((await stripe.verifyWebhook(JSON.parse(ok.raw.toString()), ok.headers)).reason, "RAW_BODY_REQUIRED");
});

test("Stripe verifyWebhook maps failed / refunded events and ignores other types", async () => {
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_x", webhookSecret: WHSEC, client: fakeStripeClient() });

  const failed = signedStripeEvent(piEvent("payment_intent.payment_failed", { tenant_id: TENANT, order_group_id: ORDER }));
  assert.equal((await stripe.verifyWebhook(failed.raw, failed.headers)).status, "FAILED");

  const refunded = signedStripeEvent({
    id: "evt_refund", object: "event", type: "charge.refunded",
    data: { object: { id: "ch_1", object: "charge", amount: 2000, amount_refunded: 2000, currency: "usd", payment_intent: "pi_123", metadata: { tenant_id: TENANT, order_group_id: ORDER } } },
  });
  const r = await stripe.verifyWebhook(refunded.raw, refunded.headers);
  assert.equal(r.status, "REFUNDED");
  assert.equal(r.refundedAmountMinor, 2000);
  assert.equal(r.providerIntentId, "pi_123");

  const other = signedStripeEvent({ id: "evt_x", object: "event", type: "charge.updated", data: { object: {} } });
  const o = await stripe.verifyWebhook(other.raw, other.headers);
  assert.equal(o.isValid, true);
  assert.equal(o.status, "IGNORED");
});

test("Stripe refund and payout pass idempotency keys (payout_id guards against double payout)", async () => {
  const client = fakeStripeClient();
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_x", webhookSecret: WHSEC, client });

  const refund = await stripe.refund({ tenantId: TENANT, providerIntentId: "pi_123", amountMinor: 500, currency: "USD", reason: "x", idempotencyKey: "r1" });
  assert.equal(refund.status, "SUCCEEDED");
  assert.equal(client.calls[0].opts.idempotencyKey, `re:${TENANT}:r1`);

  const payout = await stripe.transferPayout({ tenantId: TENANT, payoutId: "po_1", sellerId: "s1", destinationAccountId: "acct_1", amountMinor: 900, currency: "USD" });
  assert.equal(payout.status, "COMPLETED");
  assert.equal(client.calls[1].params.destination, "acct_1");
  assert.equal(client.calls[1].opts.idempotencyKey, `po:${TENANT}:po_1`);
});

// ---------- SSLCommerz ----------

const STORE_ID = "testbox";
const STORE_PASS = "qwerty";
const BD_TENANT = "018f45a0-9c12-7000-85f2-984e1b8c01aa";
const md5 = (v) => createHash("md5").update(v).digest("hex");

/** Builds an IPN body signed the way SSLCommerz signs it. */
function signedIpn(fields, storePass = STORE_PASS) {
  const keys = Object.keys(fields);
  const data = { ...fields, store_passwd: md5(storePass) };
  const hashString = Object.keys(data).sort().map((k) => `${k}=${data[k]}`).join("&");
  return { ...fields, verify_key: keys.join(","), verify_sign: md5(hashString) };
}

function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url: String(url), init });
    const route = routes.find((r) => String(url).includes(r.match));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return { status: 200, json: async () => route.body };
  };
  fn.calls = calls;
  return fn;
}

test("minor <-> decimal conversion has no floating point drift", () => {
  assert.equal(minorToDecimal(150050), "1500.50");
  assert.equal(minorToDecimal(5), "0.05");
  assert.equal(decimalToMinor("1500.5"), 150050);
  assert.equal(decimalToMinor("19.99"), 1999);
  assert.equal(decimalToMinor("100"), 10000);
});

test("SSLCommerz createIntent opens a sandbox session with tenant in value_a and order in value_b", async () => {
  const fetchFn = fakeFetch([{ match: "/gwprocess/v4/api.php", body: { status: "SUCCESS", GatewayPageURL: "https://sandbox.sslcommerz.com/pay/abc", sessionkey: "SESS1" } }]);
  const ssl = new SslCommerzPaymentAdapter({ storeId: STORE_ID, storePassword: STORE_PASS, isLive: false, publicApiUrl: "https://api.example.com", fetchFn });

  const intent = await ssl.createIntent({
    tenantId: BD_TENANT, orderGroupId: ORDER, idempotencyKey: "k", amountMinor: 150050, currency: "BDT",
    customerEmail: "a@b.com", customerName: "A", successUrl: "s", failUrl: "f", cancelUrl: "c",
  });

  assert.equal(intent.redirectUrl, "https://sandbox.sslcommerz.com/pay/abc");
  assert.equal(intent.providerIntentId, "SESS1");
  const sent = new URLSearchParams(fetchFn.calls[0].init.body);
  assert.ok(fetchFn.calls[0].url.startsWith("https://sandbox.sslcommerz.com/"));
  assert.equal(sent.get("total_amount"), "1500.50");
  assert.equal(sent.get("tran_id"), ORDER);
  assert.equal(sent.get("value_a"), BD_TENANT);
  assert.equal(sent.get("value_b"), ORDER);
  assert.equal(sent.get("ipn_url"), "https://api.example.com/api/v1/webhooks/sslcommerz");
});

test("SSLCommerz createIntent surfaces gateway errors", async () => {
  const fetchFn = fakeFetch([{ match: "/gwprocess/", body: { status: "FAILED", failedreason: "Store Credential Error" } }]);
  const ssl = new SslCommerzPaymentAdapter({ storeId: STORE_ID, storePassword: "bad", fetchFn });
  await assert.rejects(() => ssl.createIntent({ tenantId: BD_TENANT, orderGroupId: ORDER, idempotencyKey: "k", amountMinor: 100, currency: "BDT", customerEmail: "a@b.com", customerName: "A", successUrl: "s", failUrl: "f", cancelUrl: "c" }), /Store Credential Error/);
});

test("SSLCommerz VALID IPN is trusted only after hash check AND validation API", async () => {
  const fetchFn = fakeFetch([{
    match: "/validator/api/validationserverAPI.php",
    body: { status: "VALID", tran_id: ORDER, val_id: "VAL1", amount: "1500.50", currency: "BDT", value_a: BD_TENANT, value_b: ORDER, bank_tran_id: "BANK1" },
  }]);
  const ssl = new SslCommerzPaymentAdapter({ storeId: STORE_ID, storePassword: STORE_PASS, fetchFn });

  const ipn = signedIpn({ status: "VALID", tran_id: ORDER, val_id: "VAL1", amount: "1500.50", currency: "BDT", value_a: BD_TENANT, value_b: ORDER });
  const res = await ssl.verifyWebhook(ipn, {});

  assert.equal(res.isValid, true);
  assert.equal(res.status, "SUCCEEDED");
  assert.equal(res.eventId, "VAL1");
  assert.equal(res.tenantId, BD_TENANT);
  assert.equal(res.orderGroupId, ORDER);
  assert.equal(res.amountMinor, 150050);
  assert.equal(res.providerIntentId, "BANK1");
  assert.ok(fetchFn.calls[0].url.includes("val_id=VAL1"));
});

test("SSLCommerz rejects a forged IPN (bad hash) without calling the validation API", async () => {
  const fetchFn = fakeFetch([]);
  const ssl = new SslCommerzPaymentAdapter({ storeId: STORE_ID, storePassword: STORE_PASS, fetchFn });

  const forged = signedIpn({ status: "VALID", tran_id: ORDER, val_id: "VAL1", amount: "1500.50" }, "wrong_password");
  const res = await ssl.verifyWebhook(forged, {});
  assert.equal(res.isValid, false);
  assert.equal(res.reason, "IPN_HASH_MISMATCH");
  assert.equal(fetchFn.calls.length, 0);

  const unsigned = await ssl.verifyWebhook({ status: "VALID", tran_id: ORDER, val_id: "VAL1" }, {});
  assert.equal(unsigned.isValid, false);
});

test("SSLCommerz rejects a VALID IPN that the validation API does not confirm", async () => {
  const fetchFn = fakeFetch([{ match: "validationserverAPI", body: { status: "INVALID_TRANSACTION" } }]);
  const ssl = new SslCommerzPaymentAdapter({ storeId: STORE_ID, storePassword: STORE_PASS, fetchFn });
  const res = await ssl.verifyWebhook(signedIpn({ status: "VALID", tran_id: ORDER, val_id: "VAL1" }), {});
  assert.equal(res.isValid, false);
  assert.match(res.reason, /VALIDATION_API_REJECTED/);
});

test("SSLCommerz FAILED IPN maps to FAILED; payout is manual; refund calls the refund API", async () => {
  const fetchFn = fakeFetch([{ match: "merchantTransIDvalidationAPI", body: { APIConnect: "DONE", status: "success", refund_ref_id: "REF9" } }]);
  const ssl = new SslCommerzPaymentAdapter({ storeId: STORE_ID, storePassword: STORE_PASS, fetchFn });

  const failed = await ssl.verifyWebhook(signedIpn({ status: "FAILED", tran_id: ORDER, amount: "10.00", value_a: BD_TENANT, value_b: ORDER }), {});
  assert.equal(failed.isValid, true);
  assert.equal(failed.status, "FAILED");
  assert.equal(failed.eventId, `${ORDER}:FAILED`);

  const payout = await ssl.transferPayout({ tenantId: BD_TENANT, payoutId: "po_9", sellerId: "s", destinationAccountId: "", amountMinor: 1, currency: "BDT" });
  assert.equal(payout.status, "PENDING_MANUAL");

  const refund = await ssl.refund({ tenantId: BD_TENANT, providerIntentId: "BANK1", amountMinor: 150050, currency: "BDT", reason: "r", idempotencyKey: "ref-1" });
  assert.equal(refund.status, "SUCCEEDED");
  assert.equal(refund.providerRefundId, "REF9");
  assert.ok(fetchFn.calls[0].url.includes("bank_tran_id=BANK1"));
  assert.ok(fetchFn.calls[0].url.includes("refund_amount=1500.50"));
});
