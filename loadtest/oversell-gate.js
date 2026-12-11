// Oversell gate (Step 5): many buyers race for a small stock; exactly STOCK may succeed.
//
// 1) seed the stock (the hotpath never invents stock):
//    docker exec mv_redis redis-cli SET hotpath:stock:<TENANT_ID>:<OFFER_ID> 10
// 2) run (hotpath-go must use Redis: its /health shows "backend":"redis"):
//    k6 run -e STOCK=10 -e BUYERS=200 loadtest/oversell-gate.js
// The run FAILS (non-zero exit) if more or fewer than STOCK reservations succeed,
// if any response is not a clean "reserved" / "INSUFFICIENT_STOCK", or if stock went negative.
import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.HOTPATH_URL || 'http://localhost:8080';
const TENANT_ID = __ENV.TENANT_ID || '018f45a0-9c12-7000-85f2-984e1b8c01aa';
const OFFER_ID = __ENV.OFFER_ID || 'oversell-gate';
const STOCK = Number(__ENV.STOCK || 10);
const BUYERS = Number(__ENV.BUYERS || 200);
const RUN = __ENV.RUN_ID || `${Date.now()}`; // reservation ids unique per run

const reservedOk = new Counter('reserved_ok');
const soldOut = new Counter('sold_out');
const unexpected = new Counter('unexpected_response');
const negativeStock = new Counter('negative_stock_seen');

export const options = {
  scenarios: {
    rush: {
      executor: 'shared-iterations',
      vus: Math.min(BUYERS, 100),
      iterations: BUYERS,
      maxDuration: '60s',
    },
  },
  thresholds: {
    reserved_ok: [`count>=${STOCK}`, `count<=${STOCK}`], // exactly STOCK
    unexpected_response: ['count<1'],
    negative_stock_seen: ['count<1'],
  },
};

export default function () {
  const reservationId = `gate-${RUN}-${__VU}-${__ITER}`;
  const res = http.post(
    `${BASE_URL}/reserve`,
    JSON.stringify({ tenantId: TENANT_ID, offerId: OFFER_ID, reservationId, quantity: 1 }),
    { headers: { 'Content-Type': 'application/json', 'x-hotpath-token': __ENV.HOTPATH_TOKEN || 'local-hotpath-token' }, responseCallback: http.expectedStatuses(200, 409) },
  );

  let body = {};
  try { body = res.json(); } catch (_) { /* counted below */ }

  if (typeof body.remainingStock === 'number' && body.remainingStock < 0) negativeStock.add(1);

  if (res.status === 200 && body.reserved === true && !body.reason) {
    reservedOk.add(1);
  } else if (res.status === 409 && body.reason === 'INSUFFICIENT_STOCK') {
    soldOut.add(1);
  } else {
    unexpected.add(1);
    console.error(`unexpected: HTTP ${res.status} ${res.body}`);
  }
  check(res, { 'clean answer (reserved or sold out)': (r) => r.status === 200 || r.status === 409 });
}
