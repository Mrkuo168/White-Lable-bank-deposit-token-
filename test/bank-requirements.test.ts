import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { generateKeyPairSync, KeyObject, sign } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHandler } from "../src/server.js";
import { toCsv } from "../src/audit/auditLog.js";
import { ApiAuthenticator, certificateThumbprint } from "../src/auth/apiClient.js";
import { ArchiveStore } from "../src/batch/archive.js";
import { standardJobs } from "../src/batch/jobs.js";
import { BatchRunner } from "../src/batch/runner.js";
import { admin, checker, maker, testApp } from "./helpers.js";

// ---------------------------------------------------------------------------
// helpers: an in-test "authorization server" that issues client-credential JWTs
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const rogue = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ISS = "https://idp.demobank.internal/realms/api";
const AUD = "twdtd-api";
const jwks = {
  keys: [
    { ...rsa.publicKey.export({ format: "jwk" }), kid: "rsa-1", use: "sig", alg: "RS256" },
    { ...ec.publicKey.export({ format: "jwk" }), kid: "ec-1", use: "sig", alg: "ES256" },
  ],
};
const CERT = readFileSync(new URL("./fixtures/api-client-cert.pem", import.meta.url), "utf8");

function jwt(claims: Record<string, unknown>, opts: { kid?: string; alg?: string; key?: KeyObject } = {}): string {
  const alg = opts.alg ?? "RS256";
  const head = Buffer.from(JSON.stringify({ alg, kid: opts.kid ?? "rsa-1", typ: "at+jwt" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = Buffer.from(JSON.stringify({ iss: ISS, aud: AUD, iat: now, exp: now + 300, azp: "erp-gateway", scope: "twdtd.requests.read twdtd.ledger.read", jti: "t-1", ...claims })).toString("base64url");
  const key = opts.key ?? (alg === "ES256" ? ec.privateKey : rsa.privateKey);
  const sig = sign("sha256", Buffer.from(`${head}.${body}`), alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key).toString("base64url");
  return `${head}.${body}.${sig}`;
}

const authn = (extra: Partial<ConstructorParameters<typeof ApiAuthenticator>[0]> = {}) =>
  new ApiAuthenticator({ issuer: ISS, audience: AUD, jwks, requireMtls: false, clockSkewSec: 30, maxLifetimeSec: 3600, ...extra });

// ---------------------------------------------------------------------------
describe("R-19 audit trail: before / after on every data change", () => {
  it("records the state before and after for create, approve and settlement, and hashes them", async () => {
    const app = await testApp();
    const r = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 1_000_000, memo: "R-19 test" });
    await app.ops.approve(checker, r.id, true);
    const mine = app.audit.list().filter((e) => e.target === r.id);
    const create = mine.find((e) => e.action === "REQUEST_MINT")!;
    expect(create.before).toBeNull();
    expect(create.after).toMatchObject({ status: "PENDING_APPROVAL", amount: 1_000_000, makerEmp: maker.empId });
    const approve = mine.find((e) => e.action === "APPROVE" && e.result === "SUCCESS")!;
    expect(approve.before).toMatchObject({ checkerEmp: null });
    expect(approve.after).toMatchObject({ checkerEmp: checker.empId });
    expect(mine.find((e) => e.action === "CSI_SIGNED")!.after).toMatchObject({ status: "FUNDED", instructionId: expect.any(String) });
    expect(mine.find((e) => e.action === "SETTLED")!).toMatchObject({ before: { status: "SUBMITTED" }, after: { status: "SETTLED" } });
    // Each entry already has date + time (ts), person (actor), before and after.
    for (const e of mine) expect(e.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    // Editing a recorded "after" value breaks the hash chain.
    const raw = app.audit.snapshot();
    const i = raw.findIndex((e) => e.action === "SETTLED" && e.target === r.id);
    raw[i] = { ...raw[i], after: { status: "FAILED" } };
    expect(app.audit.verify(raw).ok).toBe(false);
    expect(app.audit.verify().ok).toBe(true);
  });

  it("parameter changes keep old and new values; only the JIT admin may change them", async () => {
    const app = await testApp();
    expect(() => app.ops.updateLimits(maker, { supplyCapPerChain: 1 }, "測試變更")).toThrow(/權限/);
    const before = app.ops.limits.perRequest.MINT;
    app.ops.updateLimits(admin, { perRequest: { MINT: 400_000_000 } }, "依授信會議決議調整");
    const e = app.audit.list({ action: "CONFIG_LIMITS" })[0];
    expect((e.before as any).perRequest.MINT).toBe(before);
    expect((e.after as any).perRequest.MINT).toBe(400_000_000);
    expect(e.actor).toBe(admin.empId);
    expect(() => app.ops.updateLimits(admin, { perRequest: { MINT: -5 } }, "錯誤輸入")).toThrow(/正整數/);
    expect(() => app.ops.updateLimits(admin, { perRequest: { BOGUS: 1 } }, "錯誤輸入")).toThrow(/未知/);
    // A second app must not see the first app's change (no shared default object).
    expect((await testApp()).ops.limits.perRequest.MINT).toBe(before);
  });

  it("exports before / after as CSV columns", async () => {
    const app = await testApp();
    const csv = toCsv(app.audit.list());
    expect(csv.split("\r\n")[0]).toContain("變更前內容,變更後內容");
  });
});

// ---------------------------------------------------------------------------
describe("R-14 system-to-system API authentication", () => {
  it("accepts RS256 and ES256 client-credential tokens with the right scope", () => {
    const a = authn();
    expect(a.authenticate(`Bearer ${jwt({})}`, undefined, "twdtd.requests.read").clientId).toBe("erp-gateway");
    expect(a.authenticate(`Bearer ${jwt({}, { alg: "ES256", kid: "ec-1" })}`, undefined, "twdtd.ledger.read").scopes).toContain("twdtd.ledger.read");
  });

  it("refuses bad tokens", () => {
    const a = authn();
    const bad: Array<[string, RegExp]> = [
      ["", /Bearer/],
      [`Bearer ${jwt({}, { key: rogue.privateKey })}`, /簽章/],
      [`Bearer ${jwt({ iss: "https://evil" })}`, /發行者/],
      [`Bearer ${jwt({ aud: "other" })}`, /對象/],
      [`Bearer ${jwt({ exp: Math.floor(Date.now() / 1000) - 120 })}`, /過期/],
      [`Bearer ${jwt({ nbf: Math.floor(Date.now() / 1000) + 600 })}`, /尚未生效/],
      [`Bearer ${jwt({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 86400 })}`, /有效期過長/],
      [`Bearer ${jwt({}, { kid: "unknown" })}`, /未知/],
      [`Bearer ${jwt({ scope: "twdtd.ledger.read" })}`, /scope/],
    ];
    for (const [h, re] of bad) expect(() => a.authenticate(h, undefined, "twdtd.requests.read"), h.slice(0, 30)).toThrow(re);
    // alg=none and HMAC tokens are never accepted.
    const [, body] = jwt({}).split(".");
    const none = Buffer.from(JSON.stringify({ alg: "none", kid: "rsa-1" })).toString("base64url");
    expect(() => a.authenticate(`Bearer ${none}.${body}.`, undefined, "twdtd.requests.read")).toThrow(/演算法/);
    const hs = Buffer.from(JSON.stringify({ alg: "HS256", kid: "rsa-1" })).toString("base64url");
    expect(() => a.authenticate(`Bearer ${hs}.${body}.xx`, undefined, "twdtd.requests.read")).toThrow(/演算法/);
  });

  it("enforces the client allowlist", () => {
    expect(() => authn({ allowedClients: ["core-banking"] }).authenticate(`Bearer ${jwt({})}`, undefined, "twdtd.requests.read")).toThrow(/未獲授權/);
  });

  it("binds tokens to the mTLS client certificate (RFC 8705)", () => {
    const thumb = certificateThumbprint(CERT);
    const forwarded = encodeURIComponent(CERT.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, ""));
    expect(certificateThumbprint(forwarded)).toBe(thumb);
    const a = authn({ requireMtls: true });
    expect(() => a.authenticate(`Bearer ${jwt({})}`, CERT, "twdtd.requests.read")).toThrow(/未綁定/);
    expect(() => a.authenticate(`Bearer ${jwt({ cnf: { "x5t#S256": thumb } })}`, undefined, "twdtd.requests.read")).toThrow(/mTLS/);
    expect(() => a.authenticate(`Bearer ${jwt({ cnf: { "x5t#S256": "AAAA" } })}`, CERT, "twdtd.requests.read")).toThrow(/不符/);
    expect(a.authenticate(`Bearer ${jwt({ cnf: { "x5t#S256": thumb } })}`, forwarded, "twdtd.requests.read").certThumbprint).toBe(thumb);
  });

  it("refuses a JWKS that carries private key material", () => {
    const priv = { ...rsa.privateKey.export({ format: "jwk" }), kid: "oops" };
    expect(() => new ApiAuthenticator({ issuer: ISS, audience: AUD, jwks: { keys: [priv] }, requireMtls: false, clockSkewSec: 30, maxLifetimeSec: 3600 })).toThrow(/private/);
  });
});

// ---------------------------------------------------------------------------
describe("R-14 /api/v1 over HTTP", () => {
  let server: Server;
  let base: string;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "twdtd-jwks-"));
    writeFileSync(join(dir, "jwks.json"), JSON.stringify(jwks));
    chmodSync(join(dir, "jwks.json"), 0o400);
    app = await testApp({ API_JWKS_FILE: join(dir, "jwks.json"), API_JWT_ISSUER: ISS, API_JWT_AUDIENCE: AUD, API_CLIENT_CERT_HEADER: "x-forwarded-tls-client-cert" });
    server = createServer(buildHandler(app));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("queries transactions with a bearer token and writes the call to the audit trail", async () => {
    const res = await fetch(`${base}/api/v1/requests?status=SETTLED&limit=2`, { headers: { Authorization: `Bearer ${jwt({})}` } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.requests.length).toBe(2);
    expect(body.requests.every((r: any) => r.status === "SETTLED")).toBe(true);
    const one = await (await fetch(`${base}/api/v1/requests/${body.requests[0].id}`, { headers: { Authorization: `Bearer ${jwt({})}` } })).json();
    expect(one.request.id).toBe(body.requests[0].id);
    expect(app.audit.list({ actor: "api:erp-gateway" }).length).toBeGreaterThanOrEqual(2);
  });

  it("rejects missing tokens and missing scope, and ignores the staff session cookie", async () => {
    expect((await fetch(`${base}/api/v1/requests`)).status).toBe(401);
    expect((await fetch(`${base}/api/v1/reconciliation`, { headers: { Authorization: `Bearer ${jwt({ scope: "twdtd.requests.read" })}` } })).status).toBe(403);
    expect((await fetch(`${base}/api/v1/reconciliation`, { headers: { Authorization: `Bearer ${jwt({})}` } })).status).toBe(200);
    expect(app.audit.list({ action: "API_AUTH", result: "REFUSED" }).length).toBeGreaterThan(0);
  });

  it("lets the enterprise scheduler trigger a batch job with the batch scope only", async () => {
    const call = (scope: string) =>
      fetch(`${base}/api/v1/batch/eod-reconcile/run`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt({ scope, azp: "control-m" })}` }, body: "{}" });
    expect((await call("twdtd.requests.read")).status).toBe(403);
    const ok = await call("twdtd.batch.run");
    expect(ok.status).toBe(200);
    expect((await ok.json()).run.status).toBe("SUCCESS");
  });

  it("is closed when no JWKS is configured", async () => {
    const plain = await testApp();
    const s = createServer(buildHandler(plain));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/v1/requests`, { headers: { Authorization: `Bearer ${jwt({})}` } });
    expect(res.status).toBe(404);
    await new Promise<void>((r) => s.close(() => r()));
  });
});

