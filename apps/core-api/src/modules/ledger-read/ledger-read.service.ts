import { Injectable } from '@nestjs/common';
import { TenantDatabase } from '@platform/database';
import { TenantContext } from '../../common/tenant.middleware';

export interface LedgerEntryRow {
  entryId: string;
  journalId: string;
  accountCode: string;
  direction: string;
  amountMinor: number;
  currency: string;
  referenceId: string | null;
  createdAt: string;
}

export interface OrderSummaryRow {
  orderGroupId: string;
  customerEmail: string;
  totalAmountMinor: number;
  currency: string;
  status: string;
  paymentProvider: string | null;
  createdAt: string;
}

@Injectable()
export class LedgerReadService {
  constructor(private readonly tenantDb: TenantDatabase) {}

  async getOrdersAndLedger(tenant: TenantContext, limit = 20) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);

    return this.tenantDb.withTenantTransaction(tenant.id, async (client) => {
      const ordersRes = await client.query(
        `SELECT id, customer_email, total_amount_minor, currency, status, payment_provider, created_at
         FROM order_groups
         WHERE tenant_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [tenant.id, safeLimit],
      );

      const totalsRes = await client.query(
        `SELECT
           COALESCE(SUM(CASE WHEN UPPER(direction) = 'DEBIT' THEN amount_minor ELSE 0 END), 0)::bigint AS debit_total_minor,
           COALESCE(SUM(CASE WHEN UPPER(direction) = 'CREDIT' THEN amount_minor ELSE 0 END), 0)::bigint AS credit_total_minor,
           COUNT(*)::int AS total_entry_count
         FROM ledger_lines
         WHERE tenant_id = $1`,
        [tenant.id],
      );

      const entriesRes = await client.query(
        `SELECT id, journal_entry_id, account_code, direction, amount_minor, currency
         FROM ledger_lines
         WHERE tenant_id = $1
         ORDER BY id DESC
         LIMIT $2`,
        [tenant.id, safeLimit * 2],
      );

      const debitTotalMinor = Number(totalsRes.rows[0]?.debit_total_minor || 0);
      const creditTotalMinor = Number(totalsRes.rows[0]?.credit_total_minor || 0);
      const totalEntryCount = Number(totalsRes.rows[0]?.total_entry_count || 0);

      const entries: LedgerEntryRow[] = entriesRes.rows.map((r) => {
        const amt = Number(r.amount_minor || 0);
        const dir = String(r.direction || '').toUpperCase();
        return {
          entryId: String(r.id),
          journalId: String(r.journal_entry_id || ''),
          accountCode: String(r.account_code),
          direction: dir,
          amountMinor: amt,
          currency: String(r.currency || tenant.currency),
          referenceId: null,
          createdAt: new Date().toISOString(),
        };
      });

      const orders: OrderSummaryRow[] = ordersRes.rows.map((r) => ({
        orderGroupId: String(r.id),
        customerEmail: String(r.customer_email || ''),
        totalAmountMinor: Number(r.total_amount_minor || 0),
        currency: String(r.currency || tenant.currency),
        status: String(r.status || 'PENDING'),
        paymentProvider: r.payment_provider ? String(r.payment_provider) : null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      }));

      return {
        tenant: tenant.slug,
        tenantId: tenant.id,
        currency: tenant.currency,
        summary: {
          orderCount: orders.length,
          entryCount: totalEntryCount,
          debitTotalMinor,
          creditTotalMinor,
          netDeltaMinor: debitTotalMinor - creditTotalMinor,
          isBalanced: debitTotalMinor === creditTotalMinor,
        },
        orders,
        entries,
      };
    });
  }
}
