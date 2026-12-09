import test from "node:test";
import assert from "node:assert/strict";
import { LedgerCommissionService } from "../dist/modules/settlement/ledger-commission.service.js";
import { OutboxInboxService } from "../dist/modules/settlement/outbox-inbox.service.js";

test("LedgerCommissionService records commission snapshot, balanced ledger entries, and refund reversal", () => {
  const outbox = new OutboxInboxService();
  const ledger = new LedgerCommissionService(outbox);

  const { snapshot, journal } = ledger.recordOrderSettlement({
    tenantId: "dhakamart",
    orderGroupId: "og-501",
    sellerId: "seller-9",
    grossAmountMinor: 100000,
    commissionBps: 1500, // 15%
    currency: "BDT",
    ruleVersion: 2,
  });

  assert.equal(snapshot.commissionAmountMinor, 15000);
  assert.equal(snapshot.netSellerAmountMinor, 85000);
  assert.equal(journal.lines.length, 3);
  assert.equal(ledger.getAccountBalanceMinor("seller_payable:seller-9"), 85000);
  assert.equal(ledger.getAccountBalanceMinor("platform_commission_revenue"), 15000);

  ledger.recordRefundReversal({
    tenantId: "dhakamart",
    orderGroupId: "og-501",
    sellerId: "seller-9",
    refundAmountMinor: 20000,
    commissionBps: 1500,
    currency: "BDT",
  });

  assert.equal(ledger.getAccountBalanceMinor("seller_payable:seller-9"), 68000);
  assert.equal(ledger.getAccountBalanceMinor("platform_commission_revenue"), 12000);
  assert.equal(ledger.getAccountBalanceMinor("refund_reserve"), 20000);

  // Zero-sum invariant check across all journal entries
  assert.doesNotThrow(() => ledger.assertZeroSumInvariant());

  const events = outbox.listOutbox();
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "CommissionCalculated");
  assert.equal(events[1].type, "RefundIssued");
});
