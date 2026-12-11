"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { AuthUser, currentUser, login, logout, onAuthChange } from "@/lib/auth";
import { TENANTS } from "@/lib/tenant";

function storeName(tenantId?: string): string | null {
  if (!tenantId) return null;
  return Object.values(TENANTS).find((t) => t.tenantId === tenantId)?.slug ?? tenantId;
}

export default function AuthBar() {
  const t = useTranslations("Auth");
  // Read after mount: sessionStorage does not exist on the server.
  const [user, setUser] = useState<AuthUser | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const update = () => setUser(currentUser());
    update();
    setReady(true);
    return onAuthChange(update);
  }, []);

  if (!ready) return null;

  if (!user) {
    return (
      <button type="button" className="btn-secondary" onClick={() => login()}>
        {t("logIn")}
      </button>
    );
  }

  const store = storeName(user.tenantId);
  return (
    <div style={{ display: "flex", gap: "10px", alignItems: "center", fontSize: "13px" }}>
      <span data-testid="auth-user">
        <strong>{user.email || user.sub}</strong> · {user.roles.join(", ") || t("noRole")}
        {store ? <> · {t("storeLabel")} <code>{store}</code></> : null}
      </span>
      <button type="button" className="btn-secondary" onClick={() => logout()}>
        {t("logOut")}
      </button>
    </div>
  );
}
