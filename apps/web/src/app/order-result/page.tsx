import { getTranslations } from "next-intl/server";

export default async function OrderResultPage({ searchParams }: { searchParams: Promise<{ status?: string; order?: string }> }) {
  const t = await getTranslations("Order");
  const { status, order } = await searchParams;
  const key = status === "success" || status === "cancel" ? status : "fail";
  return (
    <main className="container">
      <div className="card" data-testid="order-result">
        <h1 style={{ fontSize: 22 }}>{t(`${key}Title`)}</h1>
        <p style={{ marginTop: 8 }}>{t(`${key}Text`)}</p>
        {order && <p className="muted" style={{ marginTop: 8 }}>{t("orderLabel")} <code>{order}</code></p>}
        <p style={{ marginTop: 16 }}><a href="/">{t("continueShopping")}</a></p>
      </div>
    </main>
  );
}
