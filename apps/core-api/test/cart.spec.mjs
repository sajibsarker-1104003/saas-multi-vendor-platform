/**
 * Carts (migration 009) against a real Postgres as app_user under RLS, fake hotpath-go and payment.
 * One transaction per test, rolled back. Skips without DB / migration 009.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { CartService } from "../dist/modules/cart/cart.service.js";
import { CatalogService } from "../dist/modules/catalog/catalog.service.js";
import { SellerKycService } from "../dist/modules/sellers/seller-kyc.service.js";
import { CheckoutService } from "../dist/modules/checkout/checkout.service.js";
import { InventoryService } from "../dist/modules/inventory/inventory.service.js";
import { fakeHotpath } from "./fake-hotpath.mjs";

const A = { id: "018f45a0-9c12-7000-85f2-984e1b8c01aa", slug: "dhakamart", currency: "BDT", paymentProvider: "sslcommerz", maxSellersPerCart: 20 };
const B = { id: "018f45a0-9c12-7000-85f2-984e1b8c02bb", slug: "globalshop", currency: "USD", paymentProvider: "stripe", maxSellersPerCart: 20 };
const DATABASE_URL = process.env.DATABASE_URL || "postgresql://app_user:app_password@localhost:5432/marketplace";
const status = (code) => (e) => e.getStatus?.() === code;
let keyN = 0;
const idem = () => `cart-test-${Date.now()}-${++keyN}`;

describe("Cart (real Postgres, rolled back)", () => {
  let pool, client, ready = false, carts, catalog, kyc;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
    try {
      const { rows } = await pool.query(`SELECT to_regclass('public.cart_items') IS NOT NULL AS ok`);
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
    const inventory = new InventoryService(fakeHotpath());
    const adapter = { async createIntent() { return { provider: "sslcommerz", providerIntentId: "s", status: "REQUIRES_ACTION" }; } };
    const checkout = new CheckoutService(tenantDb, inventory, { getAdapter: () => adapter });
    catalog = new CatalogService(tenantDb, inventory);
    kyc = new SellerKycService(tenantDb);
    carts = new CartService(tenantDb, inventory, checkout);
  });
  afterEach(async () => {
    if (!client) return;
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    client = undefined;
  });

  /** A verified store selling `sku` at `price` with `stock` units. */
  async function offer(tenant, sub, sku, price, stock) {
    const seller = await kyc.apply(tenant, sub, `Store ${sub}`);
    const s = await kyc.submitKyc(tenant, sub, { legalName: "Owner", businessType: "INDIVIDUAL", idType: "NID", idNumber: String(1000000000 + Math.floor(Math.random() * 1e9)) });
    await kyc.approve(tenant, "admin", s.id);
    const p = await catalog.createProduct(tenant, sub, { title: `Product ${sku}` });
    const o = await catalog.createOffer(tenant, sub, { productId: p.id, sku, priceMinor: price });
    if (stock) await catalog.adjustStock(tenant, sub, o.id, { delta: stock, requestId: `stock-${sku}-init` });
    return { sellerId: seller.id, sku, offerId: o.id, sub };
  }

  it("guest: first add returns a token; only that token sees the cart", async (t) => {
    if (!ready) return t.skip("no DB / migration 009");
    const x = await offer(A, "g1", "TEA-1", 30000, 10);
    const r = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 2 });
    assert.ok(r.cartToken && r.cartToken.length >= 40);
    assert.equal(r.subtotalMinor, 60000);
    assert.equal(r.canCheckout, true);

    const again = await carts.setItem(A, { guestToken: r.cartToken }, { sellerId: x.sellerId, sku: x.sku, qty: 3 });
    assert.equal(again.cartToken, undefined, "token is only given once");
    assert.equal(again.cartId, r.cartId);
    assert.equal(again.lines[0].qty, 3);

    assert.equal((await carts.view(A, {})).cartId, null);
    assert.equal((await carts.view(A, { guestToken: "wrong-token" })).cartId, null);
    assert.equal((await carts.view(B, { guestToken: r.cartToken })).cartId, null, "another store never sees it");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [A.id]); // RLS: read as store A
    const { rows } = await client.query(`SELECT guest_token_hash FROM carts WHERE id = $1`, [r.cartId]);
    assert.notEqual(rows[0].guest_token_hash, r.cartToken, "raw token not stored");
  });

  it("qty 0 removes a line; bad qty, unknown or inactive items are refused", async (t) => {
    if (!ready) return t.skip("no DB");
    const x = await offer(A, "g2", "RICE-5", 50000, 10);
    const { cartToken } = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 1 });
    const who = { guestToken: cartToken };
    for (const qty of [-1, 100, 1.5]) await assert.rejects(() => carts.setItem(A, who, { sellerId: x.sellerId, sku: x.sku, qty }), status(400));
    await assert.rejects(() => carts.setItem(A, who, { sellerId: x.sellerId, sku: "NOPE", qty: 1 }), status(404));
    const removed = await carts.setItem(A, who, { sellerId: x.sellerId, sku: x.sku, qty: 0 });
    assert.equal(removed.lines.length, 0);
    await catalog.updateOffer(A, "g2", x.offerId, { status: "INACTIVE" });
    await assert.rejects(() => carts.setItem(A, who, { sellerId: x.sellerId, sku: x.sku, qty: 1 }), status(409));
  });

  it("price went up: cart says so, checkout refuses until the buyer accepts, then charges the new price", async (t) => {
    if (!ready) return t.skip("no DB");
    const x = await offer(A, "g3", "OIL-1L", 20000, 10);
    const { cartToken } = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 2 });
    const who = { guestToken: cartToken };
    await catalog.updateOffer(A, "g3", x.offerId, { priceMinor: 25000 });

    const v = await carts.view(A, who);
    assert.deepEqual(v.lines[0].problems, ["PRICE_CHANGED"]);
    assert.equal(v.lines[0].seenPriceMinor, 20000);
    assert.equal(v.canCheckout, false);

    await assert.rejects(() => carts.checkoutCart(A, who, "b@x.com", idem()), (e) => e.getStatus?.() === 409 && e.getResponse().error === "PRICE_CHANGED");
    assert.equal((await carts.view(A, who)).status, "ACTIVE", "a failed checkout unlocks the cart");

    assert.equal((await carts.acceptPrices(A, who)).canCheckout, true);
    const order = await carts.checkoutCart(A, who, "b@x.com", idem());
    assert.equal(order.totalAmountMinor, 50000);
    const { rows } = await client.query(`SELECT status, order_group_id FROM carts WHERE id = $1`, [order.cartId]);
    assert.deepEqual(rows[0], { status: "CHECKED_OUT", order_group_id: order.orderGroupId });
    assert.equal((await carts.view(A, who)).cartId, null, "a checked-out cart is gone; the next add starts a new one");
  });

  it("not enough stock is shown, and checkout refuses without locking the cart forever", async (t) => {
    if (!ready) return t.skip("no DB");
    const x = await offer(A, "g4", "EGG-12", 15000, 1);
    const { cartToken } = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 3 });
    const who = { guestToken: cartToken };
    const v = await carts.view(A, who);
    assert.deepEqual(v.lines[0].problems, ["NOT_ENOUGH_STOCK"]);
    assert.equal(v.lines[0].maxQtyAvailable, 1);
    await assert.rejects(() => carts.checkoutCart(A, who, "b@x.com", idem()), status(409));
    const fixed = await carts.setItem(A, who, { sellerId: x.sellerId, sku: x.sku, qty: 1 });
    assert.equal(fixed.canCheckout, true);
    await carts.checkoutCart(A, who, "b@x.com", idem());
  });

  it("a cart being checked out cannot be checked out again (two tabs); a stuck lock expires", async (t) => {
    if (!ready) return t.skip("no DB");
    const x = await offer(A, "g5", "SALT-1", 4000, 10);
    const r = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 1 });
    const who = { guestToken: r.cartToken };
    await client.query(`UPDATE carts SET status = 'CHECKING_OUT', checkout_started_at = NOW() WHERE id = $1`, [r.cartId]);
    await assert.rejects(() => carts.checkoutCart(A, who, "b@x.com", idem()), status(409));
    await assert.rejects(() => carts.setItem(A, who, { sellerId: x.sellerId, sku: x.sku, qty: 2 }), status(409));
    await client.query(`UPDATE carts SET checkout_started_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [r.cartId]);
    const order = await carts.checkoutCart(A, who, "b@x.com", idem());
    assert.equal(order.totalAmountMinor, 4000);
  });

  it("logged in: one cart per buyer; login merges the guest cart (quantities add up)", async (t) => {
    if (!ready) return t.skip("no DB");
    const x = await offer(A, "g6", "SOAP-1", 5000, 50);
    const y = await offer(A, "g7", "PASTE-1", 9000, 50);
    const buyer = { ownerSub: "buyer-1" };
    const mine = await carts.setItem(A, buyer, { sellerId: x.sellerId, sku: x.sku, qty: 2 });
    assert.equal(mine.cartToken, undefined, "buyers need no token");
    assert.equal((await carts.view(A, buyer)).cartId, mine.cartId);

    const guest = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 3 });
    await carts.setItem(A, { guestToken: guest.cartToken }, { sellerId: y.sellerId, sku: y.sku, qty: 1 });
    const merged = await carts.mergeGuestCart(A, "buyer-1", guest.cartToken);
    assert.equal(merged.cartId, mine.cartId);
    assert.deepEqual(merged.lines.map((l) => [l.sku, l.qty]), [["SOAP-1", 5], ["PASTE-1", 1]]);
    assert.equal((await carts.view(A, { guestToken: guest.cartToken })).cartId, null, "guest cart is used up");
    await assert.rejects(() => carts.mergeGuestCart(A, "buyer-1", undefined), status(400));
  });

  it("checkout needs an email and a non-empty cart; a reused Idempotency-Key -> 409, not 500", async (t) => {
    if (!ready) return t.skip("no DB");
    const x = await offer(A, "g8", "MILK-1", 9000, 10);
    const r = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 1 });
    const who = { guestToken: r.cartToken };
    await assert.rejects(() => carts.checkoutCart(A, who, "not-an-email", idem()), status(400));
    const key = idem();
    await carts.checkoutCart(A, who, "b@x.com", key);
    const r2 = await carts.setItem(A, {}, { sellerId: x.sellerId, sku: x.sku, qty: 1 });
    await assert.rejects(() => carts.checkoutCart(A, { guestToken: r2.cartToken }, "b@x.com", key), status(409));
    assert.equal((await carts.view(A, { guestToken: r2.cartToken })).status, "ACTIVE");
    const r3 = await carts.setItem(A, { guestToken: r2.cartToken }, { sellerId: x.sellerId, sku: x.sku, qty: 0 });
    await assert.rejects(() => carts.checkoutCart(A, { guestToken: r2.cartToken }, "b@x.com", idem()), status(400));
    assert.equal(r3.lines.length, 0);
  });
});
