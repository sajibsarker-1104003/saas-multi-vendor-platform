"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import StoreHeader, { cartChanged } from "@/components/StoreHeader";
import { api, ApiError, CartLine, CartView, clearCartToken, LineProblem } from "@/lib/api";
import { currentUser } from "@/lib/auth";
import { formatMinorAmount } from "@/lib/tenant";
import { useStore } from "@/lib/useStore";

function problemText(line: CartLine, p: LineProblem, currency: "BDT" | "USD"): string {
  switch (p) {
    case "UNAVAILABLE":
      return "No longer sold. Please remove it.";
    case "OUT_OF_STOCK":
      return "Out of stock. Please remove it.";
    case "NOT_ENOUGH_STOCK":
      return `Only ${line.maxQtyAvailable} left. Please lower the quantity.`;
    case "PRICE_CHANGED":
      return `Price changed from ${formatMinorAmount(line.seenPriceMinor, currency)} to ${formatMinorAmount(line.unitPriceMinor, currency)}.`;
  }
}

export default function CartPageView() {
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

  return (
    <>
      <StoreHeader tenant={tenant} />
      <h1 style={{ fontSize: 22, marginBottom: 12 }}>Your cart</h1>

      {placed && (
        <div className="card" data-testid="order-placed">
          <h2>Order placed</h2>
          <p>Order <code>{placed.orderGroupId}</code> · {formatMinorAmount(placed.totalAmountMinor, placed.currency)}</p>
          <p className="muted">Card payment for this store is not in the storefront yet. The order waits for payment for 30 minutes.</p>
        </div>
      )}

      {error && <div className="status-box" data-testid="cart-error" style={{ marginBottom: 12 }}>{error}</div>}

      {cart && cart.lines.length === 0 && !placed && (
        <p className="muted">Your cart is empty. <a href="/">Continue shopping</a></p>
      )}

      {cart && cart.lines.length > 0 && (
        <div className="card">
          {cart.lines.map((l) => (
            <div key={`${l.sellerId}:${l.sku}`} className="cart-line" data-testid="cart-line">
              <div style={{ flex: 1 }}>
                <a href={`/products/${l.productId}`}><strong>{l.productTitle}</strong></a>
                <div className="muted">Sold by {l.storeName} · {formatMinorAmount(l.unitPriceMinor, currency)} each</div>
                {l.problems.map((p) => (
                  <div key={p} className="problem" data-testid="line-problem">{problemText(l, p, currency)}</div>
                ))}
              </div>
              <input type="number" min={0} max={99} defaultValue={l.qty} aria-label={`Quantity of ${l.productTitle}`}
                key={`${l.sku}:${l.qty}`} disabled={busy} style={{ width: 70 }}
                onBlur={(e) => {
                  const q = Math.max(0, Math.min(99, Math.floor(Number(e.target.value) || 0)));
                  if (q !== l.qty) setQty(l, q);
                }} />
              <div className="price" style={{ width: 130, textAlign: "right" }}>{formatMinorAmount(l.lineTotalMinor, currency)}</div>
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setQty(l, 0)}>Remove</button>
            </div>
          ))}

          <div className="cart-total">
            Subtotal ({cart.itemCount} items): <strong data-testid="subtotal">{formatMinorAmount(cart.subtotalMinor, currency)}</strong>
          </div>

          {hasPriceChange && (
            <div className="status-box">
              Some prices changed since you added them.{" "}
              <button type="button" className="btn-primary" disabled={busy} onClick={acceptPrices}>Accept new prices</button>
            </div>
          )}

          <div className="field" style={{ maxWidth: 360 }}>
            <label htmlFor="email">Email for the receipt</label>
            <input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" />
          </div>
          <div className="btn-row">
            <button type="button" className="btn-success" data-testid="checkout"
              disabled={busy || !cart.canCheckout || !email.trim()} onClick={checkout}>
              {busy ? "Please wait…" : `Pay ${formatMinorAmount(cart.subtotalMinor, currency)}`}
            </button>
          </div>
          {!cart.canCheckout && <p className="muted" style={{ marginTop: 8 }}>Fix the items marked above to continue.</p>}
        </div>
      )}
    </>
  );
}
