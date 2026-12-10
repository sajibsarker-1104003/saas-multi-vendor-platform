import test from "node:test";
import assert from "node:assert/strict";
import Stripe from "stripe";
import { SettlementService } from "../dist/modules/settlement/settlement.service.js";
import { StripePaymentAdapter } from "../dist/modules/payment/adapters/stripe.adapter.js";
import { InventoryService } from "../dist/modules/inventory/inventory.service.js";
import { fakeHotpath } from "./fake-hotpath.mjs";

const WHSEC = "whsec_unit_test_secret";
const TENANT = "018f45a0-9c12-7000-85f2-984e1b8c02bb";
const OTHER_TENANT = "018f45a0-9c12-7000-85f2-984e1b8c01aa";
const ORDER = "019a0000-0000-7000-8000-000000000001";
const realStripe = new Stripe("sk_test_unit");

/** In-memory stand-in for Postgres: just enough SQL routing for the webhook flow. */
function fakeDb({ orderStatus = "PENDING", total = 2000, provider = "stripe", commissionBps = 1000 } = {}) {
  const commission = Math.floor((total * commissionBps) / 10000);
  const state = {
    tenants: new Map([[TENANT, { id: TENANT, slug: "globalshop", currency: "USD", payment_provider: "stripe", max_sellers_per_cart: 20, custom_domain: null }]]),
    orders: new Map([[ORDER, { tenant_id: TENANT, id: ORDER, total_amount_minor: total, currency: "USD", status: orderStatus, payment_provider: provider, provider_intent_id: null }]]),
    dedupe: new Set(),
    outbox: [],
    journals: [],
    subOrders: [{ order_group_id: ORDER, seller_id: "seller-1", subtotal_minor: total, commission_minor: commission, seller_net_minor: total - commission, status: "PENDING" }],
    items: [{ id: "item-1", order_group_id: ORDER, seller_id: "seller-1", sku: "SKU-1", qty: 2, stock_status: "RESERVED" }],
  };
  const client = {
    async query(sql, params = []) {
      if (sql.includes("FROM tenants")) {
        const t = state.tenants.get(params[0]);
        return { rows: t ? [t] : [], rowCount: t ? 1 : 0 };
      }
      if (sql.includes("INSERT INTO payment_webhook_events")) {
        const key = `${params[0]}:${params[1]}`;
        if (state.dedupe.has(key)) return { rows: [], rowCount: 0 };
        state.dedupe.add(key);
        return { rows: [{ provider_event_id: params[1] }], rowCount: 1 };
      }
      if (sql.includes("FROM order_groups")) {
        const o = state.orders.get(params[0]);
        const visible = o && o.tenant_id === params[1]; // tenant filter, like RLS
        return { rows: visible ? [o] : [], rowCount: visible ? 1 : 0 };
      }
      if (sql.includes("FROM sub_orders")) {
        const rows = state.subOrders.filter((r) => r.order_group_id === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("UPDATE sub_orders SET status = 'CONFIRMED'")) {
        for (const r of state.subOrders) if (r.order_group_id === params[0]) r.status = "CONFIRMED";
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE order_items SET stock_status")) {
        // Same guard as the real SQL: only RESERVED lines move.
        const rows = state.items.filter((i) => i.order_group_id === params[2] && i.stock_status === "RESERVED");
        for (const i of rows) i.stock_status = params[0];
        return { rows: rows.map(({ id, seller_id, sku, qty }) => ({ id, seller_id, sku, qty })), rowCount: rows.length };
      }
      if (sql.includes("UPDATE order_groups SET provider_intent_id")) {
        state.orders.get(params[1]).provider_intent_id = params[0];
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE order_groups SET status = 'CONFIRMED'")) {
        state.orders.get(params[0]).status = "CONFIRMED";
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE order_groups SET status = 'CANCELLED'")) {
        state.orders.get(params[0]).status = "CANCELLED";
        return { rowCount: 1 };
      }
      if (sql.includes("UPDATE order_groups SET status = $1")) {
        state.orders.get(params[1]).status = params[0];
        return { rowCount: 1 };
      }
      if (sql.includes("INSERT INTO outbox_events")) {
        state.outbox.push({ type: params[2], payload: JSON.parse(params[4]) });
        return { rowCount: 1 };
      }
      throw new Error(`fakeDb: unhandled SQL: ${sql}`);
    },
  };
  const tenantDb = {
    calls: [],
    async withTenantTransaction(tenantId, fn) {
      this.calls.push(tenantId);
      return fn(client);
    },
  };
  const ledger = {
    async postJournalEntry(_c, entry) {
      const debits = entry.lines.filter((l) => l.direction === "DEBIT").reduce((s, l) => s + l.amountMinor, 0);
      const credits = entry.lines.filter((l) => l.direction === "CREDIT").reduce((s, l) => s + l.amountMinor, 0);
      assert.equal(debits, credits, "journal must balance");
      state.journals.push(entry);
      return `jr_${state.journals.length}`;
    },
  };
  // Checkout reserved 2 x SKU-1 under the order line's id; 8 are left on sale.
  const hotpath = fakeHotpath();
  hotpath.set(TENANT, "seller-1:SKU-1", 8);
  hotpath.preReserve(TENANT, "item-1", "seller-1:SKU-1", 2);
  return { state, tenantDb, ledger, hotpath };
}

function makeService(opts) {
  const db = fakeDb(opts);
  const stripe = new StripePaymentAdapter({ secretKey: "sk_test_x", webhookSecret: WHSEC, client: { webhooks: realStripe.webhooks } });
  const registry = { getAdapter: () => stripe };
  const service = new SettlementService(db.tenantDb, new InventoryService(db.hotpath), db.ledger, registry);
  return { service, ...db };
}

function signed(event) {
  const payload = JSON.stringify(event);
  return { raw: Buffer.from(payload), headers: { "stripe-signature": realStripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC }) } };
}

