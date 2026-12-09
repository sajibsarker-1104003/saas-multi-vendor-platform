export interface TenantConfig {
  host: string;
  slug: string;
  tenantId: string;
  name: string;
  currency: "BDT" | "USD";
  defaultSellerId: string;
  defaultSku: string;
  defaultUnitPriceMinor: number;
  gatewayHint: "SSLCommerz" | "Stripe";
}

export const TENANTS: Record<string, TenantConfig> = {
  dhakamart: {
    host: "dhakamart.localhost",
    slug: "dhakamart",
    tenantId: "018f45a0-9c12-7000-85f2-984e1b8c01aa",
    name: "DhakaMart Multi-Vendor",
    currency: "BDT",
    defaultSellerId: "018f45a0-9c12-7000-85f2-984e1b8c9999",
    defaultSku: "SKU-101",
    defaultUnitPriceMinor: 150000, // 1500.00 BDT
    gatewayHint: "SSLCommerz",
  },
  globalshop: {
    host: "globalshop.localhost",
    slug: "globalshop",
    tenantId: "018f45a0-9c12-7000-85f2-984e1b8c02bb",
    name: "GlobalShop Marketplace",
    currency: "USD",
    defaultSellerId: "018f45a0-9c12-7000-85f2-984e1b8c8888",
    defaultSku: "SKU-201",
    defaultUnitPriceMinor: 2500, // $25.00 USD
    gatewayHint: "Stripe",
  },
};

export function resolveTenantFromHost(hostHeader?: string | null): TenantConfig {
  const cleanHost = (hostHeader || "").split(":")[0].toLowerCase().trim();
  if (cleanHost.startsWith("globalshop.")) {
    return TENANTS.globalshop;
  }
  return TENANTS.dhakamart;
}

export function formatMinorAmount(minor: number, currency: "BDT" | "USD"): string {
  const major = (minor / 100).toFixed(2);
  return currency === "BDT" ? `৳${major} BDT` : `$${major} USD`;
}
