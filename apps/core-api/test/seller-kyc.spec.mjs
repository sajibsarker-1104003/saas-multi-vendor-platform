/**
 * Seller onboarding + KYC review against a real, migrated Postgres (migration 007), as app_user under RLS.
 * Everything runs inside one transaction that is rolled back: nothing is left in the database.
 * Skips when DATABASE_URL is not reachable or 007 is not applied.
 */
import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SellerKycService } from "../dist/modules/sellers/seller-kyc.service.js";

const A = { id: "018f45a0-9c12-7000-85f2-984e1b8c01aa", slug: "dhakamart" };
const B = { id: "018f45a0-9c12-7000-85f2-984e1b8c02bb", slug: "globalshop" };
const DATABASE_URL = process.env.DATABASE_URL || "postgresql://app_user:app_password@localhost:5432/marketplace";
const kycInput = { legalName: "Rahim Traders", businessType: "INDIVIDUAL", idType: "NID", idNumber: "1234 567 890", payoutAccountRef: "bkash:01700000000" };
const status = (code) => (e) => e.getStatus?.() === code;

describe("Seller KYC (real Postgres, rolled back)", () => {
  let pool, client, ready = false, kyc;

  before(async () => {
    pool = new pg.Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 2000 });
    try {
      const { rows } = await pool.query(`SELECT to_regclass('public.seller_kyc_submissions') IS NOT NULL AS ok`);
      ready = rows[0].ok;
    } catch { ready = false; }
  });
  after(async () => { await pool?.end(); });

  // One outer transaction per test; each service "transaction" is a savepoint inside it.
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
    kyc = new SellerKycService(tenantDb);
  });
  afterEach(async () => {
    if (!client) return;
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    client = undefined;
  });

  it("apply -> submit -> approve makes the store VERIFIED and sets its payout account", async (t) => {
    if (!ready) return t.skip("migration 007 not applied / no DB");
    const seller = await kyc.apply(A, "owner-1", "Rahim Store");
    assert.equal(seller.kyc_status, "PENDING");

    const sub = await kyc.submitKyc(A, "owner-1", kycInput);
    assert.equal(sub.status, "SUBMITTED");
    assert.equal(sub.id_number_last4, "7890");
    assert.equal(sub.id_number_hmac, undefined, "fingerprint never returned");

    const queue = await kyc.listForReview(A);
    assert.ok(queue.some((q) => q.id === sub.id));

    const r = await kyc.approve(A, "admin-1", sub.id);
    assert.equal(r.status, "APPROVED");
    const mine = await kyc.getMine(A, "owner-1");
    assert.equal(mine.seller.kyc_status, "VERIFIED");
    assert.equal(mine.seller.payout_account_ref, "bkash:01700000000");
    assert.equal(mine.submissions[0].reviewed_by, "admin-1");

    const { rows } = await client.query(`SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY created_at`, [seller.id]);
    assert.deepEqual(rows.map((x) => x.event_type), ["SELLER_KYC_SUBMITTED", "com.platform.seller.approved"]);
  });

  it("the full ID number is not stored anywhere", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-2", "Store 2");
    const sub = await kyc.submitKyc(A, "owner-2", kycInput);
    const { rows } = await client.query(`SELECT row_to_json(k)::text AS j FROM seller_kyc_submissions k WHERE id = $1`, [sub.id]);
    assert.ok(!rows[0].j.includes("1234567890"));
  });

  it("one store per login, one open submission, no re-KYC once verified", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-3", "Store 3");
    await assert.rejects(() => kyc.apply(A, "owner-3", "Store 3b"), status(409));
    const sub = await kyc.submitKyc(A, "owner-3", kycInput);
    await assert.rejects(() => kyc.submitKyc(A, "owner-3", kycInput), status(409));
    await kyc.approve(A, "admin-1", sub.id);
    await assert.rejects(() => kyc.submitKyc(A, "owner-3", kycInput), status(409));
    await assert.rejects(() => kyc.approve(A, "admin-1", sub.id), status(409), "decided once");
  });

  it("reject needs a reason; the store can fix it and submit again", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-4", "Store 4");
    const first = await kyc.submitKyc(A, "owner-4", kycInput);
    await assert.rejects(() => kyc.reject(A, "admin-1", first.id, ""), status(400));
    await kyc.reject(A, "admin-1", first.id, "NID photo is blurry");
    assert.equal((await kyc.getMine(A, "owner-4")).seller.kyc_status, "REJECTED");

    await kyc.submitKyc(A, "owner-4", { ...kycInput, idNumber: "1234567890123" });
    const mine = await kyc.getMine(A, "owner-4");
    assert.equal(mine.seller.kyc_status, "PENDING");
    assert.deepEqual(mine.submissions.map((s) => s.status), ["SUBMITTED", "REJECTED"]);
  });

  it("an applicant cannot approve their own store (service and database both refuse)", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-5", "Store 5");
    const sub = await kyc.submitKyc(A, "owner-5", kycInput);
    await assert.rejects(() => kyc.approve(A, "owner-5", sub.id), status(403));
    await assert.rejects(
      () => client.query(`UPDATE seller_kyc_submissions SET status='APPROVED', reviewed_by='owner-5', reviewed_at=NOW() WHERE id=$1`, [sub.id]),
      /check constraint/,
    );
  });

  it("the same ID behind two stores is flagged to the reviewer", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-6", "Store 6");
    await kyc.apply(A, "owner-7", "Store 7");
    await kyc.submitKyc(A, "owner-6", kycInput);
    const s7 = await kyc.submitKyc(A, "owner-7", { ...kycInput, idNumber: "1234-567-890" }); // same NID, typed differently
    const row = (await kyc.listForReview(A)).find((q) => q.id === s7.id);
    assert.equal(row.duplicate_id_sellers, 1);
  });

  it("another store's admin cannot see or decide this store's submissions", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-8", "Store 8");
    const sub = await kyc.submitKyc(A, "owner-8", kycInput);
    assert.ok(!(await kyc.listForReview(B)).some((q) => q.id === sub.id));
    await assert.rejects(() => kyc.approve(B, "admin-b", sub.id), status(404));
  });

  it("bad input is refused before touching the database", async (t) => {
    if (!ready) return t.skip("no DB");
    await kyc.apply(A, "owner-9", "Store 9");
    for (const bad of [
      { ...kycInput, idNumber: "12345" },
      { ...kycInput, idType: "DRIVING" },
      { ...kycInput, businessType: "NGO" },
      { ...kycInput, legalName: " " },
    ]) {
      await assert.rejects(() => kyc.submitKyc(A, "owner-9", bad), status(400));
    }
  });
});
