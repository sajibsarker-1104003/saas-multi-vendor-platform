import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.CORE_API_URL || 'http://localhost:4000';
// The tenant must exist (the API resolves it) and the offer must be stocked first:
//   docker exec mv_redis redis-cli SET hotpath:stock:<TENANT_ID>:<OFFER_ID> 100000
const TENANT_ID = __ENV.TENANT_ID || '018f45a0-9c12-7000-85f2-984e1b8c01aa';
const OFFER_ID = __ENV.OFFER_ID || 'loadtest-offer';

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
