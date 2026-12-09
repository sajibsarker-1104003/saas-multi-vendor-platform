import { Injectable, Optional } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { OutboxInboxService } from "./outbox-inbox.service";

export interface LedgerLine {
  account: string;
  side: "DEBIT" | "CREDIT";
  amountMinor: number;
  currency: string;
}

export interface JournalEntry {
  journalId: string;
  tenantId: string;
  referenceId: string;
  kind: "ORDER_SETTLEMENT" | "REFUND_REVERSAL";
  occurredAt: string;
  lines: LedgerLine[];
}

export interface OrderCommissionSnapshot {
  snapshotId: string;
  tenantId: string;
  orderGroupId: string;
  sellerId: string;
  ruleVersion: number;
  commissionBps: number;
  grossAmountMinor: number;
  commissionAmountMinor: number;
  netSellerAmountMinor: number;
  currency: string;
  createdAt: string;
}

@Injectable()
export class LedgerCommissionService {
  private readonly snapshots: OrderCommissionSnapshot[] = [];
  private readonly entries: JournalEntry[] = [];

  constructor(@Optional() private readonly outboxInbox?: OutboxInboxService) {}

  recordOrderSettlement(params: {
    tenantId: string;
    orderGroupId: string;
    sellerId: string;
    grossAmountMinor: number;
    commissionBps: number;
    currency: string;
    ruleVersion?: number;
  }): { snapshot: OrderCommissionSnapshot; journal: JournalEntry } {
    if (params.grossAmountMinor <= 0) {
      throw new Error("INVALID_GROSS_AMOUNT");
    }
    if (params.commissionBps < 0 || params.commissionBps > 10000) {
      throw new Error("INVALID_COMMISSION_BPS");
    }

    const commissionAmountMinor = Math.round(
      (params.grossAmountMinor * params.commissionBps) / 10000,
    );
    const netSellerAmountMinor = params.grossAmountMinor - commissionAmountMinor;
    const currency = params.currency.toUpperCase();
    const ruleVersion = params.ruleVersion ?? 1;

    const snapshot: OrderCommissionSnapshot = {
      snapshotId: `snap_${randomUUID()}`,
      tenantId: params.tenantId,
      orderGroupId: params.orderGroupId,
      sellerId: params.sellerId,
      ruleVersion,
      commissionBps: params.commissionBps,
      grossAmountMinor: params.grossAmountMinor,
      commissionAmountMinor,
      netSellerAmountMinor,
      currency,
      createdAt: new Date().toISOString(),
    };
    this.snapshots.push(snapshot);

    const lines: LedgerLine[] = [
      {
        account: "customer_funds_clearing",
        side: "DEBIT",
        amountMinor: params.grossAmountMinor,
        currency,
      },
      {
        account: "platform_commission_revenue",
        side: "CREDIT",
        amountMinor: commissionAmountMinor,
        currency,
      },
      {
        account: `seller_payable:${params.sellerId}`,
        side: "CREDIT",
        amountMinor: netSellerAmountMinor,
        currency,
      },
    ];

    const journal = this.postBalancedJournal({
      tenantId: params.tenantId,
      referenceId: params.orderGroupId,
      kind: "ORDER_SETTLEMENT",
      lines,
    });

    this.outboxInbox?.enqueueOutbox("CommissionCalculated", params.tenantId, {
      snapshotId: snapshot.snapshotId,
      orderGroupId: params.orderGroupId,
      sellerId: params.sellerId,
      commissionAmountMinor,
      netSellerAmountMinor,
      currency,
    });

    return { snapshot, journal };
  }

  recordRefundReversal(params: {
    tenantId: string;
    orderGroupId: string;
    sellerId: string;
    refundAmountMinor: number;
    commissionBps: number;
    currency: string;
  }): JournalEntry {
    if (params.refundAmountMinor <= 0) {
      throw new Error("INVALID_REFUND_AMOUNT");
    }
    const reversedCommissionMinor = Math.round(
      (params.refundAmountMinor * params.commissionBps) / 10000,
    );
    const reversedSellerMinor = params.refundAmountMinor - reversedCommissionMinor;
    const currency = params.currency.toUpperCase();

    const lines: LedgerLine[] = [
      {
        account: `seller_payable:${params.sellerId}`,
        side: "DEBIT",
        amountMinor: reversedSellerMinor,
        currency,
      },
      {
        account: "platform_commission_revenue",
        side: "DEBIT",
        amountMinor: reversedCommissionMinor,
        currency,
      },
      {
        account: "refund_reserve",
        side: "CREDIT",
        amountMinor: params.refundAmountMinor,
        currency,
      },
    ];

    const journal = this.postBalancedJournal({
      tenantId: params.tenantId,
      referenceId: params.orderGroupId,
      kind: "REFUND_REVERSAL",
      lines,
    });

    this.outboxInbox?.enqueueOutbox("RefundIssued", params.tenantId, {
      journalId: journal.journalId,
      orderGroupId: params.orderGroupId,
      sellerId: params.sellerId,
      refundAmountMinor: params.refundAmountMinor,
      currency,
    });

    return journal;
  }

  assertZeroSumInvariant(): void {
    for (const entry of this.entries) {
      let debits = 0;
      let credits = 0;
      for (const line of entry.lines) {
        if (line.side === "DEBIT") debits += line.amountMinor;
        else credits += line.amountMinor;
      }
      if (debits !== credits) {
        throw new Error(
          `ZERO_SUM_INVARIANT_VIOLATION on ${entry.journalId}: debits=${debits} credits=${credits}`,
        );
      }
    }
  }

  getAccountBalanceMinor(account: string): number {
    let balance = 0;
    for (const entry of this.entries) {
      for (const line of entry.lines) {
        if (line.account !== account) continue;
        if (line.side === "CREDIT") balance += line.amountMinor;
        else balance -= line.amountMinor;
      }
    }
    return balance;
  }

  listSnapshots(): OrderCommissionSnapshot[] {
    return [...this.snapshots];
  }

  listEntries(): JournalEntry[] {
    return [...this.entries];
  }

  private postBalancedJournal(params: {
    tenantId: string;
    referenceId: string;
    kind: "ORDER_SETTLEMENT" | "REFUND_REVERSAL";
    lines: LedgerLine[];
  }): JournalEntry {
    const debits = params.lines
      .filter((l) => l.side === "DEBIT")
      .reduce((acc, l) => acc + l.amountMinor, 0);
    const credits = params.lines
      .filter((l) => l.side === "CREDIT")
      .reduce((acc, l) => acc + l.amountMinor, 0);

    if (debits !== credits) {
      throw new Error(`UNBALANCED_JOURNAL: debits=${debits} != credits=${credits}`);
    }

    const journal: JournalEntry = {
      journalId: `jrn_${randomUUID()}`,
      tenantId: params.tenantId,
      referenceId: params.referenceId,
      kind: params.kind,
      occurredAt: new Date().toISOString(),
      lines: params.lines,
    };
    this.entries.push(journal);
    return journal;
  }
}
