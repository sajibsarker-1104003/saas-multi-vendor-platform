import { Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { OutboxInboxService } from "./outbox-inbox.service";

export interface PayoutEligibilityInput {
  tenantId: string;
  sellerId: string;
  paymentCaptured: boolean;
  suborderDelivered: boolean;
  returnWindowExpired: boolean;
  hasOpenDispute: boolean;
  kycVerified: boolean;
  payableBalanceMinor: number;
  minThresholdMinor: number;
  currency: string;
  idempotencyKey?: string;
}

export interface PayoutEligibilityDecision {
  payoutId: string;
  eligible: boolean;
  reasons: string[];
  amountMinor: number;
  currency: string;
}

export interface ReconciliationItem {
  referenceId: string;
  ledgerAmountMinor: number;
  pspAmountMinor: number;
}

export interface ReconciliationReport {
  reportId: string;
  tenantId: string;
  date: string;
  matchedCount: number;
  mismatches: Array<{
    referenceId: string;
    ledgerAmountMinor: number;
    pspAmountMinor: number;
    deltaMinor: number;
  }>;
}

@Injectable()
export class PayoutReconciliationService {
  private readonly decisionsByKey = new Map<string, PayoutEligibilityDecision>();
  private readonly reports: ReconciliationReport[] = [];

  constructor(@Optional() private readonly outboxInbox?: OutboxInboxService) {}

  evaluatePayout(input: PayoutEligibilityInput): PayoutEligibilityDecision {
    const scopeKey = input.idempotencyKey
      ? `${input.tenantId}:${input.sellerId}:${input.idempotencyKey}`
      : undefined;

    if (scopeKey && this.decisionsByKey.has(scopeKey)) {
      return this.decisionsByKey.get(scopeKey)!;
    }

    const reasons: string[] = [];
    if (!input.paymentCaptured) reasons.push("PAYMENT_NOT_CAPTURED");
    if (!input.suborderDelivered) reasons.push("SUBORDER_NOT_DELIVERED");
    if (!input.returnWindowExpired) reasons.push("RETURN_WINDOW_ACTIVE");
    if (input.hasOpenDispute) reasons.push("OPEN_DISPUTE");
    if (!input.kycVerified) reasons.push("KYC_NOT_VERIFIED");
    if (input.payableBalanceMinor < input.minThresholdMinor) {
      reasons.push("BELOW_MIN_THRESHOLD");
    }

    const decision: PayoutEligibilityDecision = {
      payoutId: `po_${randomUUID()}`,
      eligible: reasons.length === 0,
      reasons,
      amountMinor: reasons.length === 0 ? input.payableBalanceMinor : 0,
      currency: input.currency.toUpperCase(),
    };

    if (scopeKey) {
      this.decisionsByKey.set(scopeKey, decision);
    }

    this.outboxInbox?.enqueueOutbox(
      decision.eligible ? "PayoutEligible" : "PayoutIneligible",
      input.tenantId,
      {
        payoutId: decision.payoutId,
        sellerId: input.sellerId,
        eligible: decision.eligible,
        reasons: decision.reasons,
        amountMinor: decision.amountMinor,
        currency: decision.currency,
      },
    );

    return decision;
  }

  reconcileDailyBatch(params: {
    tenantId: string;
    date: string;
    items: ReconciliationItem[];
  }): ReconciliationReport {
    let matchedCount = 0;
    const mismatches: ReconciliationReport["mismatches"] = [];

    for (const item of params.items) {
      const deltaMinor = item.pspAmountMinor - item.ledgerAmountMinor;
      if (deltaMinor === 0) {
        matchedCount += 1;
      } else {
        mismatches.push({
          referenceId: item.referenceId,
          ledgerAmountMinor: item.ledgerAmountMinor,
          pspAmountMinor: item.pspAmountMinor,
          deltaMinor,
        });
      }
    }

    const report: ReconciliationReport = {
      reportId: `rec_${randomUUID()}`,
      tenantId: params.tenantId,
      date: params.date,
      matchedCount,
      mismatches,
    };
    this.reports.push(report);

    if (mismatches.length > 0) {
      this.outboxInbox?.enqueueOutbox("ReconciliationMismatchDetected", params.tenantId, {
        reportId: report.reportId,
        date: params.date,
        mismatchCount: mismatches.length,
        mismatches,
      });
    }

    return report;
  }

  listReports(): ReconciliationReport[] {
    return [...this.reports];
  }
}
