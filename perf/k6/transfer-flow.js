// k6 version of perf/loadtest.mjs (bank requirement R-32), for banks that run k6.
//   k6 run -e BASE_URL=https://twdtd-perf.bank.internal perf/k6/transfer-flow.js
// Target must run DEMO_MODE=true in an isolated load-test stage (demo OTP endpoints),
// with WRITE_RATE_PER_MIN and ANOMALY_MAKER_BURST_MAX raised. Never against production.
import http from "k6/http";
import { check } from "k6";

const BASE = __ENV.BASE_URL || "http://127.0.0.1:8080";
const H = { "Content-Type": "application/json", "X-Requested-With": "fetch" };

export const options = {
  scenarios: {
    load: { executor: "ramping-vus", startVUs: 0, stages: [{ duration: "1m", target: 20 }, { duration: "5m", target: 20 }, { duration: "30s", target: 0 }] },
    spike: { executor: "ramping-vus", startTime: "7m", startVUs: 0, stages: [{ duration: "10s", target: 100 }, { duration: "1m", target: 100 }, { duration: "10s", target: 0 }] },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<1000"],
    "checks{flow:transfer}": ["rate>0.98"],
  },
};

function login(empId) {
  const jar = http.cookieJar();
  const l = http.post(`${BASE}/api/auth/login`, JSON.stringify({ method: "ad", empId, secret: "pw" }), { headers: H });
  const ticket = l.json("ticket");
  const code = http.post(`${BASE}/api/demo/otp`, JSON.stringify({ ticket }), { headers: H }).json("code");
  const v = http.post(`${BASE}/api/auth/otp`, JSON.stringify({ ticket, code }), { headers: H, jar });
  const c = v.cookies.sid || v.cookies["__Host-sid"];
  return c ? `${c[0].name}=${c[0].value}` : "";
}

export function setup() {
  return { maker: login("1000101"), checker: login("1000102") };
}

const ROUTES = [["BR-EAST", "BR-WEST"], ["BR-WEST", "BR-NORTH"], ["BR-NORTH", "BR-EAST"]];

export default function (s) {
  const mk = { headers: { ...H, Cookie: s.maker } };
  const ck = { headers: { ...H, Cookie: s.checker } };
  const r = __ITER % 10;
  if (r < 2) {
    const [from, to] = ROUTES[__ITER % 3];
    const c = http.post(`${BASE}/api/requests`, JSON.stringify({ type: "TRANSFER", chain: __ITER % 2 ? "CANTON" : "BESU", fromWallet: from, toWallet: to, amount: 1000, memo: `k6 ${__VU}-${__ITER}` }), mk);
    if (c.status !== 200) return;
    const otp = http.post(`${BASE}/api/demo/step-up-otp`, "{}", ck).json("code");
    const a = http.post(`${BASE}/api/requests/${c.json("request.id")}/approve`, JSON.stringify({ otp }), ck);
    check(a, { "transfer settled": (x) => x.status === 200 && x.json("request.status") === "SETTLED" }, { flow: "transfer" });
  } else if (r < 5) {
    check(http.get(`${BASE}/api/overview`, mk), { "overview 200": (x) => x.status === 200 });
  } else {
    check(http.get(`${BASE}/api/requests?status=PENDING_APPROVAL`, ck), { "list 200": (x) => x.status === 200 });
  }
}