const succeeded = (overrides = {}) => ({
  id: "evt_ok_1",
  object: "event",
  type: "payment_intent.succeeded",
  data: { object: { id: "pi_9", object: "payment_intent", amount: 2000, amount_received: 2000, currency: "usd", metadata: { tenant_id: TENANT, order_group_id: ORDER } } },
  ...overrides,
});

test("valid signed payment_intent.succeeded confirms the order, posts a balanced journal, stores the intent id", async () => {
  const { service, state, tenantDb } = makeService();
  const { raw, headers } = signed(succeeded());

  const res = await service.processProviderWebhook("stripe", raw, headers);

  assert.equal(res.status, "CONFIRMED");
  assert.equal(state.orders.get(ORDER).status, "CONFIRMED");
  assert.equal(state.orders.get(ORDER).provider_intent_id, "pi_9");
  assert.equal(state.journals.length, 1);
  assert.deepEqual(tenantDb.calls, [TENANT], "DB work runs in the tenant from verified metadata");
  assert.ok(state.outbox.some((e) => e.type === "platform.order.confirmed" || e.type.toLowerCase().includes("confirm")));
});

test("bad signature -> 400 and nothing is touched", async () => {
  const { service, state, tenantDb } = makeService();
  const { raw } = signed(succeeded());

  await assert.rejects(
    () => service.processProviderWebhook("stripe", raw, { "stripe-signature": "t=1,v1=deadbeef" }),
    (err) => err.getStatus?.() === 400,
  );
  assert.equal(state.orders.get(ORDER).status, "PENDING");
  assert.equal(tenantDb.calls.length, 0);
});

test("the same event delivered twice (stripe events resend) is applied once", async () => {
  const { service, state } = makeService();
  const { raw, headers } = signed(succeeded());

  const first = await service.processProviderWebhook("stripe", raw, headers);
  const second = await service.processProviderWebhook("stripe", raw, headers);

  assert.equal(first.status, "CONFIRMED");
  assert.equal(second.status, "DUPLICATE");
  assert.equal(state.journals.length, 1, "no double ledger posting");
});

