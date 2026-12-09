import { Inject, Injectable } from "@nestjs/common";
import { Pool } from "pg";

export const PG_POOL = "PG_POOL";

export interface PayoutEligibilityInput {
  paymentCaptured: boolean;
  subOrderDelivered: boolean;
  returnWindowExpired: boolean;
  hasOpenDispute: boolean;
  kycStatus: "PENDING" | "VERIFIED" | "REJECTED";
  availableBalanceMinor: number;
  minThresholdMinor: number;
}

export interface PayoutEligibilityDecision {
  eligible: boolean;
  reasons: string[];
}

export interface LedgerInvariantReport {
  isBalanced: boolean;
  debitMinor: number;
  creditMinor: number;
  deltaMinor: number;
}

@Injectable()
export class PayoutEligibilityService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  evaluate(input: PayoutEligibilityInput): PayoutEligibilityDecision {
    const reasons: string[] = [];

    if (!input.paymentCaptured) reasons.push("PAYMENT_NOT_CAPTURED");
    if (!input.subOrderDelivered) reasons.push("SUB_ORDER_NOT_DELIVERED");
    if (!input.returnWindowExpired) reasons.push("RETURN_WINDOW_ACTIVE");
    if (input.hasOpenDispute) reasons.push("OPEN_DISPUTE_EXISTS");
    if (input.kycStatus !== "VERIFIED") reasons.push("SELLER_KYC_NOT_VERIFIED");
    if (input.availableBalanceMinor <= 0) {
      reasons.push("NON_POSITIVE_SELLER_BALANCE");
    } else if (input.availableBalanceMinor < input.minThresholdMinor) {
      reasons.push("BELOW_MIN_PAYOUT_THRESHOLD");
    }

    return {
      eligible: reasons.length === 0,
      reasons,
    };
  }

  async checkTenantLedgerInvariant(tenantId: string): Promise<LedgerInvariantReport> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

      const { rows } = await client.query(
        `SELECT
           COALESCE(SUM(CASE WHEN UPPER(direction::text) = 'DEBIT' THEN amount_minor ELSE 0 END), 0)::bigint AS debit_minor,
           COALESCE(SUM(CASE WHEN UPPER(direction::text) = 'CREDIT' THEN amount_minor ELSE 0 END), 0)::bigint AS credit_minor
         FROM ledger_lines
         WHERE tenant_id = $1`,
        [tenantId],
      );

      await client.query("COMMIT");

      const debitMinor = Number(rows[0]?.debit_minor ?? 0);
      const creditMinor = Number(rows[0]?.credit_minor ?? 0);
      const deltaMinor = debitMinor - creditMinor;

      return {
        isBalanced: deltaMinor === 0,
        debitMinor,
        creditMinor,
        deltaMinor,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
