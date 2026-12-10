import { NextRequest, NextResponse } from "next/server";

/**
 * The payment page sends the buyer back here. SSLCommerz does it with a form POST, which a page cannot
 * receive, so this route turns it into a normal page visit.
 * Nothing posted here is trusted: the order is confirmed only by the gateway's server-to-server
 * notification (IPN / webhook) that core-api checks. This only decides which message to show.
 */
const RESULTS = new Set(["success", "fail", "cancel"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handle(req: NextRequest, params: Promise<{ result: string }>) {
  const { result } = await params;
  let order = req.nextUrl.searchParams.get("tran_id");
  if (!order && req.method === "POST") {
    const form = await req.formData().catch(() => null);
    order = (form?.get("tran_id") as string | null) ?? null;
  }
  const target = new URL("/order-result", req.url);
  target.searchParams.set("status", RESULTS.has(result) ? result : "fail");
  if (order && UUID.test(order)) target.searchParams.set("order", order);
  return NextResponse.redirect(target, 303); // 303: the browser follows with GET
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ result: string }> }) {
  return handle(req, ctx.params);
}

export async function POST(req: NextRequest, ctx: { params: Promise<{ result: string }> }) {
  return handle(req, ctx.params);
}
