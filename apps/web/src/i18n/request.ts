import { cookies } from "next/headers";
import { getRequestConfig } from "next-intl/server";

// The language is kept in a cookie named "locale". URLs do not change.
// Languages: en (English) and bn (Bangla). Add a new language by creating src/messages/<code>.json.
const SUPPORTED = ["en", "bn"] as const;

export default getRequestConfig(async () => {
  const cookieStore = await cookies();
  const requested = cookieStore.get("locale")?.value;
  const locale = (SUPPORTED as readonly string[]).includes(requested ?? "") ? requested! : "en";
  return {
    locale,
    messages: (await import(`../messages/${locale}.json`)).default,
  };
});