test("event without tenant metadata (e.g. a `stripe trigger` test event) is ignored with 200", async () => {
  const { service, tenantDb } = makeService();
  const ev = succeeded();
  ev.data.object.metadata = {};
  const { raw, headers } = signed(ev);

  const res = await service.processProviderWebhook("stripe", raw, headers);
  assert.equal(res.status, "IGNORED");
  assert.equal(res.reason, "MISSING_TENANT_METADATA");
  assert.equal(tenantDb.calls.length, 0);
});

test("event whose order belongs to another tenant is ignored (no cross-tenant write)", async () => {
  const { service, state } = makeService();
  state.tenants.set(OTHER_TENANT, { id: OTHER_TENANT, slug: "dhakamart", currency: "BDT", payment_provider: "stripe", max_sellers_per_cart: 20 });
  const ev = succeeded({ id: "evt_cross" });
  ev.data.object.metadata = { tenant_id: OTHER_TENANT, order_group_id: ORDER };
  const { raw, headers } = signed(ev);

  const res = await service.processProviderWebhook("stripe", raw, headers);
  assert.equal(res.reason, "ORDER_NOT_FOUND");
  assert.equal(state.orders.get(ORDER).status, "PENDING");
});

test("amount mismatch is never auto-confirmed; it is flagged for finance review", async () => {
  const { service, state } = makeService({ total: 5000 });
  const { raw, headers } = signed(succeeded());

  const res = await service.processProviderWebhook("stripe", raw, headers);
  assert.equal(res.status, "AMOUNT_MISMATCH");
  assert.equal(state.orders.get(ORDER).status, "PENDING");
  assert.ok(state.outbox.some((e) => e.type === "PAYMENT_AMOUNT_MISMATCH"));
});

test("payment_failed marks a PENDING order FAILED but never cancels a CONFIRMED one", async () => {
  const pending = makeService();
  const failed = succeeded({ id: "evt_fail", type: "payment_intent.payment_failed" });
  const a = signed(failed);
  assert.equal((await pending.service.processProviderWebhook("stripe", a.raw, a.headers)).status, "FAILED");
  assert.equal(pending.state.orders.get(ORDER).status, "FAILED");

  const confirmed = makeService({ orderStatus: "CONFIRMED" });
  const b = signed(failed);
  const res = await confirmed.service.processProviderWebhook("stripe", b.raw, b.headers);
  assert.equal(res.status, "IGNORED");
  assert.equal(confirmed.state.orders.get(ORDER).status, "CONFIRMED");
});

test("full charge.refunded reverses the ledger; partial refund goes to review", async () => {
  const refundEvent = (refunded) => ({
    id: `evt_ref_${refunded}`, object: "event", type: "charge.refunded",
    data: { object: { id: "ch_1", object: "charge", amount: 2000, amount_refunded: refunded, currency: "usd", payment_intent: "pi_9", metadata: { tenant_id: TENANT, order_group_id: ORDER } } },
  });

  const full = makeService({ orderStatus: "CONFIRMED" });
  const f = signed(refundEvent(2000));
  assert.equal((await full.service.processProviderWebhook("stripe", f.raw, f.headers)).status, "REFUNDED");
  assert.equal(full.state.orders.get(ORDER).status, "CANCELLED");
  assert.equal(full.state.journals[0].referenceType, "REFUND_ISSUED");

  const partial = makeService({ orderStatus: "CONFIRMED" });
  const p = signed(refundEvent(500));
  assert.equal((await partial.service.processProviderWebhook("stripe", p.raw, p.headers)).status, "PARTIAL_REFUND_REVIEW");
  assert.equal(partial.state.journals.length, 0);
});

