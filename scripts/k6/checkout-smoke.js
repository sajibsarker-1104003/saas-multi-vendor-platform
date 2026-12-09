import http from "k6/http";
import { check, sleep } from "k6";

export const options = {
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1500"],
  },
  vus: 5,
  duration: "10s",
};

const BASE_URL = __ENV.API_URL || "http://localhost:4000";
const HEALTH_PATH = __ENV.HEALTH_PATH || "/health";
const TENANT_ID = __ENV.TENANT_ID || "00000000-0000-0000-0000-000000000001";

export default function () {
  const res = http.get(`${BASE_URL}${HEALTH_PATH}`, {
    headers: {
      "x-tenant-id": TENANT_ID,
    },
  });

  check(res, {
    "status is 2xx": (r) => r.status >= 200 && r.status < 300,
  });

  sleep(0.2);
}
