import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  StripeSandboxAdapter,
  SslCommerzSandboxAdapter,
} from "../dist/modules/settlement/payment-provider.adapter.js";

test("StripeSandboxAdapter creates intent, verifies HMAC webhook, refunds, and transfers", async () => {
  const secret = "whsec_sandbox_test_secret";
  const stripe = new StripeSandboxAdapter(secret);

  const intent = await stripe.createIntent({
    orderGroupId: "og-1",
    tenantId: "globalmart",
    amountMinor: 15000,
    currency: "USD",
    idempotencyKey: "pay-usd-1",
  });
  assert.equal(intent.provider, "stripe");
  assert.ok(intent.intentId.startsWith("pi_sandbox_"));

  const rawPayload = JSON.stringify({
    id: "evt_101",
    type: "payment.succeeded",
    referenceId: "og-1",
  });
  const sig = createHmac("sha256", secret).update(rawPayload).digest("hex");
  const verified = await stripe.verifyWebhook(rawPayload, { "stripe-signature": sig });
  assert.equal(verified.valid, true);
  assert.equal(verified.eventType, "payment.succeeded");

  const refund = await stripe.refund({
    intentId: intent.intentId,
    amountMinor: 5000,
    currency: "USD",
    idempotencyKey: "ref-usd-1",
  });
  assert.equal(refund.status, "SUCCEEDED");

  const payout = await stripe.transferPayout({
    payoutId: "po-1",
    tenantId: "globalmart",
    sellerId: "seller-1",
    amountMinor: 4000,
    currency: "USD",
    idempotencyKey: "po-idem-1",
  });
  assert.equal(payout.status, "SUCCEEDED");
});

test("SslCommerzSandboxAdapter creates session, verifies IPN payload, refunds, and settles", async () => {
  const passwd = "sandbox_store_passwd";
  const ssl = new SslCommerzSandboxAdapter(passwd);

  const intent = await ssl.createIntent({
    orderGroupId: "og-2",
    tenantId: "dhakamart",
    amountMinor: 250000,
    currency: "BDT",
    idempotencyKey: "pay-bdt-1",
  });
  assert.equal(intent.provider, "sslcommerz");
  assert.ok(intent.clientSecretOrGatewayUrl.includes("sandbox.sslcommerz.com"));

  const ipn = await ssl.verifyWebhook(
    {
      store_passwd: passwd,
      status: "VALID",
      val_id: "val_999",
      tran_id: intent.intentId,
    },
    {},
  );
  assert.equal(ipn.valid, true);
  assert.equal(ipn.eventType, "payment.succeeded");

  const refund = await ssl.refund({
    intentId: intent.intentId,
    amountMinor: 100000,
    currency: "BDT",
    idempotencyKey: "ref-bdt-1",
  });
  assert.equal(refund.status, "SUCCEEDED");

  const payout = await ssl.transferPayout({
    payoutId: "po-2",
    tenantId: "dhakamart",
    sellerId: "seller-2",
    amountMinor: 200000,
    currency: "BDT",
    idempotencyKey: "po-idem-2",
  });
  assert.equal(payout.status, "SUCCEEDED");
});
