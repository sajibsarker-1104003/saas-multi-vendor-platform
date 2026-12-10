"use client";

import { useEffect, useState } from "react";
import AuthBar from "@/components/AuthBar";
import { api, mergeGuestCartIfAny, CartView } from "@/lib/api";
import { onAuthChange } from "@/lib/auth";
import { TenantConfig } from "@/lib/tenant";

/** Pages call this after changing the cart so the header count updates. */
export function cartChanged() {
  window.dispatchEvent(new Event("cart-changed"));
}

export default function StoreHeader({ tenant, query = "" }: { tenant: TenantConfig; query?: string }) {
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api<CartView>(tenant, "/api/v1/cart")
        .then((c) => alive && setCount(c.itemCount))
        .catch(() => alive && setCount(null));
    // Just logged in with a guest cart in this browser: fold it into the buyer's cart first.
    const onLogin = () => mergeGuestCartIfAny(tenant).catch(() => {}).finally(() => {
      load();
      cartChanged();
    });
    onLogin();
    window.addEventListener("cart-changed", load);
    const off = onAuthChange(onLogin);
    return () => {
      alive = false;
      window.removeEventListener("cart-changed", load);
      off();
    };
  }, [tenant]);

  return (
    <header className="topbar">
      <a href="/" className="store-name">{tenant.name}</a>
      <form action="/" method="get" className="search">
        <input name="q" defaultValue={query} placeholder="Search products" aria-label="Search products" />
      </form>
      <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
        <a href="/cart" className="cart-link" data-testid="cart-link">
          Cart{count ? ` (${count})` : ""}
        </a>
        <AuthBar />
      </div>
    </header>
  );
}
