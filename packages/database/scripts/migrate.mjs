#!/usr/bin/env node
/**
 * Migration runner: applies packages/database/migrations/*.sql in name order, each file ONCE.
 *
 *   yarn db:migrate            apply pending migrations
 *   yarn db:migrate --status   list applied / pending, change nothing
 *   yarn db:migrate --baseline 005_identity_rls.sql
 *        one-time, for a database that was migrated by hand before this runner existed:
 *        records every file up to and including that one as applied WITHOUT running it.
 *   yarn db:seed               load packages/database/seeds/*.sql (demo data; refused in production)
 *
 * Connects with DATABASE_ADMIN_URL (falls back to DATABASE_URL); it needs an owner/superuser
 * because migrations create roles, tables and policies. Reads the repo-root .env if present.
 *
 * Safety:
 * - each file runs in its own transaction: it applies completely or not at all;
 * - a Postgres advisory lock stops two runners (e.g. two deploys) from migrating at once;
 * - an applied file whose contents changed is an error: write a NEW migration instead.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(here, '../migrations');
const SEEDS_DIR = resolve(here, '../seeds');
const ROOT_ENV = resolve(here, '../../../.env');
const LOCK_ID = 7_340_001; // any constant; shared by every runner of this project

if (existsSync(ROOT_ENV)) process.loadEnvFile(ROOT_ENV);

const args = process.argv.slice(2);
const statusOnly = args.includes('--status');
const seed = args.includes('--seed');
const baselineIdx = args.indexOf('--baseline');
const baselineThrough = baselineIdx >= 0 ? args[baselineIdx + 1] : null;

const url = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_ADMIN_URL (or DATABASE_URL) in .env');
  process.exit(1);
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();

if (baselineThrough && !files.includes(baselineThrough)) {
  console.error(`--baseline: no migration named ${baselineThrough}. Files: ${files.join(', ')}`);
  process.exit(1);
}

const client = new pg.Client({ connectionString: url });
await client.connect();
let exitCode = 0;

try {
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      baselined  BOOLEAN NOT NULL DEFAULT FALSE
    )`);
  // Bookkeeping only: the app role never needs to read or write it.
  await client.query('REVOKE ALL ON schema_migrations FROM PUBLIC');

  const { rows } = await client.query('SELECT filename, checksum FROM schema_migrations');
  const applied = new Map(rows.map((r) => [r.filename, r.checksum]));

  // An applied migration must never change: the database already ran the old text.
  const changed = files.filter((f) => applied.has(f) && applied.get(f) !== sha256(readFileSync(join(MIGRATIONS_DIR, f), 'utf8')));
  if (changed.length > 0) {
    throw new Error(
      `Already-applied migration(s) were edited: ${changed.join(', ')}.\n` +
        'Revert the edit and put the change in a new migration file.',
    );
  }

  const pending = files.filter((f) => !applied.has(f));

  if (seed) {
    if (process.env.NODE_ENV === 'production') throw new Error('Refusing to load demo seed data in production.');
    if (pending.length > 0) throw new Error(`Run yarn db:migrate first (${pending.length} pending).`);
    for (const f of readdirSync(SEEDS_DIR).filter((x) => x.endsWith('.sql')).sort()) {
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(join(SEEDS_DIR, f), 'utf8'));
        await client.query('COMMIT');
        console.log(`seeded ${f}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`seed ${f}: ${err.message}`);
      }
    }
  } else if (statusOnly) {
    for (const f of files) console.log(`${applied.has(f) ? 'applied ' : 'PENDING '} ${f}`);
    console.log(pending.length ? `${pending.length} pending` : 'Up to date.');
  } else if (baselineThrough) {
    if (applied.size > 0) throw new Error('--baseline is only for a database with no recorded migrations.');
    for (const f of files.slice(0, files.indexOf(baselineThrough) + 1)) {
      const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
      await client.query(
        'INSERT INTO schema_migrations (filename, checksum, baselined) VALUES ($1, $2, TRUE)',
        [f, sha256(sql)],
      );
      console.log(`baselined ${f} (recorded, not run)`);
    }
  } else if (pending.length === 0) {
    console.log('Up to date.');
  } else {
    for (const f of pending) {
      const sql = readFileSync(join(MIGRATIONS_DIR, f), 'utf8');
      process.stdout.write(`applying ${f} ... `);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)', [f, sha256(sql)]);
        await client.query('COMMIT');
        console.log('ok');
      } catch (err) {
        await client.query('ROLLBACK');
        console.log('FAILED');
        throw new Error(`${f}: ${err.message} (nothing from this file was applied; later files were not run)`);
      }
    }
  }
} catch (err) {
  console.error(`\n${err.message}`);
  exitCode = 1;
} finally {
  await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
  await client.end();
}
process.exit(exitCode);
