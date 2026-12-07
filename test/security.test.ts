import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildHandler, buildMetricsHandler } from "../src/server.js";
import { securityOverview } from "../src/security/overview.js";
import { METRICS } from "../src/security/metrics.js";
import { admin, auditor, checker, maker, maker2, testApp } from "./helpers.js";

describe("mint/burn anomaly rules", () => {
  it("refuses a duplicate reference and raises an alert", async () => {
    const app = await testApp();
    const body = { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 12_345, memo: "ref-001" };
    await app.ops.create(maker, body);
    const err: any = await app.ops.create(maker2, body).catch((e) => e);
    expect(err.code).toBe("PRECHECK_FAILED");
    expect(err.details.checks.find((c: any) => c.id === "duplicate").ok).toBe(false);
    expect(app.audit.list({ action: "ANOMALY_DETECTED", result: "ALERT" })).toHaveLength(1);
    // A different memo is a different reference.
    await expect(app.ops.create(maker2, { ...body, memo: "ref-002" })).resolves.toBeTruthy();
  });

  it("enforces the rolling mint velocity at request and at approval time", async () => {
    const app = await testApp();
    const v = app.ops.velocityNow().mint; // demo seed minted in this window
    app.ops.anomaly = { ...app.ops.anomaly, velocityMax: v + 1_000 };
    const a = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 600, memo: "a" });
    const err: any = await app.ops.create(maker, { type: "MINT", chain: "BESU", toWallet: "HQ", amount: 600, memo: "b" }).catch((e) => e);
    expect(err.details.checks.find((c: any) => c.id === "velocity").ok).toBe(false);
    // Approval re-checks velocity: tighten the limit after the seed request was filed.
    app.ops.anomaly = { ...app.ops.anomaly, velocityMax: v - 1 };
    const seeded = app.ops.list({ status: "PENDING_APPROVAL" }).find((r) => r.type === "MINT" && r.id !== a.id)!;
    await expect(app.ops.approve(checker, seeded.id, true)).rejects.toThrow(/預檢/);
  });

  it("limits bursts from one maker", async () => {
    const app = await testApp();
    app.ops.anomaly = { ...app.ops.anomaly, makerBurstMax: 3 };
    // maker already has 2 seeded pending requests
    await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 1, memo: "x" });
    const err: any = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 2, memo: "y" }).catch((e) => e);
    expect(err.details.checks.find((c: any) => c.id === "burst").ok).toBe(false);
  });
});

describe("kill switch", () => {
  it("only admin can pull it; it blocks intake and approvals; resume needs the invariant", async () => {
    const app = await testApp();
    expect(() => app.ops.killSwitch(checker, "test pause")).toThrow(/權限/);
    expect(() => app.ops.killSwitch(admin, "")).toThrow(/原因/);
    app.ops.killSwitch(admin, "疑似金鑰外洩，先停");
    expect(app.ops.intakePaused).toBe(true);
    expect(app.ops.pause?.manual).toBe(true);
    await expect(app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5, memo: "k" })).rejects.toThrow(/預檢/);
    const pending = app.ops.list({ status: "PENDING_APPROVAL" })[0];
    await expect(app.ops.approve(checker, pending.id, true)).rejects.toThrow(/預檢/);

    app.core.tamperLiability(1);
    await expect(app.ops.resume(admin, "原因已排除")).rejects.toThrow(/不變量/);
    app.core.tamperLiability(-1);
    await app.ops.resume(admin, "已排除並經主管同意");
    expect(app.ops.intakePaused).toBe(false);
    expect(app.audit.list({ action: "KILL_SWITCH_ON" })).toHaveLength(1);
    expect(app.audit.list({ action: "KILL_SWITCH_OFF", result: "SUCCESS" })).toHaveLength(1);
  });
});

