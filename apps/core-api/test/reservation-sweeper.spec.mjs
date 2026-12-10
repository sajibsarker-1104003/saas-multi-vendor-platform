import test from "node:test";
import assert from "node:assert/strict";
import { ReservationSweeperService } from "../dist/modules/settlement/reservation-sweeper.service.js";
import { InventoryService } from "../dist/modules/inventory/inventory.service.js";
import { fakeHotpath } from "./fake-hotpath.mjs";

const T1 = "018f45a0-9c12-7000-85f2-984e1b8c01aa";

function setup(orders) {
  const db = { orders, items: [], outbox: [] };
  const hotpath = fakeHotpath();
  for (const o of orders) {
    db.items.push({ id: `item-${o.id}`, order: o.id, seller_id: "s1", sku: `SKU-${o.id}`, qty: 2, stock_status: "RESERVED" });
    hotpath.set(T1, `s1:SKU-${o.id}`, 0); // all stock currently held by the reservation
    hotpath.preReserve(T1, `item-${o.id}`, `s1:SKU-${o.id}`, 2);
  }
  const client = {
    async query(sql, params = []) {
      if (sql.includes("SELECT id FROM order_groups")) {
        // Stand-in for the SQL filter: PENDING and older than the TTL.
        const rows = db.orders.filter((o) => o.tenant_id === params[0] && o.status === "PENDING" && o.ageMin > params[1]);
        return { rows: rows.map((o) => ({ id: o.id })), rowCount: rows.length };
      }
      if (sql.includes("UPDATE order_groups SET status = 'CANCELLED'")) {
        db.orders.find((o) => o.id === params[0]).status = "CANCELLED";
        return { rowCount: 1 };
      }
      if (sql.includes("INSERT INTO outbox_events")) { db.outbox.push(JSON.parse(params[4])); return { rowCount: 1 }; }
      if (sql.includes("UPDATE order_items SET stock_status")) {
        const rows = db.items.filter((i) => i.order === params[2] && i.stock_status === "RESERVED");
        for (const i of rows) i.stock_status = params[0];
        return { rows: rows.map((i) => ({ id: i.id, seller_id: i.seller_id, sku: i.sku, qty: i.qty })), rowCount: rows.length };
      }
      throw new Error(`unhandled SQL ${sql}`);
    },
  };
  const pool = { async query() { return { rows: [{ id: T1 }] }; } };
  const tenantDb = { async withTenantTransaction(_t, fn) { return fn(client); } };
  const sweeper = new ReservationSweeperService(pool, tenantDb, new InventoryService(hotpath));
  return { sweeper, db, hotpath };
}

test("expires only stale PENDING orders and gives their stock back", async () => {
  const { sweeper, db, hotpath } = setup([
    { id: "old", tenant_id: T1, status: "PENDING", ageMin: 45 },
    { id: "fresh", tenant_id: T1, status: "PENDING", ageMin: 5 },
    { id: "paid", tenant_id: T1, status: "CONFIRMED", ageMin: 90 },
  ]);

  const res = await sweeper.sweepAllTenants();

  assert.deepEqual(res.orderGroupIds, ["old"]);
  assert.deepEqual(db.orders.map((o) => o.status), ["CANCELLED", "PENDING", "CONFIRMED"]);
  assert.equal(hotpath.get(T1, "s1:SKU-old"), 2, "expired order's stock is back");
  assert.equal(hotpath.get(T1, "s1:SKU-fresh"), 0, "fresh order still holds its stock");
  assert.equal(db.outbox[0].reason, "RESERVATION_EXPIRED");
});

test("running the sweeper again changes nothing", async () => {
  const { sweeper, hotpath } = setup([{ id: "old", tenant_id: T1, status: "PENDING", ageMin: 45 }]);
  await sweeper.sweepAllTenants();
  const second = await sweeper.sweepAllTenants();
  assert.equal(second.expiredCount, 0);
  assert.equal(hotpath.calls.filter(([op]) => op === "release").length, 1, "stock released once");
});

test("TTL comes from PENDING_ORDER_TTL_MINUTES, default 30", () => {
  const { sweeper } = setup([]);
  const prev = process.env.PENDING_ORDER_TTL_MINUTES;
  delete process.env.PENDING_ORDER_TTL_MINUTES;
  assert.equal(sweeper.ttlMinutes, 30);
  process.env.PENDING_ORDER_TTL_MINUTES = "1";
  assert.equal(sweeper.ttlMinutes, 1);
  if (prev === undefined) delete process.env.PENDING_ORDER_TTL_MINUTES; else process.env.PENDING_ORDER_TTL_MINUTES = prev;
});
