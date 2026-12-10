import { headers } from "next/headers";
import { TENANTS, resolveTenantFromHost } from "@/lib/tenant";
import StorefrontWorkbench from "@/components/StorefrontWorkbench";
import AuthBar from "@/components/AuthBar";

export default async function HomePage() {
  const hdrs = await headers();
  const host = hdrs.get("x-forwarded-host") || hdrs.get("host") || "dhakamart.localhost";
  const initialTenant = resolveTenantFromHost(host);

  return (
    <main className="container">
      <header className="topbar">
        <div>
          <div className="badge">MULTI-TENANT COMMERCE CONSOLE</div>
          <h1 style={{ fontSize: "22px", marginTop: "6px" }}>
            Storefront Checkout &amp; Vendor Ledger View
          </h1>
          <p style={{ fontSize: "13px", color: "#cbd5e1", marginTop: "2px" }}>
            Detected Host: <strong>{host}</strong> · Active Tenant: <strong>{initialTenant.slug}</strong>
          </p>
        </div>
        <div style={{ textAlign: "right", fontSize: "13px", color: "#94a3b8" }}>
          <div>API Base: <code>/api/v1/checkout</code></div>
          <div>Tenants: <code>{TENANTS.dhakamart.host}</code> | <code>{TENANTS.globalshop.host}</code></div>
          <div style={{ marginTop: "8px" }}><AuthBar /></div>
        </div>
      </header>

      <StorefrontWorkbench initialTenant={initialTenant} />
    </main>
  );
}
