import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  thresholds: {
    http_req_duration: ["p(95)<500"],
  },
  vus: 10,
  duration: "10s",
};

const HOTPATH_URL = __ENV.HOTPATH_URL || "http://localhost:8088";

export default function () {
  const payload = JSON.stringify({
    tenantId: "dhakamart",
    offerId: "offer-1",
    quantity: 1,
  });
  const res = http.post(`${HOTPATH_URL}/reserve`, payload, {
    headers: { "Content-Type": "application/json" },
  });
  check(res, {
    "status is 200 or 409": (r) => r.status === 200 || r.status === 409,
  });
  sleep(0.1);
}
