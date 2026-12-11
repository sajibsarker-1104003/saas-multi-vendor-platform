"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import StoreHeader from "@/components/StoreHeader";
import { api, ProductSummary } from "@/lib/api";
import { formatMinorAmount } from "@/lib/tenant";
import { useStore } from "@/lib/useStore";

export default function ProductGrid() {
  const tenant = useStore();
  const t = useTranslations("Products");
  const [query, setQuery] = useState("");
  const [products, setProducts] = useState<ProductSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant) return;
    const q = new URLSearchParams(window.location.search).get("q") || "";
    setQuery(q);
    // With a search term use the search endpoint (Meilisearch, falls back to database search); otherwise the plain list.
    const path = q
      ? `/api/v1/catalog/search?${new URLSearchParams({ q, limit: "48" })}`
      : `/api/v1/catalog/products?${new URLSearchParams({ limit: "48" })}`;
    api<ProductSummary[] | { hits: ProductSummary[] }>(tenant, path)
      .then((res) => setProducts(Array.isArray(res) ? res : res.hits))
      .catch((e: Error) => setError(e.message));
  }, [tenant]);

  if (!tenant) return null;
  return (
    <>
      <StoreHeader tenant={tenant} query={query} />
      {query && <p className="muted" style={{ marginBottom: 12 }}>{t("resultsFor", { query })} · <a href="/">{t("showAll")}</a></p>}
      {error && <div className="status-box">{t("couldNotLoad", { error })}</div>}
      {products && products.length === 0 && <p className="muted">{t("noProducts")}</p>}
      <div className="product-grid">
        {products?.map((p) => (
          <a key={p.id} href={`/products/${p.id}`} className="card product-card" data-testid="product-card">
            <div className="product-thumb">{p.title.slice(0, 1)}</div>
            <h3>{p.title}</h3>
            {p.category && <p className="muted">{p.category}</p>}
            <p className="price">
              {p.offer_count > 1 ? t("priceFrom") : ""}
              {formatMinorAmount(p.min_price_minor, p.currency)}
            </p>
            {p.offer_count > 1 && <p className="muted">{t("sellerCount", { count: p.offer_count })}</p>}
          </a>
        ))}
      </div>
    </>
  );
}
