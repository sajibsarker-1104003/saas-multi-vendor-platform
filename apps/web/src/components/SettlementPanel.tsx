"use client";

import { useMemo, useState } from "react";
import { TenantConfig, formatMinorAmount } from "@/lib/tenant";
import { authHeaders } from "@/lib/auth";

interface Props {
  tenant: TenantConfig;
  activeOrderId: string;
  onActionComplete: (summaryMessage: string, rawPayload?: unknown) => void;
}

export default function SettlementPanel({ tenant, activeOrderId, onActionComplete }: Props) {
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
        onActionComplete(`Settlement request failed (${res.status}): ${data?.message || "Error"}`, {
          httpStatus: res.status,
          data,
        });
        return;
      }
      onActionComplete(`Completed ${path} -> status: ${data.status || "OK"}`, {
        httpStatus: res.status,
        data,
      });
    } catch (err) {
      onActionComplete(
        `Settlement network error: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setLoading(false);
    }
  };

  const handleSimulateWebhook = async () => {
    if (!orderIdToUse) {
      onActionComplete("Enter or select an Order Group ID before simulating webhook.");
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
      onActionComplete("Enter or select an Order Group ID to refund.");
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
      <h2>4. Payment Webhooks, Refunds &amp; Seller Payouts</h2>
      <p className="muted">
        Simulate gateway webhooks (Stripe / SSLCommerz IPN), post refund reversals, and settle seller payouts
        with double-entry ledger entries.
      </p>

      <div className="field">
        <label htmlFor="settlementOrderId">Order Group ID (for Webhook / Refund)</label>
        <input
          id="settlementOrderId"
          type="text"
          placeholder={activeOrderId || "Select an order ID above or paste UUID"}
          value={targetOrderId || activeOrderId}
          onChange={(e) => setTargetOrderId(e.target.value)}
        />
      </div>

      <div className="grid" style={{ marginTop: "12px" }}>
        <div className="order-item">
          <h3 style={{ fontSize: "15px", marginTop: 0 }}>Gateway Webhook Simulator</h3>
          <div className="field">
            <label htmlFor="webhookProvider">Provider</label>
            <select
              id="webhookProvider"
              value={provider}
              onChange={(e) => setProvider(e.target.value === "sslcommerz" ? "sslcommerz" : "stripe")}
            >
              <option value="sslcommerz">sslcommerz (BDT IPN)</option>
              <option value="stripe">stripe (USD Webhook)</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="webhookEvent">Event Type</label>
            <select
              id="webhookEvent"
              value={webhookEvent}
              onChange={(e) => setWebhookEvent(e.target.value)}
            >
              <option value="payment_intent.succeeded">payment_intent.succeeded (Confirm)</option>
              <option value="IPN_VALID">IPN_VALID (Confirm)</option>
              <option value="payment_intent.payment_failed">payment_intent.payment_failed (Cancel)</option>
              <option value="charge.refunded">charge.refunded (Refund)</option>
            </select>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn-primary"
              disabled={loading}
              onClick={handleSimulateWebhook}
            >
              {loading ? "Sending..." : "Simulate Webhook"}
            </button>
          </div>
        </div>

        <div className="order-item">
          <h3 style={{ fontSize: "15px", marginTop: 0 }}>Order Refund &amp; Reversal</h3>
          <div className="field">
            <label htmlFor="refundReason">Refund Reason</label>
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
              Restore Redis hot stock ({tenant.defaultSku})
            </label>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn-secondary"
              disabled={loading}
              onClick={handleRefund}
            >
              {loading ? "Refunding..." : "Issue Refund"}
            </button>
          </div>
        </div>
      </div>

      <form onSubmit={handlePayout} className="order-item" style={{ marginTop: "14px" }}>
        <h3 style={{ fontSize: "15px", marginTop: 0 }}>Seller Payout Settlement</h3>
        <div className="grid">
          <div className="field">
            <label htmlFor="payoutSellerId">Seller ID (UUID)</label>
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
              Payout Amount (Minor Units: {formatMinorAmount(Math.max(0, Number(payoutAmountMinor) || 0), tenant.currency)})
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
            {loading ? "Settling..." : "Settle Seller Payout"}
          </button>
        </div>
      </form>
    </section>
  );
}
