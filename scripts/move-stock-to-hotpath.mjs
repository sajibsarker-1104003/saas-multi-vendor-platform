#!/usr/bin/env node
/**
 * One-time move: core-api's old Redis stock keys -> hotpath-go's keys.
 *
 *   old: stock:<tenant>:<sellerId>:<sku>            (core-api's own Lua, before hotpath was the source)
 *   new: hotpath:stock:<tenant>:<sellerId>:<sku>     (hotpath-go)
 *
 * 1. Copies every old stock key to the new name with SET NX (an existing new key is never overwritten).
 * 2. For every order line still RESERVED in Postgres, creates hotpath's reservation key
 *    hotpath:res:<tenant>:<orderItemId> = qty. Without it, releasing an old unpaid order would find
 *    "no reservation" and its units would never come back on sale.
 *
 * Safe to run twice. Run it while checkout is stopped (or right after deploying), from the repo root:
 *   node scripts/move-stock-to-hotpath.mjs            # dry run: prints what it would do
 *   node scripts/move-stock-to-hotpath.mjs --apply    # does it
 *
 * Needs REDIS_URL and DATABASE_ADMIN_URL (superuser: it reads every tenant's order lines) in .env.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(ROOT, '.env'))) process.loadEnvFile(join(ROOT, '.env'));
const require = createRequire(join(ROOT, 'apps/core-api/package.json'));
const Redis = require('ioredis');
const { Client } = require('pg');

const apply = process.argv.includes('--apply');
const dbUrl = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
if (!dbUrl) {
  console.error('Set DATABASE_ADMIN_URL in .env (superuser URL, the one yarn db:migrate uses).');
  process.exit(1);
}
const RES_TTL_SECONDS = 24 * 60 * 60; // same as hotpath-go's reservation TTL
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379');
const db = new Client({ connectionString: dbUrl });

let copied = 0, skipped = 0, reservations = 0;
try {
  // 1) stock keys. SCAN, not KEYS, so a big Redis isn't blocked.
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', 'stock:*', 'COUNT', 500);
    cursor = next;
    for (const oldKey of keys) {
      const value = await redis.get(oldKey);
      const newKey = `hotpath:${oldKey}`;
      if (await redis.exists(newKey)) { skipped++; console.log(`skip  ${newKey} already set (${await redis.get(newKey)}), old was ${value}`); continue; }
      console.log(`${apply ? 'copy ' : 'would copy'} ${oldKey} = ${value} -> ${newKey}`);
      if (apply) await redis.set(newKey, value, 'NX');
      copied++;
    }
  } while (cursor !== '0');

  // 2) reservations of unpaid orders placed before the switch
  await db.connect();
  const { rows } = await db.query(
    `SELECT tenant_id, id, seller_id, sku, qty FROM order_items WHERE stock_status = 'RESERVED'`,
  );
  for (const r of rows) {
    const key = `hotpath:res:${r.tenant_id}:${r.id}`;
    if (await redis.exists(key)) continue;
    console.log(`${apply ? 'hold ' : 'would hold'} ${r.qty} x ${r.seller_id}:${r.sku} for order line ${r.id}`);
    if (apply) await redis.set(key, r.qty, 'EX', RES_TTL_SECONDS, 'NX');
    reservations++;
  }
  console.log(`\n${apply ? 'Done' : 'Dry run'}: ${copied} stock keys ${apply ? 'copied' : 'to copy'}, ${skipped} skipped, ${reservations} reservations ${apply ? 'created' : 'to create'}.`);
  if (!apply) console.log('Nothing changed. Run again with --apply.');
  else console.log('Old stock:* keys were left in place; delete them once checkout works (they are no longer read).');
} finally {
  await db.end().catch(() => {});
  redis.disconnect();
}
