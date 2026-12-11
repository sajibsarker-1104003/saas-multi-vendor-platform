"use client";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { TENANTS, TenantConfig, formatMinorAmount } from "@/lib/tenant";
import { authHeaders } from "@/lib/auth";
import LedgerOverviewPanel from "./LedgerOverviewPanel";
import SettlementPanel from "./SettlementPanel";

interface CreatedOrderRecord {
  orderGroupId: string;
  tenant: string;
  customerEmail: string;
  totalAmountMinor: number;
  currency: "BDT" | "USD";
  paymentProvider?: string;
  redirectUrl?: string;
  status: string;
  journalId?: string;
  raw: unknown;
}

interface Props {
  initialTenant: TenantConfig;
}

export default function StorefrontWorkbench({ initialTenant }: Props) {
  const t = useTranslations("Console");
  const apiBaseUrl = useMemo(
    () => (process.env.NEXT_PUBLIC_CORE_API_URL || "http://localhost:4000").replace(/\/$/, ""),
    []
  );

  const [selectedSlug, setSelectedSlug] = useState<string>(initialTenant.slug);
  const tenant = TENANTS[selectedSlug] || initialTenant;

  const [customerEmail, setCustomerEmail] = useState<string>("buyer@example.com");
  const [sellerId, setSellerId] = useState<string>(initialTenant.defaultSellerId);
  const [sku, setSku] = useState<string>(initialTenant.defaultSku);
  const [qty, setQty] = useState<number>(1);
  const [unitPriceMinor, setUnitPriceMinor] = useState<number>(initialTenant.defaultUnitPriceMinor);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => `ui-chk-${Date.now()}`);

  const [activeOrderId, setActiveOrderId] = useState<string>("");
  const [orders, setOrders] = useState<CreatedOrderRecord[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [message, setMessage] = useState<string>("");
  const [lastResponse, setLastResponse] = useState<unknown>(null);
  const [refreshSignal, setRefreshSignal] = useState<number>(0);

  const triggerRefresh = () => setRefreshSignal((n) => n + 1);

  const handleTenantSwitch = (nextSlug: string) => {
    setSelectedSlug(nextSlug);
    const nextCfg = TENANTS[nextSlug];
    if (nextCfg) {
      setSellerId(nextCfg.defaultSellerId);
      setSku(nextCfg.defaultSku);
      setUnitPriceMinor(nextCfg.defaultUnitPriceMinor);
      setIdempotencyKey(`ui-chk-${Date.now()}`);
      setMessage(t("switchedPreset", { name: nextCfg.name, host: nextCfg.host, currency: nextCfg.currency }));
      triggerRefresh();
    }
  };

  const handleCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setMessage("");

    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/checkout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(await authHeaders()), // logged-in user's token, if any
          "x-tenant-id": tenant.tenantId,
          "Idempotency-Key": idempotencyKey.trim() || `ui-chk-${Date.now()}`,
        },
        body: JSON.stringify({
          customerEmail: customerEmail.trim(),
          items: [
            {
              sellerId: sellerId.trim(),
              sku: sku.trim(),
              qty: Math.max(1, Number(qty) || 1),
              unitPriceMinor: Math.max(1, Number(unitPriceMinor) || 1),
            },
          ],
        }),
      });

      const data = await res.json();
      setLastResponse({ httpStatus: res.status, data });

      if (!res.ok) {
        setMessage(
          t("checkoutFailed", { status: res.status, message: data?.message || t("checkoutHint") })
        );
        return;
      }

      const orderGroupId: string = data.orderGroupId || "";
      const totalAmountMinor: number =
        typeof data.totalAmountMinor === "number"
          ? data.totalAmountMinor
          : Math.max(1, Number(qty) || 1) * Math.max(1, Number(unitPriceMinor) || 1);

      const record: CreatedOrderRecord = {
        orderGroupId,
        tenant: data.tenant || tenant.slug,
        customerEmail: customerEmail.trim(),
        totalAmountMinor,
        currency: data.currency === "USD" ? "USD" : tenant.currency,
        paymentProvider: data.payment?.provider || tenant.gatewayHint,
        redirectUrl: data.payment?.redirectUrl,
        status: "CREATED",
        raw: data,
      };

      setActiveOrderId(orderGroupId);
      setOrders((prev) => [record, ...prev]);
      setIdempotencyKey(`ui-chk-${Date.now()}`);
      setMessage(t("orderCreated", { id: orderGroupId, amount: formatMinorAmount(totalAmountMinor, record.currency) }));
      triggerRefresh();
    } catch (err) {
      setMessage(
        t("networkCheckout", {
          url: `${apiBaseUrl}/api/v1/checkout`,
          error: err instanceof Error ? err.message : String(err),
        })
      );
    } finally {
      setLoading(false);
    }
  };

  const handleConfirm = async (targetOrderId?: string) => {
    const orderId = (targetOrderId || activeOrderId).trim();
    if (!orderId) {
      setMessage(t("needOrderId"));
      return;
    }

    setLoading(true);
    setMessage("");

    try {
      // Dev only: simulates a successful payment (real orders are confirmed by provider webhooks).
      const res = await fetch(`${apiBaseUrl}/api/v1/dev/payments/simulate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(await authHeaders()), // logged-in user's token, if any
          "x-tenant-id": tenant.tenantId,
        },
        body: JSON.stringify({
          provider: tenant.gatewayHint === "Stripe" ? "stripe" : "sslcommerz",
          orderGroupId: orderId,
          eventType: "PAYMENT_SUCCEEDED",
        }),
      });

      const data = await res.json();
      setLastResponse({ httpStatus: res.status, data });

      if (!res.ok) {
        setMessage(t("confirmFailed", { status: res.status, message: data?.message || t("unknownError") }));
        return;
      }

      const nextStatus = data.status === "ALREADY_CONFIRMED" ? "ALREADY_CONFIRMED" : "CONFIRMED";

      setOrders((prev) =>
        prev.map((item) =>
          item.orderGroupId === orderId
            ? {
                ...item,
                status: nextStatus,
                journalId: data.journalId || item.journalId,
              }
            : item
        )
      );

      setMessage(
        data.journalId
          ? t("orderConfirmedJournal", { id: orderId, status: nextStatus, journal: data.journalId })
          : t("orderConfirmed", { id: orderId, status: nextStatus })
      );
      triggerRefresh();
    } catch (err) {
      setMessage(t("networkConfirm", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setLoading(false);
    }
  };

  const estimatedTotalMinor = Math.max(1, Number(qty) || 1) * Math.max(1, Number(unitPriceMinor) || 1);

  return (
    <>
      <div className="grid">
        <section className="card">
          <h2>{t("checkoutTitle")}</h2>
          <p className="muted">{t("checkoutDesc", { gateway: tenant.gatewayHint })}</p>

          <form onSubmit={handleCheckout}>
            <div className="field">
              <label htmlFor="tenantSelect">{t("tenantPreset")}</label>
              <select
                id="tenantSelect"
                value={selectedSlug}
                onChange={(e) => handleTenantSwitch(e.target.value)}
              >
                <option value="dhakamart">dhakamart (BDT · SSLCommerz)</option>
                <option value="globalshop">globalshop (USD · Stripe)</option>
              </select>
            </div>

            <div className="field">
              <label htmlFor="customerEmail">{t("customerEmail")}</label>
              <input
                id="customerEmail"
                type="email"
                value={customerEmail}
                onChange={(e) => setCustomerEmail(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="sellerId">{t("sellerIdLabel")}</label>
              <input
                id="sellerId"
                type="text"
                value={sellerId}
                onChange={(e) => setSellerId(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="sku">{t("sku")}</label>
              <input
                id="sku"
                type="text"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="qty">{t("quantity")}</label>
              <input
                id="qty"
                type="number"
                min={1}
                value={qty}
                onChange={(e) => setQty(Number(e.target.value))}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="unitPriceMinor">
                {t("unitPrice", { unit: tenant.currency === "BDT" ? t("paisa") : t("cents") })}
              </label>
              <input
                id="unitPriceMinor"
                type="number"
                min={1}
                value={unitPriceMinor}
                onChange={(e) => setUnitPriceMinor(Number(e.target.value))}
                required
              />
            </div>

            <div className="field">
              <label htmlFor="idempotencyKey">{t("idempotencyKey")}</label>
              <input
                id="idempotencyKey"
                type="text"
                value={idempotencyKey}
                onChange={(e) => setIdempotencyKey(e.target.value)}
              />
            </div>

            <p className="muted" style={{ marginTop: "12px" }}>
              {t("estimatedTotal")} <strong>{formatMinorAmount(estimatedTotalMinor, tenant.currency)}</strong>
            </p>

            <div className="btn-row">
              <button type="submit" className="btn-primary" disabled={loading}>
                {loading ? t("processing") : t("createOrder")}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setIdempotencyKey(`ui-chk-${Date.now()}`)}
              >
                {t("newKey")}
              </button>
            </div>
          </form>
        </section>

        <section className="card">
          <h2>{t("confirmTitle")}</h2>
          <p className="muted">{t("confirmDesc")}</p>

          <div className="field">
            <label htmlFor="confirmOrderId">{t("orderGroupId")}</label>
            <input
              id="confirmOrderId"
              type="text"
              placeholder="01a25c6c-b485-75ef-a87d-f5544ca8824c"
              value={activeOrderId}
              onChange={(e) => setActiveOrderId(e.target.value)}
            />
          </div>

          <div className="btn-row">
            <button
              type="button"
              className="btn-success"
              disabled={loading}
              onClick={() => handleConfirm()}
            >
              {loading ? t("confirming") : t("confirmOrder")}
            </button>
          </div>

          {message && (
            <div className="status-box">
              <strong>{t("statusLabel")}</strong> {message}
            </div>
          )}

          {orders.length > 0 && (
            <div className="order-list">
              {orders.map((ord) => (
                <div key={ord.orderGroupId} className="order-item">
                  <div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
                    <strong>{ord.orderGroupId}</strong>
                    <span className="muted">{ord.status}</span>
                  </div>
                  <div className="muted" style={{ marginTop: "4px" }}>
                    {t("tenantLabel")} <code>{ord.tenant}</code> · {t("amountLabel")}{" "}
                    <strong>{formatMinorAmount(ord.totalAmountMinor, ord.currency)}</strong>
                    {ord.journalId ? (
                      <>
                        {" "}
                        · {t("journalLabel")} <code>{ord.journalId}</code>
                      </>
                    ) : null}
                  </div>
                  <div className="btn-row" style={{ marginTop: "8px" }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => {
                        setActiveOrderId(ord.orderGroupId);
                        handleConfirm(ord.orderGroupId);
                      }}
                    >
                      {t("checkIdem")}
                    </button>
                    {ord.redirectUrl && (
                      <a
                        href={ord.redirectUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="muted"
                        style={{ alignSelf: "center" }}
                      >
                        {t("gatewayUrl")}
                      </a>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {lastResponse !== null && (
            <div style={{ marginTop: "16px" }}>
              <div className="muted">{t("latestResponse")}</div>
              <pre>{JSON.stringify(lastResponse, null, 2)}</pre>
            </div>
          )}
        </section>
      </div>

      <LedgerOverviewPanel
        tenant={tenant}
        refreshSignal={refreshSignal}
        onSelectOrderId={(orderId) => {
          setActiveOrderId(orderId);
          setMessage(t("selectedOrder", { id: orderId }));
        }}
      />

      <SettlementPanel
        tenant={tenant}
        activeOrderId={activeOrderId}
        onActionComplete={(summaryMessage, rawPayload) => {
          setMessage(summaryMessage);
          if (rawPayload !== undefined) {
            setLastResponse(rawPayload);
          }
          triggerRefresh();
        }}
      />
    </>
  );
}
