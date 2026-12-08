import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, IncomingMessage, Server } from "node:http";
import { AddressInfo } from "node:net";
import { generateKeyPairSync, randomBytes, sign as rsaSign } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHandler } from "../src/server.js";
import { AuditLog } from "../src/audit/auditLog.js";
import { openApiDocument } from "../src/api/openapi.js";
import { eventFor, sign, validateSubscriptions, verifySignature, WebhookDispatcher, WEBHOOK_EVENTS } from "../src/notify/webhooks.js";
import { checker, maker, testApp } from "./helpers.js";

const SECRET = "whsec_" + randomBytes(32).toString("base64");

// A receiver that records every call and answers with the queued status codes.
interface Received {
  headers: Record<string, string | undefined>;
  body: string;
}
async function receiver(codes: number[] = []) {
  const got: Received[] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      got.push({ headers: req.headers as Record<string, string | undefined>, body });
      res.statusCode = codes.shift() ?? 204;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/twdtd`;
  return { got, url, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe("R-15 webhook signing and subscription rules", () => {
  it("signs per Standard Webhooks and rejects tampering, wrong secret and stale timestamps", () => {
    const now = 1_765_000_000;
    const body = JSON.stringify({ id: "evt_1", type: "request.settled" });
    const headers = { "webhook-id": "evt_1", "webhook-timestamp": String(now), "webhook-signature": sign(SECRET, "evt_1", now, body) };
    expect(headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(verifySignature(SECRET, headers, body, now)).toBe(true);
    expect(verifySignature(SECRET, headers, body.replace("settled", "failed"), now)).toBe(false);
    expect(verifySignature("whsec_" + randomBytes(32).toString("base64"), headers, body, now)).toBe(false);
    expect(verifySignature(SECRET, headers, body, now + 301)).toBe(false);
  });

  it("only accepts https URLs on the host allowlist, strong secrets and known events", () => {
    const base = { id: "erp", url: "https://erp.bank.internal/hooks", secret: SECRET, events: ["*"] };
    const ok = { subscriptions: [base], allowedHosts: ["erp.bank.internal"] };
    expect(() => validateSubscriptions(ok)).not.toThrow();
    expect(() => validateSubscriptions({ ...ok, subscriptions: [{ ...base, url: "http://erp.bank.internal/hooks" }] })).toThrow(/https/);
    expect(() => validateSubscriptions({ ...ok, subscriptions: [{ ...base, url: "https://169.254.169.254/computeMetadata" }] })).toThrow(/WEBHOOK_ALLOWED_HOSTS/);
    expect(() => validateSubscriptions({ ...ok, subscriptions: [{ ...base, url: "https://u:p@erp.bank.internal/" }] })).toThrow(/credentials/);
    expect(() => validateSubscriptions({ ...ok, subscriptions: [{ ...base, secret: "whsec_c2hvcnQ=" }] })).toThrow(/24/);
    expect(() => validateSubscriptions({ ...ok, subscriptions: [{ ...base, events: ["request.deleted"] }] })).toThrow(/unknown event/);
    // plain http only for a loopback receiver, and only when explicitly allowed
    const loop = { subscriptions: [{ ...base, url: "http://127.0.0.1:9/x" }], allowedHosts: ["127.0.0.1"] };
    expect(() => validateSubscriptions(loop)).toThrow(/https/);
    expect(() => validateSubscriptions({ ...loop, allowHttpLoopback: true })).not.toThrow();
  });

  it("maps audit actions to event types and never notifies its own delivery records", () => {
    const audit = new AuditLog();
    const e = (action: string, result: "SUCCESS" | "FAILED" | "ALERT" | "INFO" | "REJECTED") => audit.append({ actor: "SYSTEM", action, result });
    expect(eventFor(e("REQUEST_MINT", "SUCCESS"))).toBe("request.created");
    expect(eventFor(e("SETTLED", "SUCCESS"))).toBe("request.settled");
    expect(eventFor(e("SETTLEMENT", "FAILED"))).toBe("request.failed");
    expect(eventFor(e("SETTLEMENT", "INFO"))).toBeUndefined();
    expect(eventFor(e("REJECT", "REJECTED"))).toBe("request.rejected");
    expect(eventFor(e("BATCH_RUN", "ALERT"))).toBe("batch.failed");
    expect(eventFor(e("WEBHOOK_DELIVERY", "ALERT"))).toBeUndefined();
    expect(eventFor(e("LOGIN", "SUCCESS"))).toBeUndefined();
  });
});

describe("R-15 webhook delivery", () => {
  it("notifies created / approved / settled, signed, with the audit entry it comes from", async () => {
    const rx = await receiver();
    const dir = mkdtempSync(join(tmpdir(), "twdtd-hooks-"));
    writeFileSync(join(dir, "subs.json"), JSON.stringify([{ id: "erp", url: rx.url, secret: SECRET, events: ["request.created", "request.approved", "request.settled"] }]));
    const app = await testApp({ WEBHOOK_SUBSCRIPTIONS_FILE: join(dir, "subs.json"), WEBHOOK_ALLOWED_HOSTS: "127.0.0.1", WEBHOOK_ALLOW_HTTP_LOOPBACK: "true" });
    expect(rx.got.length).toBe(0); // the demo seed does not notify
    const r = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 2_000_000, memo: "R-15" });
    await app.ops.approve(checker, r.id, true);
    await app.webhooks!.drain();
    const events = rx.got.map((g) => ({ g, e: JSON.parse(g.body) }));
    expect(events.map((x) => x.e.type)).toEqual(["request.created", "request.approved", "request.settled"]);
    for (const { g, e } of events) {
      expect(verifySignature(SECRET, g.headers, g.body)).toBe(true);
      expect(g.headers["webhook-id"]).toBe(e.id);
      expect(e.data.requestId).toBe(r.id);
      const entry = app.audit.list().find((a) => a.seq === e.audit.seq)!;
      expect(entry.hash).toBe(e.audit.hash);
      expect(JSON.stringify(e)).not.toContain(maker.name); // thin payload: no staff names
    }
    expect(app.webhooks!.list({ status: "DELIVERED" }).length).toBe(3);
    await rx.close();
  });

  it("retries with back-off using the same event id, then gives up with an audit alert", async () => {
    const rx = await receiver([500, 503, 204]);
    const audit = new AuditLog();
    let now = Date.parse("2026-12-08T00:00:00Z");
    const d = new WebhookDispatcher({ subscriptions: [{ id: "core", url: rx.url, secret: SECRET, events: ["*"] }], allowedHosts: ["127.0.0.1"], allowHttpLoopback: true }, audit, { clock: () => new Date(now), backoffMs: [1000, 1000] });
    d.attach();
    audit.append({ actor: "SYSTEM", action: "SETTLED", result: "SUCCESS", target: "REQ-1", amount: 5 });
    await d.drain();
    expect(d.list()[0]).toMatchObject({ status: "RETRYING", attempts: 1, lastHttpStatus: 500 });
    expect(await d.tick()).toBe(0); // back-off not elapsed yet
    now += 1000;
    await d.tick();
    now += 1000;
    await d.tick();
    expect(d.list()[0]).toMatchObject({ status: "DELIVERED", attempts: 3 });
    expect(new Set(rx.got.map((g) => g.headers["webhook-id"])).size).toBe(1);

    const dead = await receiver([500, 500, 500]);
    const d2 = new WebhookDispatcher({ subscriptions: [{ id: "siem", url: dead.url, secret: SECRET, events: ["batch.failed"] }], allowedHosts: ["127.0.0.1"], allowHttpLoopback: true }, audit, { clock: () => new Date(now), backoffMs: [0, 0] });
    d2.attach();
    audit.append({ actor: "SYSTEM", action: "BATCH_RUN", result: "ALERT", target: "eod-reconcile@2026-12-08" });
    await d2.drain();
    await d2.tick();
    await d2.tick();
    expect(d2.list()[0]).toMatchObject({ status: "DEAD", attempts: 3 });
    expect(audit.list({ action: "WEBHOOK_DELIVERY", result: "ALERT" }).length).toBe(1);
    await rx.close();
    await dead.close();
  });

  it("does not follow redirects", async () => {
    const rx = await receiver([302]);
    const audit = new AuditLog();
    const d = new WebhookDispatcher({ subscriptions: [{ id: "x", url: rx.url, secret: SECRET, events: ["*"] }], allowedHosts: ["127.0.0.1"], allowHttpLoopback: true }, audit, { backoffMs: [] });
    d.attach();
    audit.append({ actor: "SYSTEM", action: "SETTLED", result: "SUCCESS", target: "REQ-2" });
    await d.drain();
    expect(d.list()[0]).toMatchObject({ status: "DEAD", lastHttpStatus: 302 });
    expect(rx.got.length).toBe(1);
    await rx.close();
  });
});

// ---------------------------------------------------------------------------
describe("R-15 OpenAPI 3.1 and webhook management API", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const ISS = "https://idp.demobank.internal/realms/api";
  const AUD = "twdtd-api";
  const jwt = (scope: string) => {
    const head = Buffer.from(JSON.stringify({ alg: "RS256", kid: "k1", typ: "at+jwt" })).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const body = Buffer.from(JSON.stringify({ iss: ISS, aud: AUD, iat: now, exp: now + 300, azp: "ops-portal", scope, jti: "w-1" })).toString("base64url");
    return `${head}.${body}.${rsaSign("sha256", Buffer.from(`${head}.${body}`), rsa.privateKey).toString("base64url")}`;
  };
  let server: Server;
  let base: string;
  let rx: Awaited<ReturnType<typeof receiver>>;
  let app: Awaited<ReturnType<typeof testApp>>;

  beforeAll(async () => {
    rx = await receiver([500]);
    const dir = mkdtempSync(join(tmpdir(), "twdtd-api-hooks-"));
    writeFileSync(join(dir, "jwks.json"), JSON.stringify({ keys: [{ ...rsa.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] }));
    chmodSync(join(dir, "jwks.json"), 0o400);
    writeFileSync(join(dir, "subs.json"), JSON.stringify([{ id: "erp", url: rx.url, secret: SECRET, events: ["request.created"] }]));
    app = await testApp({
      API_JWKS_FILE: join(dir, "jwks.json"), API_JWT_ISSUER: ISS, API_JWT_AUDIENCE: AUD,
      WEBHOOK_SUBSCRIPTIONS_FILE: join(dir, "subs.json"), WEBHOOK_ALLOWED_HOSTS: "127.0.0.1", WEBHOOK_ALLOW_HTTP_LOOPBACK: "true",
    });
    server = createServer(buildHandler(app));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await rx.close();
  });

  it("lists deliveries without secrets and redelivers a failed one with the same event id", async () => {
    await app.ops.create(maker, { type: "MINT", chain: "BESU", toWallet: "HQ", amount: 1_000, memo: "redeliver" });
    await app.webhooks!.drain();
    const auth = { Authorization: `Bearer ${jwt("twdtd.webhooks.manage")}` };
    expect((await fetch(`${base}/api/v1/webhooks`, { headers: { Authorization: `Bearer ${jwt("twdtd.requests.read")}` } })).status).toBe(403);
    const res = await fetch(`${base}/api/v1/webhooks?status=RETRYING`, { headers: auth });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SECRET.slice(6, 20));
    const body = JSON.parse(text);
    expect(body.subscriptions).toEqual([{ id: "erp", url: rx.url, events: ["request.created"] }]);
    const failed = body.deliveries[0];
    const again = await fetch(`${base}/api/v1/webhooks/deliveries/${failed.id}/redeliver`, { method: "POST", headers: { ...auth, "Content-Type": "application/json" }, body: "{}" });
    const againBody = await again.json();
    expect(againBody, JSON.stringify(againBody)).toHaveProperty("delivery");
    expect(againBody.delivery).toMatchObject({ status: "DELIVERED", attempts: 2, eventId: failed.eventId });
    expect(rx.got.map((g) => g.headers["webhook-id"])).toEqual([failed.eventId, failed.eventId]);
    expect(app.audit.list({ action: "WEBHOOK_REDELIVER" })[0].actor).toBe("api:ops-portal");
  });

  it("serves the OpenAPI 3.1 document, identical to docs/openapi.json", async () => {
    const served = await (await fetch(`${base}/api/v1/openapi.json`)).json();
    expect(served.openapi).toBe("3.1.0");
    expect(served).toEqual(JSON.parse(readFileSync(new URL("../docs/openapi.json", import.meta.url), "utf8")));
  });

  it("documents every /api/v1 route and every webhook event, and all $refs resolve", () => {
    const doc = openApiDocument() as any;
    const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    const routes = [...src.matchAll(/route\("(GET|POST|PUT|DELETE)", "(\/api\/v1\/[^"]+)"/g)].map(([, m, p]) => [m.toLowerCase(), p.replace(/:([a-z]+)/g, "{$1}")]);
    expect(routes.length).toBeGreaterThanOrEqual(7);
    for (const [m, p] of routes) expect(doc.paths[p]?.[m], `${m.toUpperCase()} ${p}`).toBeDefined();
    expect(Object.keys(doc.webhooks).sort()).toEqual([...WEBHOOK_EVENTS].sort());
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/(schemas|responses)\/([A-Za-z]+)"/g)];
    for (const [, kind, name] of refs) expect(doc.components[kind][name], name).toBeDefined();
    for (const op of Object.values(doc.paths).flatMap((p: any) => Object.values(p)) as any[]) expect(op.operationId).toBeTruthy();
  });
});
