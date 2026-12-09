import test from "node:test";
import assert from "node:assert/strict";
import { VendorFulfillmentService } from "../src/modules/settlement/vendor-fulfillment.service.ts";
import { PayoutEligibilityService } from "../src/modules/settlement/payout-eligibility.service.ts";

test("enforces max 20 sellers per checkout", () => {
  const fulfillment = new VendorFulfillmentService();
  const tooMany = Array.from({ length: 21 }, (_, i) => ({
    sellerId: `seller-${i + 1}`,
    kycStatus: "VERIFIED" as const,
    unitPriceMinor: 1000,
    quantity: 1,
    commissionBps: 500,
  }));

  assert.throws(() => fulfillment.validateSellerCap(tooMany));
});

test("computes immutable gross, commission, and net seller amounts", () => {
  const fulfillment = new VendorFulfillmentService();
  const [line] = fulfillment.buildCommissionSnapshot([
    {
      sellerId: "seller-1",
      kycStatus: "VERIFIED",
      unitPriceMinor: 10000,
      quantity: 2,
      commissionBps: 1000,
    },
  ]);

  assert.equal(line.grossMinor, 20000);
  assert.equal(line.commissionMinor, 2000);
  assert.equal(line.netSellerMinor, 18000);
});

test("blocks payout when KYC is not verified or return window is active", () => {
  const eligibility = new PayoutEligibilityService({} as never);
  const res = eligibility.evaluate({
    paymentCaptured: true,
    subOrderDelivered: true,
    returnWindowExpired: false,
    hasOpenDispute: false,
    kycStatus: "PENDING",
    availableBalanceMinor: 50000,
    minThresholdMinor: 10000,
  });

  assert.equal(res.eligible, false);
  assert.ok(res.reasons.includes("RETURN_WINDOW_ACTIVE"));
  assert.ok(res.reasons.includes("SELLER_KYC_NOT_VERIFIED"));
});
