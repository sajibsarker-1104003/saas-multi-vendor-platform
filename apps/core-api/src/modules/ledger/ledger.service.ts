import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { v7 as uuidv7 } from 'uuid';
import { CurrencyCode } from '@platform/contracts';

export interface LedgerPostingLine {
  accountCode: string;
  direction: 'DEBIT' | 'CREDIT';
  amountMinor: number;
}

@Injectable()
export class LedgerService {
  async postJournalEntry(
    client: PoolClient,
    params: {
      tenantId: string;
      referenceType: 'ORDER_CONFIRMED' | 'REFUND_ISSUED' | 'PAYOUT_SETTLED';
      referenceId: string;
      description: string;
      currency: CurrencyCode;
      lines: LedgerPostingLine[];
    },
  ): Promise<string> {
    let totalDebits = 0;
    let totalCredits = 0;

    for (const line of params.lines) {
      if (!Number.isInteger(line.amountMinor) || line.amountMinor <= 0) {
        throw new Error(`Invalid ledger amountMinor: ${line.amountMinor}`);
      }
      if (line.direction === 'DEBIT') totalDebits += line.amountMinor;
      if (line.direction === 'CREDIT') totalCredits += line.amountMinor;
    }

    if (totalDebits !== totalCredits) {
      throw new Error(
        `LEDGER_INVARIANT_VIOLATION: Debits (${totalDebits}) != Credits (${totalCredits})`,
      );
    }

    const journalEntryId = uuidv7();
    await client.query(
      `INSERT INTO journal_entries (id, tenant_id, reference_type, reference_id, description)
       VALUES ($1, $2, $3, $4, $5)`,
      [journalEntryId, params.tenantId, params.referenceType, params.referenceId, params.description],
    );

    for (const line of params.lines) {
      await client.query(
        `INSERT INTO ledger_lines (id, tenant_id, journal_entry_id, account_code, direction, amount_minor, currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          uuidv7(),
          params.tenantId,
          journalEntryId,
          line.accountCode,
          line.direction,
          line.amountMinor,
          params.currency,
        ],
      );
    }

    return journalEntryId;
  }
}
