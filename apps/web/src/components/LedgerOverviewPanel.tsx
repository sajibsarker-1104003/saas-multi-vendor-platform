"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { TenantConfig, formatMinorAmount } from "@/lib/tenant";
import { authHeaders } from "@/lib/auth";

interface OrderSummaryRow {
  orderGroupId: string;
  customerEmail: string;
  totalAmountMinor: number;
  currency: "BDT" | "USD";
  status: string;
  paymentProvider: string | null;
  createdAt: string;
}

interface LedgerEntryRow {
  entryId: string;
  journalId: string;
  accountCode: string;
  direction: string;
  amountMinor: number;
  currency: "BDT" | "USD";
  referenceId: string | null;
  createdAt: string;
}

interface LedgerOverviewResponse {
  tenant: string;
  tenantId: string;
  currency: "BDT" | "USD";
  summary: {
    orderCount: number;
    entryCount: number;
    debitTotalMinor: number;
    creditTotalMinor: number;
    netDeltaMinor: number;
    isBalanced: boolean;
  };
  orders: OrderSummaryRow[];
  entries: LedgerEntryRow[];
}

interface Props {
  tenant: TenantConfig;
  refreshSignal: number;
  onSelectOrderId?: (orderId: string) => void;
}

export default function LedgerOverviewPanel({ tenant, refreshSignal, onSelectOrderId }: Props) {
  const t = useTranslations("Console");
  const apiBaseUrl = useMemo(
    () => (process.env.NEXT_PUBLIC_CORE_API_URL || "http://localhost:4000").replace(/\/$/, ""),
    []
  );

  const [data, setData] = useState<LedgerOverviewResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string>("");

  const fetchOverview = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/ledger/overview?limit=15`, {
        method: "GET",
        headers: {
          ...(await authHeaders()), // logged-in user's token, if any
          "x-tenant-id": tenant.tenantId,
        },
        cache: "no-store",
      });
      const json = await res.json();
      if (!res.ok) {
        setError(json?.message || t("failedLedger", { status: res.status }));
        return;
      }
      setData(json);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, tenant.tenantId, t]);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview, refreshSignal]);

  const currency: "BDT" | "USD" = data?.currency || tenant.currency;

  return (
    <section className="card" style={{ marginTop: "20px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" }}>
        <div>
          <h2>{t("ledgerTitle")}</h2>
          <p className="muted">{t("ledgerDesc", { tenant: tenant.slug })}</p>
        </div>
        <button type="button" className="btn-secondary" onClick={fetchOverview} disabled={loading}>
          {loading ? t("refreshing") : t("refreshLedger")}
        </button>
      </div>

      {error && (
        <div className="status-box" style={{ marginTop: "12px" }}>
          <strong>{t("ledgerFetchError")}</strong> {error}
        </div>
      )}

      {data && (
        <>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: "12px",
              marginTop: "14px",
            }}
          >
            <div className="order-item">
              <div className="muted">{t("totalOrders")}</div>
              <strong style={{ fontSize: "18px" }}>{data.summary.orderCount}</strong>
            </div>
            <div className="order-item">
              <div className="muted">{t("totalDebits")}</div>
              <strong style={{ fontSize: "18px" }}>
                {formatMinorAmount(data.summary.debitTotalMinor, currency)}
              </strong>
            </div>
            <div className="order-item">
              <div className="muted">{t("totalCredits")}</div>
              <strong style={{ fontSize: "18px" }}>
                {formatMinorAmount(data.summary.creditTotalMinor, currency)}
              </strong>
            </div>
            <div className="order-item">
              <div className="muted">{t("balanceStatus")}</div>
              <strong style={{ fontSize: "16px", color: data.summary.isBalanced ? "#059669" : "#dc2626" }}>
                {data.summary.isBalanced
                  ? t("balanced")
                  : t("unbalanced", { delta: data.summary.netDeltaMinor })}
              </strong>
            </div>
          </div>

          <h3 style={{ fontSize: "15px", marginTop: "18px", marginBottom: "8px" }}>{t("recentOrders")}</h3>
          {data.orders.length === 0 ? (
            <p className="muted">{t("noOrders")}</p>
          ) : (
            <div className="order-list">
              {data.orders.map((ord) => (
                <div key={ord.orderGroupId} className="order-item">
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                    <div>
                      <strong>{ord.orderGroupId}</strong> · <span className="muted">{ord.customerEmail}</span>
                    </div>
                    <div>
                      <strong>{formatMinorAmount(ord.totalAmountMinor, ord.currency || currency)}</strong>{" "}
                      <span className="badge">{ord.status}</span>
                    </div>
                  </div>
                  {onSelectOrderId && (
                    <div style={{ marginTop: "8px" }}>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onSelectOrderId(ord.orderGroupId)}
                      >
                        {t("loadIntoConfirm")}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <h3 style={{ fontSize: "15px", marginTop: "18px", marginBottom: "8px" }}>{t("recentEntries")}</h3>
          {data.entries.length === 0 ? (
            <p className="muted">{t("noEntries")}</p>
          ) : (
            <div className="order-list">
              {data.entries.map((entry) => (
                <div key={entry.entryId} className="order-item">
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                    <div>
                      <strong>{entry.accountCode}</strong> · <span>{entry.direction}</span> ·{" "}
                      <span className="muted">{t("journalShort", { id: entry.journalId })}</span>
                    </div>
                    <strong>{formatMinorAmount(entry.amountMinor, entry.currency || currency)}</strong>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
