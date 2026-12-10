"use client";

import { useEffect, useState } from "react";
import { TenantConfig, resolveTenantFromHost } from "@/lib/tenant";

/** The store this page belongs to, from the address bar (dhakamart.localhost, globalshop.localhost...). */
export function useStore(): TenantConfig | null {
  const [tenant, setTenant] = useState<TenantConfig | null>(null);
  useEffect(() => setTenant(resolveTenantFromHost(window.location.host)), []);
  return tenant;
}
