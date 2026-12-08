#!/usr/bin/env node
/**
 * Load / stress test for the TWD-TD console API (bank requirement R-32).
 * No dependencies: Node 22 fetch only, so it runs anywhere the app runs.
 * The same flows exist as a k6 script (perf/k6/transfer-flow.js) for banks
 * that standardise on k6 or JMeter.
 *
 * Flows (mixed per virtual user, weights below):
 *   transfer  maker creates a branch-to-branch transfer, checker approves it
 *             with step-up OTP (the full maker/checker + ledger settlement path)
 *   overview  custody overview (runs reconciliation + balance reads on both chains)
 *   list      request list (checker inbox)
 *
 * Environment:
 *   BASE_URL=http://127.0.0.1:8080   target (DEMO_MODE=true: uses the demo OTP endpoints)
 *   VUS=20 DURATION=60 RAMP=10        virtual users, seconds, ramp-up seconds
 *   MIX=transfer:2,overview:3,list:5  flow weights
 *   MAX_ERROR_RATE=0.01 MAX_P95_MS=1000  pass/fail thresholds (exit code 1 on breach)
 *   REPORT=perf/results/report.json   optional JSON report
 *
 * The target needs relaxed abuse limits for a load stage, e.g.
 *   WRITE_RATE_PER_MIN=100000 ANOMALY_MAKER_BURST_MAX=100000
 * Never relax them in production.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const VUS = Number(process.env.VUS ?? 20);
const DURATION = Number(process.env.DURATION ?? 60);
const RAMP = Number(process.env.RAMP ?? Math.min(10, DURATION / 4));
const MIX = Object.fromEntries((process.env.MIX ?? "transfer:2,overview:3,list:5").split(",").map((p) => p.split(":")).map(([k, v]) => [k, Number(v)]));
const MAX_ERROR_RATE = Number(process.env.MAX_ERROR_RATE ?? 0.01);
const MAX_P95_MS = Number(process.env.MAX_P95_MS ?? 1000);
const H = { "Content-Type": "application/json", "X-Requested-With": "fetch" };

const stats = new Map(); // name -> { ok, err, lat: [] }
const record = (name, ms, ok) => {
  if (!stats.has(name)) stats.set(name, { ok: 0, err: 0, lat: [], codes: {} });
  const s = stats.get(name);
  ok ? s.ok++ : s.err++;
  s.lat.push(ms);
};
const codes = (name, code) => {
  const s = stats.get(name);
  s.codes[code] = (s.codes[code] ?? 0) + 1;
};

async function call(name, path, { method = "GET", body, cookie } = {}) {
  const t0 = performance.now();
  let res;
  try {
    res = await fetch(BASE + path, { method, headers: { ...H, ...(cookie ? { Cookie: cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    // 409/422 are business refusals (e.g. a pre-check sees another user's pending outflow), not failures.
    const ok = res.status < 400 || res.status === 409 || res.status === 422;
    record(name, performance.now() - t0, ok);
    codes(name, res.status);
    return { status: res.status, body: text ? JSON.parse(text) : {}, headers: res.headers };
  } catch (e) {
    record(name, performance.now() - t0, false);
    codes(name, "NET");
    return { status: 0, body: { error: String(e) } };
  }
}

async function login(empId) {
  const l = await call("login", "/api/auth/login", { method: "POST", body: { method: "ad", empId, secret: "pw" } });
  const o = await call("login", "/api/demo/otp", { method: "POST", body: { ticket: l.body.ticket } });
  const v = await call("login", "/api/auth/otp", { method: "POST", body: { ticket: l.body.ticket, code: o.body.code } });
  const cookie = v.headers?.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`login failed for ${empId}: ${JSON.stringify(v.body)}`);
  return cookie;
}

const ROUTES = [["BR-EAST", "BR-WEST"], ["BR-WEST", "BR-NORTH"], ["BR-NORTH", "BR-EAST"]];
let seq = 0;
let settled = 0;

async function transfer(maker, checker) {
  const [from, to] = ROUTES[seq % ROUTES.length];
  const memo = `loadtest ${process.pid}-${++seq}`;
  const c = await call("transfer.create", "/api/requests", { method: "POST", cookie: maker, body: { type: "TRANSFER", chain: seq % 2 ? "CANTON" : "BESU", fromWallet: from, toWallet: to, amount: 1000, memo } });
  if (c.status !== 200) return;
  const otp = await call("transfer.stepup", "/api/demo/step-up-otp", { method: "POST", cookie: checker, body: {} });
  const a = await call("transfer.approve", `/api/requests/${c.body.request.id}/approve`, { method: "POST", cookie: checker, body: { otp: otp.body.code } });
  if (a.status === 200 && a.body.request?.status === "SETTLED") settled++;
}

const FLOWS = {
  transfer,
  overview: (maker) => call("overview", "/api/overview", { cookie: maker }),
  list: (_m, checker) => call("list", "/api/requests?status=PENDING_APPROVAL", { cookie: checker }),
};
const wheel = Object.entries(MIX).flatMap(([k, w]) => Array(w).fill(k));

async function vu(i, deadline, maker, checker) {
  await new Promise((r) => setTimeout(r, (RAMP * 1000 * i) / VUS));
  let n = i;
  while (Date.now() < deadline) await FLOWS[wheel[n++ % wheel.length]](maker, checker);
}

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

const maker = await login("1000101");
const checker = await login("1000102");
stats.delete("login");
console.log(`target ${BASE}  VUs ${VUS}  duration ${DURATION}s  ramp ${RAMP}s  mix ${JSON.stringify(MIX)}`);
const t0 = Date.now();
const deadline = t0 + DURATION * 1000;
await Promise.all(Array.from({ length: VUS }, (_, i) => vu(i, deadline, maker, checker)));
const secs = (Date.now() - t0) / 1000;

let total = 0;
let errors = 0;
const rows = [];
for (const [name, s] of stats) {
  const n = s.ok + s.err;
  total += n;
  errors += s.err;
  const refused = (s.codes[409] ?? 0) + (s.codes[422] ?? 0);
  rows.push({ name, requests: n, rps: +(n / secs).toFixed(1), errors: s.err, refused, p50: +pct(s.lat, 50).toFixed(1), p95: +pct(s.lat, 95).toFixed(1), p99: +pct(s.lat, 99).toFixed(1), max: +Math.max(...s.lat).toFixed(1), codes: s.codes });
}
const all = [...stats.values()].flatMap((s) => s.lat);
const summary = {
  target: BASE, vus: VUS, durationSec: +secs.toFixed(1), totalRequests: total, rps: +(total / secs).toFixed(1),
  errorRate: total ? +(errors / total).toFixed(4) : 0, p95: +pct(all, 95).toFixed(1), p99: +pct(all, 99).toFixed(1),
  settledTransfers: settled, businessTps: +(settled / secs).toFixed(2), endpoints: rows, at: new Date().toISOString(),
};
console.table(rows.map(({ codes: _c, ...r }) => r));
console.log(`total ${total} req, ${summary.rps} req/s, error rate ${(summary.errorRate * 100).toFixed(2)}%, p95 ${summary.p95} ms, p99 ${summary.p99} ms; settled transfers ${settled} (${summary.businessTps} TPS)`);
if (process.env.REPORT) {
  mkdirSync(dirname(process.env.REPORT), { recursive: true });
  writeFileSync(process.env.REPORT, JSON.stringify(summary, null, 2));
}
const breaches = [];
if (summary.errorRate > MAX_ERROR_RATE) breaches.push(`error rate ${summary.errorRate} > ${MAX_ERROR_RATE}`);
if (summary.p95 > MAX_P95_MS) breaches.push(`p95 ${summary.p95} ms > ${MAX_P95_MS} ms`);
if (breaches.length) {
  console.error("THRESHOLD BREACH: " + breaches.join("; "));
  process.exit(1);
}
