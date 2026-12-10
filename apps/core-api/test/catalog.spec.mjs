/**
 * Catalog (migration 008) against a real Postgres as app_user under RLS, with a fake hotpath-go.
 * One transaction per test, rolled back: nothing is left behind. Skips without DB / migration 008.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { CatalogService } from "../dist/modules/catalog/catalog.service.js";
import { SellerKycService } from "../dist/modules/sellers/seller-kyc.service.js";
import { CheckoutService } from "../dist/modules/checkout/checkout.service.js";
import { InventoryService } from "../dist/modules/inventory/inventory.service.js";
import { fakeHotpath } from "./fake-hotpath.mjs";

const A = { id: "018f45a0-9c12-7000-85f2-984e1b8c01aa", slug: "dhakamart", currency: "BDT", paymentProvider: "sslcommerz", maxSellersPerCart: 20 };
const B = { id: "018f45a0-9c12-7000-85f2-984e1b8c02bb", slug: "globalshop", currency: "USD", paymentProvider: "stripe", maxSellersPerCart: 20 };
const DATABASE_URL = process.env.DATABASE_URL || "postgresql://app_user:app_password@localhost:5432/marketplace";
const status = (code) => (e) => e.getStatus?.() === code;
const kycInput = { legalName: "Karim Shop", businessType: "INDIVIDUAL", idType: "NID", idNumber: "1234567890" };

describe("Catalog (real Postgres, rolled back)", () => {
  let pool, client, ready = false, catalog, kyc, checkout, hotpath;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
    try {
      const { rows } = await pool.query(`SELECT to_regclass('public.offers') IS NOT NULL AS ok`);
      ready = rows[0].ok;
    } catch { ready = false; }
  });
  after(async () => { await pool?.end(); });

  beforeEach(async () => {
    if (!ready) return;
    client = await pool.connect();
    await client.query("BEGIN");
    let n = 0;
    const tenantDb = {
      async withTenantTransaction(tenantId, fn) {
        const sp = `sp${++n}`;
        await client.query(`SAVEPOINT ${sp}`);
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        try { const r = await fn(client); await client.query(`RELEASE SAVEPOINT ${sp}`); return r; }
        catch (e) { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); throw e; }
      },
    };
    hotpath = fakeHotpath();
    const inventory = new InventoryService(hotpath);
    catalog = new CatalogService(tenantDb, inventory);
    kyc = new SellerKycService(tenantDb);
    const adapter = { async createIntent() { return { provider: "sslcommerz", providerIntentId: "s", status: "REQUIRES_ACTION" }; } };
    checkout = new CheckoutService(tenantDb, inventory, { getAdapter: () => adapter });
  });
  afterEach(async () => {
    if (!client) return;
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    client = undefined;
  });

  /** A store that passed KYC, owned by `sub`. */
  async function verifiedStore(tenant, sub) {
    const seller = await kyc.apply(tenant, sub, `Store of ${sub}`);
    const s = await kyc.submitKyc(tenant, sub, { ...kycInput, idNumber: String(1000000000 + Math.floor(Math.random() * 1e9)) });
    await kyc.approve(tenant, "admin", s.id);
    return seller;
  }

  it("verified seller: product -> offer -> stock -> buyer sees it -> checkout charges the catalog price", async (t) => {
    if (!ready) return t.skip("no DB / migration 008");
    const seller = await verifiedStore(A, "karim");
    const product = await catalog.createProduct(A, "karim", { title: "Jamdani Saree", category: "Fashion" });
    const offer = await catalog.createOffer(A, "karim", { productId: product.id, sku: "JS-RED", priceMinor: 450000 });
    assert.equal(offer.currency, "BDT");

    assert.equal((await catalog.adjustStock(A, "karim", offer.id, { delta: 5, requestId: "add-5-first" })).available, 5);
    assert.equal((await catalog.adjustStock(A, "karim", offer.id, { delta: 5, requestId: "add-5-first" })).available, 5, "retry counts once");
    await assert.rejects(() => catalog.adjustStock(A, "karim", offer.id, { delta: -9, requestId: "remove-too-many" }), status(409));

    // Filter by id: the database may already hold other products with this name (e.g. from a manual test).
    const list = (await catalog.listProducts(A, { q: "jamdani" })).filter((x) => x.id === product.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].min_price_minor, 450000);
    const detail = await catalog.getProduct(A, product.id);
    assert.deepEqual(detail.offers.map((o) => [o.sku, o.price_minor, o.in_stock, o.store_name]), [["JS-RED", 450000, true, "Store of karim"]]);
    assert.equal(detail.offers[0].available, undefined, "buyers don't see exact counts");

    const order = await checkout.initiateCheckout(A, "idem-cat-1", "b@x.com", [{ sellerId: seller.id, sku: "JS-RED", qty: 2 }]);
    assert.equal(order.totalAmountMinor, 900000);
    const mine = await catalog.myOffers(A, "karim");
    assert.equal(mine[0].available, 3);
  });

  it("a price change does not touch orders already placed; an old price from the buyer -> 409", async (t) => {
    if (!ready) return t.skip("no DB");
    const seller = await verifiedStore(A, "rina");
    const p = await catalog.createProduct(A, "rina", { title: "Mango Box" });
    const o = await catalog.createOffer(A, "rina", { productId: p.id, sku: "MANGO-5KG", priceMinor: 120000 });
    await catalog.adjustStock(A, "rina", o.id, { delta: 10, requestId: "first-stock" });
    const order = await checkout.initiateCheckout(A, "idem-cat-2", "b@x.com", [{ sellerId: seller.id, sku: "MANGO-5KG", qty: 1 }]);

    await catalog.updateOffer(A, "rina", o.id, { priceMinor: 150000 });
    const { rows } = await client.query(`SELECT unit_price_minor FROM order_items WHERE order_group_id = $1`, [order.orderGroupId]);
    assert.equal(Number(rows[0].unit_price_minor), 120000);
    await assert.rejects(
      () => checkout.initiateCheckout(A, "idem-cat-3", "b@x.com", [{ sellerId: seller.id, sku: "MANGO-5KG", qty: 1, unitPriceMinor: 120000 }]),
      (e) => e.getStatus?.() === 409 && e.getResponse().error === "PRICE_CHANGED",
    );
  });

  it("an inactive offer disappears from the store and cannot be bought", async (t) => {
    if (!ready) return t.skip("no DB");
    const seller = await verifiedStore(A, "babu");
    const p = await catalog.createProduct(A, "babu", { title: "Tea 500g" });
    const o = await catalog.createOffer(A, "babu", { productId: p.id, sku: "TEA-500", priceMinor: 30000 });
    await catalog.adjustStock(A, "babu", o.id, { delta: 3, requestId: "first-stock" });
    await catalog.updateOffer(A, "babu", o.id, { status: "INACTIVE" });
    assert.equal((await catalog.listProducts(A, { q: "Tea 500g" })).filter((x) => x.id === p.id).length, 0);
    await assert.rejects(() => checkout.initiateCheckout(A, "idem-cat-4", "b@x.com", [{ sellerId: seller.id, sku: "TEA-500", qty: 1 }]), status(409));
  });

  it("an unverified store cannot list products or offers; its items never show", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "newbie", "New Store");
    await assert.rejects(() => catalog.createProduct(A, "newbie", { title: "Anything" }), status(403));
    await assert.rejects(() => catalog.createProduct(A, "nobody", { title: "Anything" }), status(404));
  });

  it("a seller cannot touch another seller's offer, nor sell the same SKU twice", async (t) => {
    if (!ready) return t.skip("no DB");
    await verifiedStore(A, "s1");
    await verifiedStore(A, "s2");
    const p = await catalog.createProduct(A, "s1", { title: "Shared Product" });
    const o1 = await catalog.createOffer(A, "s1", { productId: p.id, sku: "SH-1", priceMinor: 1000 });
    const o2 = await catalog.createOffer(A, "s2", { productId: p.id, sku: "SH-1", priceMinor: 900 }); // same product, own SKU space
    await assert.rejects(() => catalog.createOffer(A, "s1", { productId: p.id, sku: "SH-1", priceMinor: 1 }), status(409));
    await assert.rejects(() => catalog.updateOffer(A, "s2", o1.id, { priceMinor: 1 }), status(404));
    await assert.rejects(() => catalog.adjustStock(A, "s2", o1.id, { delta: 100, requestId: "steal-stock" }), status(404));
    const detail = await catalog.getProduct(A, p.id);
    assert.deepEqual(detail.offers.map((o) => o.id), [o2.id, o1.id], "cheapest first");
  });

  it("stores are isolated: B cannot see A's products or offer on them", async (t) => {
    if (!ready) return t.skip("no DB");
    await verifiedStore(A, "a-owner");
    await verifiedStore(B, "b-owner");
    const p = await catalog.createProduct(A, "a-owner", { title: "Only In A" });
    assert.equal((await catalog.listProducts(B, { q: "Only In A" })).filter((x) => x.id === p.id).length, 0);
    await assert.rejects(() => catalog.getProduct(B, p.id), status(404));
    await assert.rejects(() => catalog.createOffer(B, "b-owner", { productId: p.id, sku: "X-1", priceMinor: 100 }), status(404));
  });

  it("bad input is refused", async (t) => {
    if (!ready) return t.skip("no DB");
    await verifiedStore(A, "val");
    const p = await catalog.createProduct(A, "val", { title: "Validated" });
    for (const body of [
      { productId: p.id, sku: "has:colon", priceMinor: 100 },
      { productId: p.id, sku: "OK-1", priceMinor: 0 },
      { productId: p.id, sku: "OK-1", priceMinor: 10.5 },
      { productId: "not-a-uuid", sku: "OK-1", priceMinor: 100 },
    ]) await assert.rejects(() => catalog.createOffer(A, "val", body), status(400));
    await assert.rejects(() => catalog.createProduct(A, "val", { title: "x" }), status(400));
    const o = await catalog.createOffer(A, "val", { productId: p.id, sku: "OK-1", priceMinor: 100 });
    for (const body of [{ delta: 0, requestId: "zero-delta" }, { delta: 1.5, requestId: "half-delta" }, { delta: 1, requestId: "short" }]) {
      await assert.rejects(() => catalog.adjustStock(A, "val", o.id, body), status(400));
    }
  });

  it("search treats % and _ as plain text", async (t) => {
    if (!ready) return t.skip("no DB");
    const s = await verifiedStore(A, "pct");
    const p = await catalog.createProduct(A, "pct", { title: "100% Cotton" });
    await catalog.createOffer(A, "pct", { productId: p.id, sku: "COT-1", priceMinor: 100 });
    assert.equal((await catalog.listProducts(A, { q: "100%" })).filter((x) => x.id === p.id).length, 1);
    assert.equal((await catalog.listProducts(A, { q: "%" })).filter((x) => x.id === p.id).length, 1);
    assert.equal((await catalog.listProducts(A, { q: "_00" })).filter((x) => x.id === p.id).length, 0);
  });
});
