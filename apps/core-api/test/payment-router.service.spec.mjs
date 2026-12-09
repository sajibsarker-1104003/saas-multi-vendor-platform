import test from "node:test";
import assert from "node:assert/strict";
import { PaymentRouterService } from "../dist/modules/settlement/payment-router.service.js";
import {
  StripeSandboxAdapter,
  SslCommerzSandboxAdapter,
} from "../dist/modules/settlement/payment-provider.adapter.js";

test("PaymentRouterService routes USD/Stripe to Stripe adapter and BDT/SSLCommerz to SSLCommerz adapter", async () => {
  const stripe = new StripeSandboxAdapter("whsec_test");
  const ssl = new SslCommerzSandboxAdapter("passwd_test");
  const router = new PaymentRouterService(stripe, ssl);

  router.setTenantConfig({ tenantId: "globalmart", currency: "USD", paymentProvider: "stripe" });
  router.setTenantConfig({ tenantId: "dhakamart", currency: "BDT", paymentProvider: "sslcommerz" });

  const usdRoute = router.resolveAdapter("globalmart");
  assert.equal(usdRoute.provider, "stripe");
  const usdIntent = await usdRoute.adapter.createIntent({
    orderGroupId: "og-10",
    tenantId: "globalmart",
    amountMinor: 2500,
    currency: "USD",
    idempotencyKey: "idem-usd-10",
  });
  assert.equal(usdIntent.provider, "stripe");

  const bdtRoute = router.resolveAdapter("dhakamart");
  assert.equal(bdtRoute.provider, "sslcommerz");
  const bdtIntent = await bdtRoute.adapter.createIntent({
    orderGroupId: "og-11",
    tenantId: "dhakamart",
    amountMinor: 150000,
    currency: "BDT",
    idempotencyKey: "idem-bdt-11",
  });
  assert.equal(bdtIntent.provider, "sslcommerz");
});
