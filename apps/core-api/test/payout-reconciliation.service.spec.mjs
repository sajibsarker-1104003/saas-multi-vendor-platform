import test from "node:test";
import assert from "node:assert/strict";
import { PayoutReconciliationService } from "../dist/modules/settlement/payout-reconciliation.service.js";
import { OutboxInboxService } from "../dist/modules/settlement/outbox-inbox.service.js";

test("PayoutReconciliationService evaluates payout eligibility idempotently and flags mismatches", () => {
  const outbox = new OutboxInboxService();
  const service = new PayoutReconciliationService(outbox);

  const ineligible = service.evaluatePayout({
    tenantId: "dhakamart",
    sellerId: "seller-1",
    paymentCaptured: true,
    suborderDelivered: true,
    returnWindowExpired: false,
    hasOpenDispute: false,
    kycVerified: true,
    payableBalanceMinor: 50000,
    minThresholdMinor: 20000,
    currency: "BDT",
    idempotencyKey: "po-key-1",
  });
  assert.equal(ineligible.eligible, false);
  assert.deepEqual(ineligible.reasons, ["RETURN_WINDOW_ACTIVE"]);

  const eligible = service.evaluatePayout({
    tenantId: "dhakamart",
    sellerId: "seller-1",
    paymentCaptured: true,
    suborderDelivered: true,
    returnWindowExpired: true,
    hasOpenDispute: false,
    kycVerified: true,
    payableBalanceMinor: 50000,
    minThresholdMinor: 20000,
    currency: "BDT",
    idempotencyKey: "po-key-2",
  });
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.amountMinor, 50000);

  const replay = service.evaluatePayout({
    tenantId: "dhakamart",
    sellerId: "seller-1",
    paymentCaptured: false,
    suborderDelivered: false,
    returnWindowExpired: false,
    hasOpenDispute: true,
    kycVerified: false,
    payableBalanceMinor: 0,
    minThresholdMinor: 20000,
    currency: "BDT",
    idempotencyKey: "po-key-2",
  });
  assert.equal(replay.payoutId, eligible.payoutId);

  const report = service.reconcileDailyBatch({
    tenantId: "dhakamart",
    date: "2026-12-10",
    items: [
      { referenceId: "og-1", ledgerAmountMinor: 10000, pspAmountMinor: 10000 },
      { referenceId: "og-2", ledgerAmountMinor: 25000, pspAmountMinor: 23500 },
    ],
  });
  assert.equal(report.matchedCount, 1);
  assert.equal(report.mismatches.length, 1);
  assert.equal(report.mismatches[0].deltaMinor, -1500);

  const events = outbox.listOutbox();
  assert.equal(events.some((e) => e.type === "ReconciliationMismatchDetected"), true);
});
