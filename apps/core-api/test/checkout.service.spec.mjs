import test from "node:test";
import assert from "node:assert/strict";
import { CheckoutService, splitCommission } from "../dist/modules/checkout/checkout.service.js";
import { InventoryService } from "../dist/modules/inventory/inventory.service.js";
import { fakeHotpath } from "./fake-hotpath.mjs";

const TENANT = { id: "018f45a0-9c12-7000-85f2-984e1b8c01aa", slug: "dhakamart", currency: "BDT", paymentProvider: "sslcommerz", maxSellersPerCart: 20 };
const SELLER_A = "018f45a0-9c12-7000-85f2-984e1b8c9999";
const SELLER_B = "018f45a0-9c12-7000-85f2-984e1b8c8888";

/** Fake hotpath-go (same rules as the Lua scripts) and a fake DB that records rows. */
/** The catalog: SKU -> price. Every seller in `sellers` offers every SKU here. */
const PRICES = { "SKU-1": 1000, "SKU-2": 3333 };

function setup({ sellers = { [SELLER_A]: 1000, [SELLER_B]: 1500 }, unverified = [], inactive = [], prices = PRICES, intentFails = false, hotpathDown = false } = {}) {
  const hotpath = fakeHotpath({ down: hotpathDown });
  const db = { orders: [], subOrders: [], items: [], outbox: [] };
  const client = {
    async query(sql, params = []) {
      if (sql.includes("FROM offers o")) {
        db.priceReads = (db.priceReads ?? 0) + 1;
        const rows = params[1]
          .map((seller_id, i) => ({ seller_id, sku: params[2][i] }))
          .filter((r) => r.seller_id in sellers && r.sku in prices)
          .map((r) => ({
            ...r,
            price_minor: String(prices[r.sku]), // pg returns BIGINT as a string
            currency: "BDT",
            offer_status: inactive.includes(r.sku) ? "INACTIVE" : "ACTIVE",
            product_status: "ACTIVE",
            kyc_status: unverified.includes(r.seller_id) ? "PENDING" : "VERIFIED",
            commission_bps: sellers[r.seller_id],
          }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("INSERT INTO order_groups")) { db.orders.push({ id: params[0], status: "PENDING", total: params[4] }); return { rowCount: 1 }; }
      if (sql.includes("INSERT INTO sub_orders")) {
        db.subOrders.push({ id: params[0], seller_id: params[3], subtotal: params[4], bps: params[5], commission: params[6], net: params[7] });
        return { rowCount: 1 };
      }
      if (sql.includes("INSERT INTO order_items")) {
        db.items.push({ id: params[0], sub_order_id: params[3], seller_id: params[4], sku: params[5], qty: params[6], stock_status: "RESERVED" });
        return { rowCount: 1 };
      }
      if (sql.includes("INSERT INTO outbox_events")) { db.outbox.push(params[2]); return { rowCount: 1 }; }
      if (sql.includes("UPDATE order_groups SET status = 'FAILED'")) {
        const o = db.orders.find((x) => x.id === params[0] && x.status === "PENDING");
        if (o) o.status = "FAILED";
        return { rowCount: o ? 1 : 0 };
      }
      if (sql.includes("UPDATE order_items SET stock_status")) {
        const rows = db.items.filter((i) => i.stock_status === "RESERVED");
        for (const i of rows) i.stock_status = params[0];
        return { rows: rows.map((i) => ({ id: i.id, seller_id: i.seller_id, sku: i.sku, qty: i.qty })), rowCount: rows.length };
      }
      if (sql.includes("UPDATE order_groups SET provider_intent_id")) return { rowCount: 1 };
      throw new Error(`fake db: unhandled SQL ${sql}`);
    },
  };
  // Like a real transaction: if fn throws, nothing it wrote is kept.
  const tenantDb = {
    async withTenantTransaction(_t, fn) {
      const snapshot = JSON.stringify(db);
      try { return await fn(client); } catch (err) { Object.assign(db, JSON.parse(snapshot)); throw err; }
    },
  };
  const adapter = {
    async createIntent() {
      if (intentFails) throw new Error("gateway down");
      return { provider: "sslcommerz", providerIntentId: "sess_1", status: "REQUIRES_ACTION", redirectUrl: "https://x" };
    },
  };
  const service = new CheckoutService(tenantDb, new InventoryService(hotpath), { getAdapter: () => adapter });
  // Tiny adapter so the tests below read like before: stock.set(key(seller, sku), n) / stock.get(...)
  const key = (seller, sku) => `${seller}:${sku}`;
  const stock = { set: (k, n) => hotpath.set(TENANT.id, k, n), get: (k) => hotpath.get(TENANT.id, k) };
  return { service, db, stock, key, hotpath };
}

const items = [
  { sellerId: SELLER_A, sku: "SKU-1", qty: 2, unitPriceMinor: 1000 },
  { sellerId: SELLER_B, sku: "SKU-2", qty: 1, unitPriceMinor: 3333 },
];

test("splitCommission floors the platform's cut and gives the remainder to the seller", () => {
  assert.deepEqual(splitCommission(3333, 1500), { commissionMinor: 499, sellerNetMinor: 2834 });
  assert.deepEqual(splitCommission(1000, 0), { commissionMinor: 0, sellerNetMinor: 1000 });
});

test("checkout snapshots each seller's own commission rate and records order items", async () => {
  const { service, db, stock, key } = setup();
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 10);

  const res = await service.initiateCheckout(TENANT, "idem-1", "b@x.com", items);

  assert.equal(res.totalAmountMinor, 5333);
  const a = db.subOrders.find((s) => s.seller_id === SELLER_A);
  const b = db.subOrders.find((s) => s.seller_id === SELLER_B);
  assert.deepEqual([a.bps, a.commission, a.net], [1000, 200, 1800]);
  assert.deepEqual([b.bps, b.commission, b.net], [1500, 499, 2834]);
  assert.equal(db.items.length, 2);
  assert.ok(db.items.every((i) => i.stock_status === "RESERVED"));
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 8);
});