test("dev simulator confirms an order but is disabled in production", async () => {
  const { service, state } = makeService();
  const tenant = { id: TENANT, slug: "globalshop", currency: "USD", paymentProvider: "stripe", maxSellersPerCart: 20 };

  const res = await service.simulatePayment(tenant, { provider: "stripe", eventType: "payment.succeeded", orderGroupId: ORDER });
  assert.equal(res.status, "CONFIRMED");
  assert.equal(state.orders.get(ORDER).status, "CONFIRMED");

  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await assert.rejects(() => service.simulatePayment(tenant, { provider: "stripe", eventType: "x", orderGroupId: ORDER }));
  } finally {
    process.env.NODE_ENV = prev;
  }
});

test("confirmation books the seller's snapshotted commission rate and commits the stock", async () => {
  const { service, state, hotpath } = makeService({ total: 2000, commissionBps: 1500 }); // 15%
  const { raw, headers } = signed(succeeded());

  assert.equal((await service.processProviderWebhook("stripe", raw, headers)).status, "CONFIRMED");

  const credits = Object.fromEntries(
    state.journals[0].lines.filter((l) => l.direction === "CREDIT").map((l) => [l.accountCode, l.amountMinor]),
  );
  assert.deepEqual(credits, { "seller_payable:seller-1": 1700, platform_commission_revenue: 300 });
  assert.equal(state.subOrders[0].status, "CONFIRMED");
  assert.equal(state.items[0].stock_status, "COMMITTED");
  assert.equal(hotpath.get(TENANT, "seller-1:SKU-1"), 8, "a paid order keeps its stock");
  assert.deepEqual(hotpath.calls, [["commit", "item-1"]], "hotpath told the sale is final");
});

test("0% commission posts no zero-amount ledger line", async () => {
  const { service, state } = makeService({ total: 2000, commissionBps: 0 });
  const { raw, headers } = signed(succeeded());

  assert.equal((await service.processProviderWebhook("stripe", raw, headers)).status, "CONFIRMED");
  assert.ok(state.journals[0].lines.every((l) => l.amountMinor > 0));
  assert.ok(!state.journals[0].lines.some((l) => l.accountCode === "platform_commission_revenue"));
});

test("payment_failed gives the reserved stock back exactly once", async () => {
  const { service, state, hotpath } = makeService();
  const a = signed(succeeded({ id: "evt_fail_a", type: "payment_intent.payment_failed" }));
  const b = signed(succeeded({ id: "evt_fail_b", type: "payment_intent.payment_failed" }));

  assert.equal((await service.processProviderWebhook("stripe", a.raw, a.headers)).status, "FAILED");
  await service.processProviderWebhook("stripe", b.raw, b.headers); // a second, different failure event

  assert.equal(state.items[0].stock_status, "RELEASED");
  assert.equal(hotpath.get(TENANT, "seller-1:SKU-1"), 10, "both units back on sale");
  assert.deepEqual(hotpath.calls, [["release", "item-1"]], "released once");
});

test("full refund reverses the stored split, not today's rate", async () => {
  const { service, state } = makeService({ orderStatus: "CONFIRMED", total: 2000, commissionBps: 1500 });
  const ev = {
    id: "evt_ref_snap", object: "event", type: "charge.refunded",
    data: { object: { id: "ch_1", object: "charge", amount: 2000, amount_refunded: 2000, currency: "usd", payment_intent: "pi_9", metadata: { tenant_id: TENANT, order_group_id: ORDER } } },
  };
  const { raw, headers } = signed(ev);

  assert.equal((await service.processProviderWebhook("stripe", raw, headers)).status, "REFUNDED");
  const debits = Object.fromEntries(
    state.journals[0].lines.filter((l) => l.direction === "DEBIT").map((l) => [l.accountCode, l.amountMinor]),
  );
  assert.deepEqual(debits, { "seller_payable:seller-1": 1700, platform_commission_revenue: 300 });
});
