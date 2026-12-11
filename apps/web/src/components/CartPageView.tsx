"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import StoreHeader, { cartChanged } from "@/components/StoreHeader";
import { api, ApiError, CartLine, CartView, clearCartToken, LineProblem } from "@/lib/api";
import { currentUser } from "@/lib/auth";
import { formatMinorAmount } from "@/lib/tenant";
import { useStore } from "@/lib/useStore";

export default function CartPageView() {
  const t = useTranslations("Cart");
  const tenant = useStore();
  const [cart, setCart] = useState<CartView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [placed, setPlaced] = useState<{ orderGroupId: string; totalAmountMinor: number; currency: "BDT" | "USD" } | null>(null);
  // One key per checkout attempt: a retry after a network error reuses it, so the API cannot place two orders.
  const checkoutKey = useRef<string | null>(null);

  const load = useCallback(async () => {
    if (!tenant) return;
    try {
      setCart(await api<CartView>(tenant, "/api/v1/cart"));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [tenant]);

  useEffect(() => {
    load();
    setEmail((e) => e || currentUser()?.email || "");
    // The header may merge a guest cart into this one right after login: show the result.
    const onChange = () => {
      load();
      setEmail((e) => e || currentUser()?.email || "");
    };
    window.addEventListener("cart-changed", onChange);
    return () => window.removeEventListener("cart-changed", onChange);
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      await load();
      cartChanged();
    }
  }

  const setQty = (line: CartLine, qty: number) =>
    run(() => api(tenant!, "/api/v1/cart/items", { method: "PUT", body: { sellerId: line.sellerId, sku: line.sku, qty } }));

  const acceptPrices = () => run(() => api(tenant!, "/api/v1/cart/accept-prices", { method: "POST" }));

  async function checkout() {
    if (!tenant) return;
    setBusy(true);
    setError(null);
    checkoutKey.current ??= crypto.randomUUID();
    try {
      const order = await api(tenant, "/api/v1/cart/checkout", {
        method: "POST",
        body: { customerEmail: email.trim() },
        headers: { "Idempotency-Key": checkoutKey.current },
      });
      checkoutKey.current = null;
      clearCartToken(tenant); // this guest cart is done; the next add starts a new one
      cartChanged();
      const url: string | undefined = order.payment?.redirectUrl;
      // Only ever send the buyer to a real https payment page.
      if (url && /^https:\/\//i.test(url)) {
        window.location.assign(url);
        return;
      }
      setPlaced({ orderGroupId: order.orderGroupId, totalAmountMinor: order.totalAmountMinor, currency: order.currency });
    } catch (e) {
      // The server answered: this attempt is over, a new click gets a new key. (No answer: keep the key.)
      if (e instanceof ApiError) checkoutKey.current = null;
      setError((e as Error).message);
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (!tenant) return null;
  const currency = cart?.currency || tenant.currency;
  const hasPriceChange = cart?.lines.some((l) => l.problems.includes("PRICE_CHANGED"));

  const problemText = (line: CartLine, p: LineProblem): string => {
    switch (p) {
      case "UNAVAILABLE":
        return t("unavailable");
      case "OUT_OF_STOCK":
        return t("outOfStock");
      case "NOT_ENOUGH_STOCK":
        return t("notEnoughStock", { left: line.maxQtyAvailable ?? 0 });
      case "PRICE_CHANGED":
        return t("priceChanged", {
          from: formatMinorAmount(line.seenPriceMinor, currency),
          to: formatMinorAmount(line.unitPriceMinor, currency),
        });
    }
  };

  return (
    <>
      <StoreHeader tenant={tenant} />
      <h1 style={{ fontSize: 22, marginBottom: 12 }}>{t("title")}</h1>

      {placed && (
        <div className="card" data-testid="order-placed">
          <h2>{t("orderPlaced")}</h2>
          <p>{t("orderLabel")} <code>{placed.orderGroupId}</code> · {formatMinorAmount(placed.totalAmountMinor, placed.currency)}</p>
          <p className="muted">{t("waitingPayment")}</p>
        </div>
      )}

      {error && <div className="status-box" data-testid="cart-error" style={{ marginBottom: 12 }}>{error}</div>}

      {cart && cart.lines.length === 0 && !placed && (
        <p className="muted">{t("empty")} <a href="/">{t("continueShopping")}</a></p>
      )}

      {cart && cart.lines.length > 0 && (
        <div className="card">
          {cart.lines.map((l) => (
            <div key={`${l.sellerId}:${l.sku}`} className="cart-line" data-testid="cart-line">
              <div style={{ flex: 1 }}>
                <a href={`/products/${l.productId}`}><strong>{l.productTitle}</strong></a>
                <div className="muted">{t("soldBy", { store: l.storeName, price: formatMinorAmount(l.unitPriceMinor, currency) })}</div>
                {l.problems.map((p) => (
                  <div key={p} className="problem" data-testid="line-problem">{problemText(l, p)}</div>
                ))}
              </div>
              <input type="number" min={0} max={99} defaultValue={l.qty} aria-label={t("quantityOf", { title: l.productTitle })}
                key={`${l.sku}:${l.qty}`} disabled={busy} style={{ width: 70 }}
                onBlur={(e) => {
                  const q = Math.max(0, Math.min(99, Math.floor(Number(e.target.value) || 0)));
                  if (q !== l.qty) setQty(l, q);
                }} />
              <div className="price" style={{ width: 130, textAlign: "right" }}>{formatMinorAmount(l.lineTotalMinor, currency)}</div>
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setQty(l, 0)}>{t("remove")}</button>
            </div>
          ))}

          <div className="cart-total">
            {t("subtotal", { count: cart.itemCount })} <strong data-testid="subtotal">{formatMinorAmount(cart.subtotalMinor, currency)}</strong>
          </div>

          {hasPriceChange && (
            <div className="status-box">
              {t("pricesChanged")}{" "}
              <button type="button" className="btn-primary" disabled={busy} onClick={acceptPrices}>{t("acceptPrices")}</button>
            </div>
          )}

          <div className="field" style={{ maxWidth: 360 }}>
            <label htmlFor="email">{t("emailLabel")}</label>
            <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
          </div>
          <div className="btn-row">
            <button type="button" className="btn-success" data-testid="checkout"
              disabled={busy || !cart.canCheckout || !email.trim()} onClick={checkout}>
              {busy ? t("pleaseWait") : t("pay", { amount: formatMinorAmount(cart.subtotalMinor, currency) })}
            </button>
          </div>
          {!cart.canCheckout && <p className="muted" style={{ marginTop: 8 }}>{t("fixItems")}</p>}
        </div>
      )}
    </>
  );
}
