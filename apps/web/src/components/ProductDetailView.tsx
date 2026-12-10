"use client";

import { useEffect, useState } from "react";
import StoreHeader, { cartChanged } from "@/components/StoreHeader";
import { api, CartView, Offer, ProductDetail } from "@/lib/api";
import { formatMinorAmount } from "@/lib/tenant";
import { useStore } from "@/lib/useStore";

const MAX_QTY = 99;

export default function ProductDetailView({ productId }: { productId: string }) {
  const tenant = useStore();
  const [product, setProduct] = useState<ProductDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant) return;
    api<ProductDetail>(tenant, `/api/v1/catalog/products/${encodeURIComponent(productId)}`)
      .then(setProduct)
      .catch((e: Error & { status?: number }) => setError(e.status === 404 || e.status === 400 ? "This product is not available." : e.message));
  }, [tenant, productId]);

  async function addToCart(offer: Offer) {
    if (!tenant) return;
    setBusy(offer.id);
    setMessage(null);
    try {
      // The API sets a line's quantity; add on top of what is already in the cart.
      const cart = await api<CartView>(tenant, "/api/v1/cart");
      const existing = cart.lines.find((l) => l.sellerId === offer.seller_id && l.sku === offer.sku)?.qty ?? 0;
      const newQty = Math.min(existing + qty, MAX_QTY);
      const after = await api<CartView>(tenant, "/api/v1/cart/items", {
        method: "PUT",
        body: { sellerId: offer.seller_id, sku: offer.sku, qty: newQty },
      });
      const line = after.lines.find((l) => l.sellerId === offer.seller_id && l.sku === offer.sku);
      setMessage(
        line?.problems.includes("NOT_ENOUGH_STOCK")
          ? `Added, but only ${line.maxQtyAvailable} left. Please lower the quantity in your cart.`
          : `Added to cart (${newQty} in cart).`,
      );
      cartChanged();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  if (!tenant) return null;
  return (
    <>
      <StoreHeader tenant={tenant} />
      <p style={{ marginBottom: 12 }}><a href="/">← All products</a></p>
      {error && <div className="status-box">{error}</div>}
      {product && (
        <div className="card">
          <h1 style={{ fontSize: 24 }}>{product.title}</h1>
          {product.category && <p className="muted">{product.category}</p>}
          {product.description && <p style={{ marginTop: 12 }}>{product.description}</p>}

          <div className="field" style={{ maxWidth: 120 }}>
            <label htmlFor="qty">Quantity</label>
            <input id="qty" type="number" min={1} max={MAX_QTY} value={qty}
              onChange={(e) => setQty(Math.max(1, Math.min(MAX_QTY, Math.floor(Number(e.target.value) || 1))))} />
          </div>

          <h2 style={{ fontSize: 16, marginTop: 20 }}>Sold by</h2>
          <div className="offer-list">
            {product.offers.map((o) => (
              <div key={o.id} className="offer-row" data-testid="offer">
                <div>
                  <strong>{o.store_name}</strong>
                  <div className="muted">{o.in_stock === false ? "Out of stock" : o.in_stock ? "In stock" : "Stock unknown"}</div>
                </div>
                <div className="price">{formatMinorAmount(o.price_minor, o.currency)}</div>
                <button type="button" className="btn-primary" disabled={o.in_stock === false || busy !== null}
                  onClick={() => addToCart(o)}>
                  {busy === o.id ? "Adding…" : "Add to cart"}
                </button>
              </div>
            ))}
            {product.offers.length === 0 && <p className="muted">No seller has this in stock right now.</p>}
          </div>
          {message && <div className="status-box" data-testid="add-message">{message} <a href="/cart">Go to cart</a></div>}
        </div>
      )}
    </>
  );
}
