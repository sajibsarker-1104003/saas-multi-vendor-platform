import { Inject, Injectable } from "@nestjs/common";
import { Pool } from "pg";

export const PG_POOL = "PG_POOL";

export interface PspSettlementRecord {
  externalRef: string;
  amountMinor: number;
  currency: string;
}

export interface ReconciliationMismatch {
  externalRef: string;
  expectedMinor: number;
  reportedMinor: number;
  deltaMinor: number;
  reason: "MISSING_IN_LEDGER" | "AMOUNT_MISMATCH" | "EXTRA_IN_PSP";
}

export interface ReconciliationReport {
  tenantId: string;
  matchedCount: number;
  mismatches: ReconciliationMismatch[];
  isClean: boolean;
}

@Injectable()
export class ReconciliationService {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  buildPayoutIdempotencyKey(tenantId: string, sellerId: string, windowKey: string): string {
    return `payout:${tenantId}:${sellerId}:${windowKey}`;
  }

  async reconcileSettlements(
    tenantId: string,
    pspRecords: PspSettlementRecord[],
  ): Promise<ReconciliationReport> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

      const { rows } = await client.query(
        `SELECT je.id AS journal_id,
                COALESCE(SUM(CASE WHEN UPPER(ll.direction::text) = 'CREDIT' THEN ll.amount_minor ELSE 0 END), 0)::bigint AS net_minor
         FROM journal_entries je
         LEFT JOIN ledger_lines ll ON ll.journal_entry_id = je.id AND ll.tenant_id = je.tenant_id
         WHERE je.tenant_id = $1
         GROUP BY je.id`,
        [tenantId],
      );

      await client.query("COMMIT");

      const ledgerTotals = new Map<string, number>();
      for (const r of rows) {
        ledgerTotals.set(String(r.journal_id), Number(r.net_minor ?? 0));
      }

      const mismatches: ReconciliationMismatch[] = [];
      let matchedCount = 0;

      for (const rec of pspRecords) {
        if (!ledgerTotals.has(rec.externalRef)) {
          mismatches.push({
            externalRef: rec.externalRef,
            expectedMinor: 0,
            reportedMinor: rec.amountMinor,
            deltaMinor: -rec.amountMinor,
            reason: "MISSING_IN_LEDGER",
          });
          continue;
        }

        const expectedMinor = ledgerTotals.get(rec.externalRef) ?? 0;
        const deltaMinor = expectedMinor - rec.amountMinor;
        if (deltaMinor === 0) {
          matchedCount += 1;
        } else {
          mismatches.push({
            externalRef: rec.externalRef,
            expectedMinor,
            reportedMinor: rec.amountMinor,
            deltaMinor,
            reason: "AMOUNT_MISMATCH",
          });
        }
      }

      return {
        tenantId,
        matchedCount,
        mismatches,
        isClean: mismatches.length === 0,
      };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
