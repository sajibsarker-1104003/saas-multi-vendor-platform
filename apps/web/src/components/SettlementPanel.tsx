"use client";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { TenantConfig, formatMinorAmount } from "@/lib/tenant";
import { authHeaders } from "@/lib/auth";

interface Props {
  tenant: TenantConfig;
  activeOrderId: string;
  onActionComplete: (summaryMessage: string, rawPayload?: unknown) => void;
}

export default function SettlementPanel({ tenant, activeOrderId, onActionComplete }: Props) {
  const t = useTranslations("Console");
  const apiBaseUrl = useMemo(
    () => (process.env.NEXT_PUBLIC_CORE_API_URL || "http://localhost:4000").replace(/\/$/, ""),
    []
  );

  const defaultProvider = tenant.currency === "BDT" ? "sslcommerz" : "stripe";
  const [provider, setProvider] = useState<"stripe" | "sslcommerz">(defaultProvider);
  const [webhookEvent, setWebhookEvent] = useState<string>("payment_intent.succeeded");
  const [targetOrderId, setTargetOrderId] = useState<string>(activeOrderId);
  const [refundReason, setRefundReason] = useState<string>("CUSTOMER_REQUEST");
  const [restoreStock, setRestoreStock] = useState<boolean>(true);
  const [payoutSellerId, setPayoutSellerId] = useState<string>(tenant.defaultSellerId);
  const [payoutAmountMinor, setPayoutAmountMinor] = useState<number>(135000);
  const [loading, setLoading] = useState<boolean>(false);

  const orderIdToUse = (targetOrderId || activeOrderId).trim();

  const callEndpoint = async (path: string, body: unknown) => {
    setLoading(true);
    try {
      const res = await fetch(`${apiBaseUrl}${path}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(await authHeaders()), // logged-in user's token, if any
          "x-tenant-id": tenant.tenantId,
          "Idempotency-Key": `ui-settle-${Date.now()}`,
        },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        onActionComplete(
          t("settlementFailed", { status: res.status, message: data?.message || t("errorWord") }),
          { httpStatus: res.status, data }
        );
        return;
      }
      onActionComplete(t("completed", { path, status: data.status || t("okWord") }), {
        httpStatus: res.status,
        data,
      });
    } catch (err) {
      onActionComplete(
        t("settlementNetwork", { error: err instanceof Error ? err.message : String(err) })
      );
    } finally {
      setLoading(false);
    }
  };

  const handleSimulateWebhook = async () => {
    if (!orderIdToUse) {
      onActionComplete(t("enterOrderWebhook"));
      return;
    }
    // Real gateways call /api/v1/webhooks/:provider with a signature; this console uses the
    // dev-only simulator instead (disabled when NODE_ENV=production).
    await callEndpoint(`/api/v1/dev/payments/simulate`, {
      provider,
      orderGroupId: orderIdToUse,
      eventType: webhookEvent,
      eventId: `evt_${Date.now()}`,
    });
  };

  const handleRefund = async () => {
    if (!orderIdToUse) {
      onActionComplete(t("enterOrderRefund"));
      return;
    }
    await callEndpoint(`/api/v1/orders/${encodeURIComponent(orderIdToUse)}/refund`, {
      reason: refundReason.trim() || "CUSTOMER_REQUEST",
      restoreStock,
      sellerId: tenant.defaultSellerId,
      sku: tenant.defaultSku,
      qty: 1,
    });
  };

  const handlePayout = async (e: React.FormEvent) => {
    e.preventDefault();
    await callEndpoint("/api/v1/payouts/seller", {
      sellerId: (payoutSellerId || tenant.defaultSellerId).trim(),
      amountMinor: Math.max(1, Number(payoutAmountMinor) || 1),
    });
  };

  return (
    <section className="card" style={{ marginTop: "20px" }}>
      <h2>{t("settleTitle")}</h2>
      <p className="muted">{t("settleDesc")}</p>

      <div className="field">
        <label htmlFor="settlementOrderId">{t("settleOrderId")}</label>
        <input
          id="settlementOrderId"
          type="text"
          placeholder={activeOrderId || t("settlePlaceholder")}
          value={targetOrderId || activeOrderId}
          onChange={(e) => setTargetOrderId(e.target.value)}
        />
      </div>

      <div className="grid" style={{ marginTop: "12px" }}>
        <div className="order-item">
          <h3 style={{ fontSize: "15px", marginTop: 0 }}>{t("webhookSim")}</h3>
          <div className="field">
            <label htmlFor="webhookProvider">{t("provider")}</label>
            <select
              id="webhookProvider"
              value={provider}
              onChange={(e) => setProvider(e.target.value === "sslcommerz" ? "sslcommerz" : "stripe")}
            >
              <option value="sslcommerz">{t("sslOpt")}</option>
              <option value="stripe">{t("stripeOpt")}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="webhookEvent">{t("eventType")}</label>
            <select
              id="webhookEvent"
              value={webhookEvent}
              onChange={(e) => setWebhookEvent(e.target.value)}
            >
              <option value="payment_intent.succeeded">payment_intent.succeeded ({t("tagConfirm")})</option>
              <option value="IPN_VALID">IPN_VALID ({t("tagConfirm")})</option>
              <option value="payment_intent.payment_failed">payment_intent.payment_failed ({t("tagCancel")})</option>
              <option value="charge.refunded">charge.refunded ({t("tagRefund")})</option>
            </select>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn-primary"
              disabled={loading}
              onClick={handleSimulateWebhook}
            >
              {loading ? t("sending") : t("simulateWebhook")}
            </button>
          </div>
        </div>

        <div className="order-item">
          <h3 style={{ fontSize: "15px", marginTop: 0 }}>{t("refundTitle")}</h3>
          <div className="field">
            <label htmlFor="refundReason">{t("refundReason")}</label>
            <input
              id="refundReason"
              type="text"
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
            />
          </div>
          <div className="field">
            <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <input
                type="checkbox"
                checked={restoreStock}
                onChange={(e) => setRestoreStock(e.target.checked)}
              />
              {t("restoreStock", { sku: tenant.defaultSku })}
            </label>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn-secondary"
              disabled={loading}
              onClick={handleRefund}
            >
              {loading ? t("refunding") : t("issueRefund")}
            </button>
          </div>
        </div>
      </div>

      <form onSubmit={handlePayout} className="order-item" style={{ marginTop: "14px" }}>
        <h3 style={{ fontSize: "15px", marginTop: 0 }}>{t("payoutTitle")}</h3>
        <div className="grid">
          <div className="field">
            <label htmlFor="payoutSellerId">{t("payoutSellerId")}</label>
            <input
              id="payoutSellerId"
              type="text"
              value={payoutSellerId}
              onChange={(e) => setPayoutSellerId(e.target.value)}
              required
            />
          </div>
          <div className="field">
            <label htmlFor="payoutAmountMinor">
              {t("payoutAmount", {
                amount: formatMinorAmount(Math.max(0, Number(payoutAmountMinor) || 0), tenant.currency),
              })}
            </label>
            <input
              id="payoutAmountMinor"
              type="number"
              min={1}
              value={payoutAmountMinor}
              onChange={(e) => setPayoutAmountMinor(Number(e.target.value))}
              required
            />
          </div>
        </div>
        <div className="btn-row">
          <button type="submit" className="btn-success" disabled={loading}>
            {loading ? t("settling") : t("settlePayout")}
          </button>
        </div>
      </form>
    </section>
  );
}
