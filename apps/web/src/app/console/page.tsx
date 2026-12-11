import { headers } from "next/headers";
import { getTranslations } from "next-intl/server";
import { TENANTS, resolveTenantFromHost } from "@/lib/tenant";
import StorefrontWorkbench from "@/components/StorefrontWorkbench";
import AuthBar from "@/components/AuthBar";

export default async function HomePage() {
  const t = await getTranslations("Console");
  const hdrs = await headers();
  const host = hdrs.get("x-forwarded-host") || hdrs.get("host") || "dhakamart.localhost";
  const initialTenant = resolveTenantFromHost(host);

  return (
    <main className="container">
      <header className="topbar">
        <div>
          <div className="badge">{t("badge")}</div>
          <h1 style={{ fontSize: "22px", marginTop: "6px" }}>{t("title")}</h1>
          <p style={{ fontSize: "13px", color: "#cbd5e1", marginTop: "2px" }}>
            {t("detectedHost")} <strong>{host}</strong> · {t("activeTenant")} <strong>{initialTenant.slug}</strong>
          </p>
        </div>
        <div style={{ textAlign: "right", fontSize: "13px", color: "#94a3b8" }}>
          <div>{t("apiBase")} <code>/api/v1/checkout</code></div>
          <div>{t("tenants")} <code>{TENANTS.dhakamart.host}</code> | <code>{TENANTS.globalshop.host}</code></div>
          <div style={{ marginTop: "8px" }}><AuthBar /></div>
        </div>
      </header>

      <StorefrontWorkbench initialTenant={initialTenant} />
    </main>
  );
}