test("payment provider failure -> 502, order FAILED, reserved stock given back", async () => {
  const { service, db, stock, key } = setup({ intentFails: true });
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 10);

  await assert.rejects(() => service.initiateCheckout(TENANT, "idem-2", "b@x.com", items), (e) => e.getStatus?.() === 502);

  assert.equal(db.orders[0].status, "FAILED");
  assert.ok(db.items.every((i) => i.stock_status === "RELEASED"));
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
  assert.equal(stock.get(key(SELLER_B, "SKU-2")), 10);
  assert.ok(db.outbox.includes("ORDER_CANCELLED"));
});

test("unknown seller -> 400, nothing saved, no stock touched", async () => {
  const { service, db, stock, key } = setup({ sellers: { [SELLER_A]: 1000 } });
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 10);

  await assert.rejects(() => service.initiateCheckout(TENANT, "idem-3", "b@x.com", items), (e) => e.getStatus?.() === 400);

  assert.equal(db.orders.length, 0);
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
  assert.equal(stock.get(key(SELLER_B, "SKU-2")), 10);
});

test("bad quantities are rejected before any stock is touched", async () => {
  const { service, stock, key } = setup();
  stock.set(key(SELLER_A, "SKU-1"), 10);

  for (const qty of [0, -1, 1.5]) {
    await assert.rejects(
      () => service.initiateCheckout(TENANT, "idem-4", "b@x.com", [{ sellerId: SELLER_A, sku: "SKU-1", qty, unitPriceMinor: 100 }]),
      (e) => e.getStatus?.() === 400,
    );
  }
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
});

test("each order line's id is its hotpath reservation id", async () => {
  const { service, db, stock, key, hotpath } = setup();
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 10);

  await service.initiateCheckout(TENANT, "idem-5", "b@x.com", items);

  const reserved = hotpath.calls.filter(([op]) => op === "reserve").map(([, id]) => id);
  assert.deepEqual(reserved, db.items.map((i) => i.id));
});

test("stock service down -> 503, nothing saved", async () => {
  const { service, db } = setup({ hotpathDown: true });
  await assert.rejects(() => service.initiateCheckout(TENANT, "idem-6", "b@x.com", items), (e) => e.getStatus?.() === 503);
  assert.equal(db.orders.length, 0);
});

test("second line out of stock -> 409 and the first line's reservation is given back", async () => {
  const { service, stock, key } = setup();
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 0);
  await assert.rejects(() => service.initiateCheckout(TENANT, "idem-7", "b@x.com", items), (e) => e.getStatus?.() === 409);
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
});

test("a seller whose KYC is not verified cannot sell: 409, nothing saved, stock given back", async () => {
  const { service, db, stock, key } = setup({ unverified: [SELLER_B] });
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 10);
  await assert.rejects(() => service.initiateCheckout(TENANT, "idem-8", "b@x.com", items), (e) => e.getStatus?.() === 409);
  assert.equal(db.orders.length, 0);
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
  assert.equal(stock.get(key(SELLER_B, "SKU-2")), 10);
});

test("the price charged comes from the catalog, not from the buyer", async () => {
  const { service, db, stock, key } = setup();
  stock.set(key(SELLER_A, "SKU-1"), 10);
  // The buyer sends no price at all: still charged the catalog price.
  const r = await service.initiateCheckout(TENANT, "idem-9", "b@x.com", [{ sellerId: SELLER_A, sku: "SKU-1", qty: 3 }]);
  assert.equal(r.totalAmountMinor, 3000);
  assert.equal(db.orders[0].total, 3000);
});

test("a buyer-sent price that differs -> 409 PRICE_CHANGED, before any stock is taken", async () => {
  const { service, db, stock, key } = setup();
  stock.set(key(SELLER_A, "SKU-1"), 10);
  await assert.rejects(
    () => service.initiateCheckout(TENANT, "idem-10", "b@x.com", [{ sellerId: SELLER_A, sku: "SKU-1", qty: 1, unitPriceMinor: 1 }]),
    (e) => e.getStatus?.() === 409 && e.getResponse().error === "PRICE_CHANGED" && e.getResponse().unitPriceMinor === 1000,
  );
  assert.equal(db.orders.length, 0);
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
});

test("an inactive offer or an unknown SKU cannot be bought", async () => {
  const { service, stock, key } = setup({ inactive: ["SKU-2"] });
  stock.set(key(SELLER_A, "SKU-1"), 10);
  stock.set(key(SELLER_B, "SKU-2"), 10);
  await assert.rejects(() => service.initiateCheckout(TENANT, "idem-11", "b@x.com", items), (e) => e.getStatus?.() === 409);
  await assert.rejects(
    () => service.initiateCheckout(TENANT, "idem-12", "b@x.com", [{ sellerId: SELLER_A, sku: "NOPE", qty: 1 }]),
    (e) => e.getStatus?.() === 400,
  );
  assert.equal(stock.get(key(SELLER_A, "SKU-1")), 10);
});
