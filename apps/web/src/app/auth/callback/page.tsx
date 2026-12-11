"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { completeLogin } from "@/lib/auth";

// Keycloak sends the browser here after login (?code=...&state=...).
export default function AuthCallbackPage() {
  const t = useTranslations("Auth");
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; // React dev mode runs effects twice; a login code works only once
    started.current = true;
    completeLogin(window.location.search)
      .then((returnTo) => window.location.replace(returnTo))
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <main className="container">
      {error ? (
        <div className="card">
          <h2>{t("loginFailed")}</h2>
          <p className="muted">{error}</p>
          <a href="/">{t("backToStore")}</a>
        </div>
      ) : (
        <p className="muted">{t("signingIn")}</p>
      )}
    </main>
  );
}
