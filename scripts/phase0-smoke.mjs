#!/usr/bin/env node
/**
 * Phase 0 smoke — health + local login + docs reachability
 */
const base = process.env.CORE_API_URL || 'http://localhost:4000';

async function main() {
  const health = await fetch(`${base}/health`).then((r) => r.json());
  console.log('health', health.status, health.checks);

  const login = await fetch(`${base}/auth/local/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: 'admin@dhakamart.local',
      role: 'TENANT_ADMIN',
      tenantId: '018f45a0-9c12-7000-85f2-984e1b8c01aa',
    }),
  }).then((r) => r.json());
  console.log('login token length', login.access_token?.length ?? 0);

  const me = await fetch(`${base}/auth/me`, {
    headers: {
      Authorization: `Bearer ${login.access_token}`,
      'x-tenant-id': '018f45a0-9c12-7000-85f2-984e1b8c01aa',
    },
  }).then((r) => r.json());
  console.log('me', JSON.stringify(me));

  const docs = await fetch(`${base}/api-json`);
  console.log('openapi status', docs.status);

  if (health.status !== 'ok' && health.status !== 'degraded') process.exit(1);
  if (!login.access_token) process.exit(1);
  console.log('Phase 0 smoke OK');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
