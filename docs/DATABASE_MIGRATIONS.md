# Database migrations

Files in `packages/database/migrations/` run in name order, **each exactly once**, recorded in the
`schema_migrations` table (filename, sha256 checksum, time).

```bash
yarn db:migrate            # apply pending migrations
yarn db:migrate --status   # show applied / pending, change nothing
yarn db:seed               # demo data from packages/database/seeds (refused when NODE_ENV=production)
```

Uses `DATABASE_ADMIN_URL` from the repo-root `.env` (a superuser/owner: migrations create roles
and policies). The app itself keeps using `DATABASE_URL` (`app_user`).

## Rules

- **Never edit a migration that has been applied.** The runner refuses to continue if an applied
  file's checksum changed. Put the change in a new file (`006_...sql`).
- Each file runs in one transaction: it applies completely or not at all, and later files wait.
- Two runners at once (two deploys) are serialized by a Postgres advisory lock.
- Docker no longer auto-runs migrations on a fresh volume (`docker-entrypoint-initdb.d` was removed):
  after `docker compose up -d postgres` on a new volume, run `yarn db:migrate`.

## A database migrated by hand before the runner existed

Record what is already there, once, without running anything:

```bash
yarn db:migrate --baseline 005_identity_rls.sql
```

Only do this if every file up to that one really is applied, otherwise the missing ones will
never run. `--baseline` refuses to run on a database that already has recorded migrations.
