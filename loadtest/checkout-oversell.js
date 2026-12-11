import http from 'k6/http';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.CORE_API_URL || 'http://localhost:4000';
const TENANT_ID = __ENV.TENANT_ID || '018f45a0-9c12-7000-85f2-984e1b8c01aa';
const SELLER_ID = __ENV.SELLER_ID || '018f45a0-9c12-7000-85f2-984e1b8c9999';
const SKU = __ENV.SKU || 'SKU-101';
const PRICE = Number(__ENV.PRICE_MINOR || 150000);
const STOCK = Number(__ENV.STOCK || 10);
const BUYERS = Number(__ENV.BUYERS || 50);
const RUN = __ENV.RUN_ID || `${Date.now()}`;

const placed = new Counter('orders_placed');
const soldOut = new Counter('sold_out');
const unexpected = new Counter('unexpected_response');

export const options = {
  scenarios: {
    rush: {
      executor: 'shared-iterations',
      vus: Math.min(BUYERS, 25),
      iterations: BUYERS,
      maxDuration: '120s',
    },
  },
  thresholds: {
    orders_placed: [`count>=${STOCK}`, `count<=${STOCK}`],
    unexpected_response: ['count<1'],
  },
};

export default function () {
  const key = `oversell-${RUN}-${__VU}-${__ITER}`;
  const res = http.post(
    `${BASE_URL}/api/v1/checkout`,
    JSON.stringify({
      customerEmail: `buyer-${__VU}-${__ITER}@example.com`,
      items: [{ sellerId: SELLER_ID, sku: SKU, qty: 1, unitPriceMinor: PRICE }],
    }),
    {
      headers: {
        'Content-Type': 'application/json',
        'x-tenant-id': TENANT_ID,
        'Idempotency-Key': key,
      },
      responseCallback: http.expectedStatuses(200, 201, 409),
    },
  );

  let body = {};
  try { body = res.json(); } catch (_) { /* counted below */ }

  if ((res.status === 200 || res.status === 201) && body.orderGroupId) {
    placed.add(1);
  } else if (res.status === 409 && String(res.body).includes('Insufficient stock')) {
    soldOut.add(1);
  } else {
    unexpected.add(1);
    console.error(`unexpected: HTTP ${res.status} ${res.body}`);
  }
}
