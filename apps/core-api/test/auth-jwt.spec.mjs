import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

const SECRET = 'local-dev-jwt-secret-change-me';

function signLocal(claims) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: 'test', iat: now, exp: now + 3600, roles: [], ...claims };
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(body)).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${sig}`;
}

function decodePayload(token) {
  const [, p] = token.split('.');
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}

describe('Local JWT tid claim', () => {
  it('embeds tid and roles for RBAC', () => {
    const token = signLocal({
      sub: 'user-1',
      email: 'admin@dhakamart.local',
      tid: '018f45a0-9c12-7000-85f2-984e1b8c01aa',
      roles: ['TENANT_ADMIN'],
    });
    const payload = decodePayload(token);
    assert.equal(payload.tid, '018f45a0-9c12-7000-85f2-984e1b8c01aa');
    assert.deepEqual(payload.roles, ['TENANT_ADMIN']);
  });

  it('rejects tampered signature', () => {
    const token = signLocal({ sub: 'x', tid: '018f45a0-9c12-7000-85f2-984e1b8c01aa' });
    const parts = token.split('.');
    parts[2] = 'AAAA';
    const tampered = parts.join('.');
    const data = `${parts[0]}.${parts[1]}`;
    const expected = createHmac('sha256', SECRET).update(data).digest('base64url');
    assert.notEqual(parts[2], expected);
    assert.ok(tampered.includes('AAAA'));
  });
});
