import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.CORE_API_URL || 'http://localhost:4000';
const TENANT_ID = __ENV.TENANT_ID || '11111111-1111-4111-8111-111111111111';
const OFFER_ID = __ENV.OFFER_ID || '22222222-2222-4222-8222-222222222222';

export const options = {
  vus: Number(__ENV.VUS || 10),
  duration: __ENV.DURATION || '30s',
  thresholds: {
    http_req_failed: ['rate<0.05'],
    http_req_duration: ['p(95)<500'],
  },
};

export default function () {
  const reservationId = `res-${__VU}-${__ITER}-${Date.now()}`;
  const headers = {
    'Content-Type': 'application/json',
    'x-tenant-id': TENANT_ID,
    'x-idempotency-key': reservationId,
  };

  const payload = JSON.stringify({
    tenantId: TENANT_ID,
    reservationId,
    offerId: OFFER_ID,
    quantity: 1,
  });

  const reserveRes = http.post(`${BASE_URL}/checkout/reserve`, payload, { headers });
  const reservedOk = check(reserveRes, {
    'reserve status is 200 or 201': (r) => r.status === 200 || r.status === 201,
  });

  sleep(0.2);

  if (reservedOk) {
    const releaseRes = http.post(`${BASE_URL}/checkout/release`, payload, {
      headers: {
        ...headers,
        'x-idempotency-key': `rel-${reservationId}`,
      },
    });

    check(releaseRes, {
      'release status is 200 or 201': (r) => r.status === 200 || r.status === 201,
    });
  }

  sleep(0.3);
}