describe("security overview", () => {
  it("reports live identity, ledger and incident data", async () => {
    const app = await testApp();
    await app.auth.login("ad", "1000601", "pw", "10.0.0.9").then(({ ticket }) => app.auth.verifyOtp(ticket, app.otp.current("1000601"), "10.0.0.9"));
    app.ops.killSwitch(admin, "演練：緊急暫停");
    const o = await securityOverview(app);
    expect(o.identity.sod).toBe(1);
    expect(o.ledger.reconciliation.ok).toBe(true);
    expect(o.ledger.auditChain.ok).toBe(true);
    expect(o.killSwitch).toMatchObject({ paused: true, manual: true });
    expect(o.incidents[0]).toMatchObject({ sev: "P1", live: true });
    expect(o.posture.reasons).toContain("緊急暫停中");
    expect(o.slo.budgetSec).toBeCloseTo(25.9, 1);
    expect(o.network.waf.series.v).toHaveLength(24);
  });
});

describe("HTTP: security endpoints", () => {
  let server: Server;
  let mserver: Server;
  let base: string;
  let mbase: string;
  let app: Awaited<ReturnType<typeof testApp>>;
  const H = { "Content-Type": "application/json", "X-Requested-With": "fetch" };
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });
  async function loginAs(empId: string): Promise<string> {
    const { ticket } = await (await post("/api/auth/login", { method: "ad", empId, secret: "pw" })).json();
    const res = await post("/api/auth/otp", { ticket, code: app.otp.current(empId) });
    return res.headers.get("set-cookie")!.split(";")[0];
  }

  beforeAll(async () => {
    app = await testApp({ METRICS_TOKEN: "scrape-token-for-tests" });
    server = createServer(buildHandler(app));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    mserver = createServer(buildMetricsHandler(app));
    await new Promise<void>((r) => mserver.listen(0, "127.0.0.1", r));
    mbase = `http://127.0.0.1:${(mserver.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => mserver.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("security overview: auditor yes, maker no", async () => {
    const a = await loginAs("1000201");
    const ok = await fetch(base + "/api/security/overview", { headers: { cookie: a } });
    expect(ok.status).toBe(200);
    expect(Object.keys(await ok.json())).toEqual(expect.arrayContaining(["network", "system", "identity", "keys", "ledger", "slo", "incidents", "killSwitch"]));
    const m = await loginAs("1000101");
    expect((await fetch(base + "/api/security/overview", { headers: { cookie: m } })).status).toBe(403);
    expect((await post("/api/security/kill-switch", { action: "pause", reason: "xxxx" }, { cookie: a })).status).toBe(403);
  });

  it("/metrics needs the bearer token and exports the declared metrics", async () => {
    // never on the public (Ingress) port
    expect((await fetch(base + "/metrics", { headers: { authorization: "Bearer scrape-token-for-tests" } })).status).toBe(404);
    expect((await fetch(mbase + "/metrics")).status).toBe(404);
    expect((await fetch(mbase + "/metrics", { headers: { authorization: "Bearer wrong" } })).status).toBe(404);
    const res = await fetch(mbase + "/metrics", { headers: { authorization: "Bearer scrape-token-for-tests" } });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toMatch(/^twdtd_invariant_ok 1$/m);
    expect(text).toMatch(/^twdtd_audit_chain_ok 1$/m);
    expect(text).toMatch(/^twdtd_audit_events_total\{action="LOGIN_PAM",result="SUCCESS"\} \d+$/m);
    expect(text).toMatch(/^twdtd_http_rejected_total\{reason="forbidden"\} \d+$/m);
  });
});

describe("observability as code", () => {
  const root = fileURLToPath(new URL("../deploy/security", import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

  it("every twdtd_* metric used by dashboards and alerts is exported by the app", () => {
    const used = new Set<string>();
    const scanned = ["prometheus", "grafana", "k8s"].flatMap((d) => files(join(root, d)));
    for (const f of scanned) for (const m of readFileSync(f, "utf8").matchAll(/\btwdtd_[a-z_]+/g)) used.add(m[0].replace(/_(bucket|sum|count)$/, ""));
    const unknown = [...used].filter((m) => !(m in METRICS) && !m.startsWith("twdtd_slo_") && !m.startsWith("twdtd_hsm_") && !m.startsWith("twdtd_signer_"));
    expect(unknown).toEqual([]);
    expect(used.size).toBeGreaterThan(8);
  });

  it("generated files are up to date", async () => {
    const { build } = await import("../deploy/security/build.mjs" as string);
    for (const [path, content] of Object.entries(build() as Record<string, string>)) {
      expect(readFileSync(join(root, path), "utf8"), path).toBe(content);
    }
  });
});
