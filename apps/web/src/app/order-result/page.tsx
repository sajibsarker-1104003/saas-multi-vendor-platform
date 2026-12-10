const MESSAGES: Record<string, { title: string; text: string }> = {
  success: {
    title: "Thank you! Payment received",
    text: "We are confirming the payment with the bank. Your order is confirmed as soon as that is done.",
  },
  fail: {
    title: "Payment failed",
    text: "You were not charged. Please add the items to your cart again and retry.",
  },
  cancel: {
    title: "Payment cancelled",
    text: "You were not charged. Please add the items to your cart again whenever you are ready.",
  },
};

export default async function OrderResultPage({ searchParams }: { searchParams: Promise<{ status?: string; order?: string }> }) {
  const { status, order } = await searchParams;
  const m = MESSAGES[status ?? ""] ?? MESSAGES.fail;
  return (
    <main className="container">
      <div className="card" data-testid="order-result">
        <h1 style={{ fontSize: 22 }}>{m.title}</h1>
        <p style={{ marginTop: 8 }}>{m.text}</p>
        {order && <p className="muted" style={{ marginTop: 8 }}>Order: <code>{order}</code></p>}
        <p style={{ marginTop: 16 }}><a href="/">Continue shopping</a></p>
      </div>
    </main>
  );
}
