"use client";

import { authHeaders, getAccessToken } from "@/lib/auth";
import { TenantConfig } from "@/lib/tenant";

export const API_BASE = (process.env.NEXT_PUBLIC_CORE_API_URL || "http://localhost:4000").replace(/\/$/, "");

export class ApiError extends Error {
  constructor(public status: number, message: string, public body: any) {
    super(message);
  }
}

// ---- guest cart token (one per store, kept in this browser) ----------------------------------

const cartKey = (tenant: TenantConfig) => `cart.token.${tenant.tenantId}`;
export const getCartToken = (tenant: TenantConfig) => localStorage.getItem(cartKey(tenant));
export const setCartToken = (tenant: TenantConfig, token: string) => localStorage.setItem(cartKey(tenant), token);
export const clearCartToken = (tenant: TenantConfig) => localStorage.removeItem(cartKey(tenant));

/** Calls core-api for this store, with the login token (if any) and the guest cart token (if any). */
export async function api<T = any>(
  tenant: TenantConfig,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    ...(await authHeaders()),
    "x-tenant-id": tenant.tenantId,
    ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...init.headers,
  };
  const cartToken = getCartToken(tenant);
  if (cartToken) headers["x-cart-token"] = cartToken;

  const res = await fetch(`${API_BASE}${path}`, {
    method: init.method || "GET",
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const msg = Array.isArray(body?.message) ? body.message.join(", ") : body?.message || `Request failed (${res.status})`;
    throw new ApiError(res.status, msg, body);
  }
  // A guest's first add creates the cart: keep its token, the only proof the cart is theirs.
  if (body && typeof body === "object" && typeof body.cartToken === "string") setCartToken(tenant, body.cartToken);
  return body as T;
}

/**
 * After login: move the guest cart (if this browser has one) into the buyer's cart, once.
 * Quantities add up; the guest token is forgotten afterwards.
 */
export async function mergeGuestCartIfAny(tenant: TenantConfig): Promise<void> {
  if (!getCartToken(tenant) || !(await getAccessToken())) return;
  try {
    await api(tenant, "/api/v1/cart/merge", { method: "POST" });
  } finally {
    clearCartToken(tenant); // a failed merge must not be retried forever; the guest cart is not lost on the server
  }
}

// ---- shapes returned by core-api ---------------------------------------------------------------

export interface ProductSummary {
  id: string;
  title: string;
  category: string | null;
  min_price_minor: number;
  currency: "BDT" | "USD";
  offer_count: number;
}

export interface Offer {
  id: string;
  seller_id: string;
  store_name: string;
  sku: string;
  price_minor: number;
  currency: "BDT" | "USD";
  in_stock: boolean | null;
}

export interface ProductDetail {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  offers: Offer[];
  buy_box_offer_id: string | null;
}

export type LineProblem = "UNAVAILABLE" | "PRICE_CHANGED" | "OUT_OF_STOCK" | "NOT_ENOUGH_STOCK";

export interface CartLine {
  sellerId: string;
  storeName: string;
  productId: string;
  productTitle: string;
  sku: string;
  qty: number;
  unitPriceMinor: number;
  seenPriceMinor: number;
  lineTotalMinor: number;
  inStock: boolean | null;
  maxQtyAvailable: number | null;
  problems: LineProblem[];
}

export interface CartView {
  cartId: string | null;
  status: string | null;
  currency: "BDT" | "USD" | null;
  lines: CartLine[];
  subtotalMinor: number;
  itemCount: number;
  canCheckout: boolean;
}
