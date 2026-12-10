"use client";

import { useEffect, useState } from "react";
import StoreHeader from "@/components/StoreHeader";
import { api, ProductSummary } from "@/lib/api";
import { formatMinorAmount } from "@/lib/tenant";
import { useStore } from "@/lib/useStore";

export default function ProductGrid() {
  const tenant = useStore();
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<ProductSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant) return;
    const q = new URLSearchParams(window.location.search).get("q") || "";
    setQuery(q);
    const params = new URLSearchParams({ limit: "48" });
    if (q) params.set("q", q);
    api<ProductSummary[]>(tenant, `/api/v1/catalog/products?${params}`)
      .then(setProducts)
      .catch((e: Error) => setError(e.message));
  }, [tenant]);

  if (!tenant) return null;
  return (
    <>
      <StoreHeader tenant={tenant} query={query} />
      {query && <p className="muted" style={{ marginBottom: 12 }}>Results for “{query}” · <a href="/">show all</a></p>}
      {error && <div className="status-box">Could not load products: {error}</div>}
      {products && products.length === 0 && <p className="muted">No products found.</p>}
      <div className="product-grid">
        {products?.map((p) => (
          <a key={p.id} href={`/products/${p.id}`} className="card product-card" data-testid="product-card">
            <div className="product-thumb">{p.title.slice(0, 1)}</div>
            <h3>{p.title}</h3>
            {p.category && <p className="muted">{p.category}</p>}
            <p className="price">
              {p.offer_count > 1 ? "from " : ""}
              {formatMinorAmount(p.min_price_minor, p.currency)}
            </p>
            {p.offer_count > 1 && <p className="muted">{p.offer_count} sellers</p>}
          </a>
        ))}
      </div>
    </>
  );
}