// ---------------------------------------------------------------------------
describe("R-26 batch jobs", () => {
  it("runs end-of-day reconciliation once per business date, skips repeats and audits each run", async () => {
    const app = await testApp();
    const first = await app.batch.run("eod-reconcile", { trigger: "CONSOLE", by: admin.empId, businessDate: "2026-12-08" });
    expect(first.status).toBe("SUCCESS");
    expect(first.summary).toMatch(/一致/);
    const again = await app.batch.run("eod-reconcile", { trigger: "CONSOLE", by: admin.empId, businessDate: "2026-12-08" });
    expect(again.status).toBe("SKIPPED");
    expect((await app.batch.run("eod-reconcile", { trigger: "CONSOLE", by: admin.empId, businessDate: "2026-12-08", force: true })).status).toBe("SUCCESS");
    expect(app.audit.list({ action: "BATCH_RUN" }).length).toBe(2);
    await expect(app.batch.run("no-such-job", { trigger: "API", by: "x" })).rejects.toThrow(/查無/);
    await expect(app.batch.run("eod-reconcile", { trigger: "API", by: "x", businessDate: "2026/12/08" })).rejects.toThrow(/格式/);
  });

  it("retries a thrown error, then fails with an audit ALERT", async () => {
    const app = await testApp();
    const runner = new BatchRunner(app.audit, "Asia/Taipei", () => new Date(), 0);
    let calls = 0;
    runner.register({ name: "flaky", label: "測試", at: "01:00", maxAttempts: 3, run: async () => { calls++; throw new Error("db down"); } });
    const run = await runner.run("flaky", { trigger: "CONSOLE", by: "t" });
    expect(run.status).toBe("FAILED");
    expect(run.attempts).toBe(3);
    expect(calls).toBe(3);
    expect(app.audit.list({ action: "BATCH_RUN", result: "ALERT" })[0].detail).toContain("db down");
  });

  it("does not retry a business exception (reconciliation difference) and pauses intake", async () => {
    const app = await testApp();
    app.core.creditRedemption("FAKE", 1); // the core ledger now disagrees with the token supply
    const run = await app.batch.run("eod-reconcile", { trigger: "CONSOLE", by: admin.empId });
    expect(run.status).toBe("FAILED");
    expect(run.attempts).toBe(1);
    expect(app.ops.intakePaused).toBe(true);
  });

  it("the scheduler starts each job once its time has come in the business time zone", async () => {
    const app = await testApp();
    let now = new Date("2026-12-08T15:20:00Z"); // 23:20 Taipei
    const runner = new BatchRunner(app.audit, "Asia/Taipei", () => now, 0);
    for (const j of standardJobs({ ops: app.ops, audit: app.audit, archive: app.archive, onlineDays: 395, clock: () => now })) runner.register(j);
    const before = (await runner.tick()).map((r) => r.job);
    expect(before).not.toContain("eod-reconcile");
    now = new Date("2026-12-08T15:31:00Z"); // 23:31 Taipei
    expect((await runner.tick()).map((r) => r.job)).toContain("eod-reconcile");
    expect((await runner.tick()).map((r) => r.job)).not.toContain("eod-reconcile");
  });
});

