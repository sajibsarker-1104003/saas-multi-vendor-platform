"use client";

/**
 * Browser login with Keycloak: OpenID Connect authorization code flow + PKCE (no client secret,
 * no extra library). Tokens live in sessionStorage: they vanish when the tab closes, but any script
 * running on this site can read them, so never add third-party scripts to this app without review.
 *
 * The roles / tid shown in the UI come from decoding the token here, which is for DISPLAY only.
 * The API checks the signature; it is the only thing that decides what a user may do.
 */

const KEYCLOAK_URL = (process.env.NEXT_PUBLIC_KEYCLOAK_URL || "http://localhost:8081").replace(/\/$/, "");
const REALM = process.env.NEXT_PUBLIC_KEYCLOAK_REALM || "platform";
const CLIENT_ID = process.env.NEXT_PUBLIC_KEYCLOAK_CLIENT_ID || "platform-web";
const OIDC = `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect`;

const TOKENS_KEY = "auth.tokens";
const PENDING_KEY = "auth.pending";

interface StoredTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt: number; // ms since epoch
}

export interface AuthUser {
  sub: string;
  email?: string;
  name?: string;
  roles: string[];
  tenantId?: string;
}

const PLATFORM_ROLES = ["SUPER_ADMIN", "TENANT_ADMIN", "VENDOR_OWNER", "VENDOR_STAFF", "CUSTOMER"];

// ---- small helpers -------------------------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  let s = "";
  bytes.forEach((b) => (s += String.fromCharCode(b)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomString(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return base64Url(new Uint8Array(digest));
}

function redirectUri(): string {
  return `${window.location.origin}/auth/callback`;
}

function readTokens(): StoredTokens | null {
  try {
    const raw = sessionStorage.getItem(TOKENS_KEY);
    return raw ? (JSON.parse(raw) as StoredTokens) : null;
  } catch {
    return null;
  }
}

const listeners = new Set<() => void>();
function notify() {
  listeners.forEach((fn) => fn());
}

function saveTokens(body: { access_token: string; refresh_token?: string; id_token?: string; expires_in: number }) {
  const prev = readTokens();
  const tokens: StoredTokens = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    idToken: body.id_token ?? prev?.idToken,
    expiresAt: Date.now() + body.expires_in * 1000,
  };
  sessionStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
  notify();
}

function clearTokens() {
  sessionStorage.removeItem(TOKENS_KEY);
  notify();
}

/** Subscribe to login / logout / refresh. Returns an unsubscribe function. */
export function onAuthChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

// ---- login / callback / logout -------------------------------------------------------------

export async function login(): Promise<void> {
  const verifier = randomString();
  const state = randomString();
  sessionStorage.setItem(
    PENDING_KEY,
    JSON.stringify({ verifier, state, returnTo: window.location.pathname + window.location.search }),
  );
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: "openid",
    state,
    code_challenge: await sha256(verifier),
    code_challenge_method: "S256",
  });
  window.location.assign(`${OIDC}/auth?${params}`);
}

/** Runs on /auth/callback. Returns the page to go back to. Throws with a readable message. */
export async function completeLogin(search: string): Promise<string> {
  const params = new URLSearchParams(search);
  const pendingRaw = sessionStorage.getItem(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY); // one use only
  if (params.get("error")) throw new Error(params.get("error_description") || params.get("error") || "Login failed");
  if (!pendingRaw) throw new Error("No login was started in this tab. Please log in again.");
  const pending = JSON.parse(pendingRaw) as { verifier: string; state: string; returnTo: string };
  // state must match: stops another site from pushing its own login result into this tab.
  if (params.get("state") !== pending.state) throw new Error("Login state mismatch. Please log in again.");
  const code = params.get("code");
  if (!code) throw new Error("Keycloak did not return a code.");

  const res = await fetch(`${OIDC}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      redirect_uri: redirectUri(),
      code_verifier: pending.verifier,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error_description || body.error || `Token request failed (${res.status})`);
  saveTokens(body);
  // Only go back to a path on this site.
  return pending.returnTo?.startsWith("/") && !pending.returnTo.startsWith("//") ? pending.returnTo : "/";
}

export function logout(): void {
  const tokens = readTokens();
  clearTokens();
  const params = new URLSearchParams({ client_id: CLIENT_ID, post_logout_redirect_uri: `${window.location.origin}/` });
  if (tokens?.idToken) params.set("id_token_hint", tokens.idToken);
  window.location.assign(`${OIDC}/logout?${params}`);
}

// ---- tokens for API calls -------------------------------------------------------------------

let refreshing: Promise<string | null> | null = null;

async function refresh(tokens: StoredTokens): Promise<string | null> {
  if (!tokens.refreshToken) {
    clearTokens();
    return null;
  }
  const res = await fetch(`${OIDC}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: tokens.refreshToken }),
  }).catch(() => null);
  if (!res || !res.ok) {
    clearTokens(); // session ended in Keycloak (logout, timeout): the user logs in again
    return null;
  }
  const body = await res.json();
  saveTokens(body);
  return body.access_token as string;
}

/** A valid access token, refreshed if it is about to expire; null when not logged in. */
export async function getAccessToken(): Promise<string | null> {
  const tokens = readTokens();
  if (!tokens) return null;
  if (tokens.expiresAt - Date.now() > 30_000) return tokens.accessToken;
  // Several panels may ask at once: refresh only once (Keycloak refuses a reused refresh token).
  refreshing ??= refresh(tokens).finally(() => (refreshing = null));
  return refreshing;
}

/** Spread into fetch headers: `{ ...(await authHeaders()), "x-tenant-id": ... }`. */
export async function authHeaders(): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Who is logged in, decoded from the token for display. null when logged out. */
export function currentUser(): AuthUser | null {
  const tokens = readTokens();
  if (!tokens) return null;
  try {
    const part = tokens.accessToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const json = new TextDecoder().decode(Uint8Array.from(atob(part), (c) => c.charCodeAt(0)));
    const claims = JSON.parse(json);
    const realmRoles: string[] = claims.realm_access?.roles ?? [];
    return {
      sub: claims.sub,
      email: claims.email,
      name: claims.name,
      roles: realmRoles.filter((r) => PLATFORM_ROLES.includes(r)),
      tenantId: claims.tid,
    };
  } catch {
    return null;
  }
}
