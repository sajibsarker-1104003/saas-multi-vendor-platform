"use client";

import { useLocale } from "next-intl";

export default function LanguageSwitcher() {
  const locale = useLocale();
  function setLocale(next: string) {
    // The cookie is read on the server, so a reload shows the new language everywhere.
    document.cookie = `locale=${next}; path=/; max-age=31536000; samesite=lax`;
    window.location.reload();
  }
  return (
    <select value={locale} onChange={(e) => setLocale(e.target.value)} aria-label="Language" style={{ fontSize: 13 }}>
      <option value="en">English</option>
      <option value="bn">বাংলা</option>
    </select>
  );
}