// ---------------------------------------------------------------------------
describe("R-27 house keeping and archive", () => {
  it("moves old terminal requests to a write-once archive that can still be queried", async () => {
    const app = await testApp();
    const online = app.ops.list().length;
    const settled = app.ops.list({ status: "SETTLED" }).map((r) => r.id);
    const future = new Date(Date.now() + 400 * 86_400_000);
    const runner = new BatchRunner(app.audit, "Asia/Taipei", () => future, 0);
    for (const j of standardJobs({ ops: app.ops, audit: app.audit, archive: app.archive, onlineDays: 395, clock: () => future })) runner.register(j);
    const run = await runner.run("housekeeping", { trigger: "CONSOLE", by: admin.empId });
    expect(run.status).toBe("SUCCESS");
    expect(run.data?.archived).toBe(settled.length);
    expect(app.ops.list().length).toBe(online - settled.length);
    expect(app.ops.list({ status: "PENDING_APPROVAL" }).length).toBeGreaterThan(0); // open items stay online
    expect(app.archive.findRequest(settled[0])?.status).toBe("SETTLED");
    expect(app.audit.list({ action: "HOUSEKEEPING" })[0].after).toMatchObject({ onlineRequests: online - settled.length });
    expect(app.archive.verify().ok).toBe(true);
  });

  it("archives the audit trail in segments with an anchor, and detects a tampered archive file", async () => {
    const app = await testApp();
    const r1 = await app.batch.run("audit-anchor", { trigger: "CONSOLE", by: admin.empId, businessDate: "2026-12-08" });
    expect(r1.status).toBe("SUCCESS");
    app.audit.append({ actor: "T", action: "TEST", result: "INFO" });
    const r2 = await app.batch.run("audit-anchor", { trigger: "CONSOLE", by: admin.empId, businessDate: "2026-12-09" });
    const segs = app.archive.manifest().filter((e) => e.kind === "audit");
    expect(segs.length).toBe(2);
    expect(Number(segs[1].meta!.fromSeq)).toBe(Number(segs[0].meta!.toSeq) + 1); // no gaps, no overlap
    // The anchor is the chain head just before the run's own BATCH_RUN entry.
    const last = app.audit.list().at(-1)!;
    expect(last.action).toBe("BATCH_RUN");
    expect(r2.data?.head).toBe(last.prevHash);
    const store = new ArchiveStore(app.archive.dir);
    expect(store.verify().ok).toBe(true);
    const f = join(app.archive.dir, segs[0].file);
    chmodSync(f, 0o640);
    writeFileSync(f, readFileSync(f, "utf8").replace("SYSTEM_START", "SYSTEM_STOP"));
    expect(store.verify().problems[0]).toMatch(/sha256 mismatch/);
  });

  it("never overwrites an archive file and refuses paths outside ARCHIVE_DIR", () => {
    const store = new ArchiveStore(mkdtempSync(join(tmpdir(), "twdtd-a-")));
    store.writeOnce("x/a.jsonl", "requests", [{ id: 1 }]);
    expect(() => store.writeOnce("x/a.jsonl", "requests", [{ id: 2 }])).toThrow(/exists/);
    expect(() => store.writeOnce("../escape.jsonl", "requests", [])).toThrow(/escapes/);
  });
});
