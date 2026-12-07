import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { buildHandler } from "../src/server.js";
import { testApp } from "./helpers.js";

let server: Server;
let base: string;
let app: Awaited<ReturnType<typeof testApp>>;

beforeAll(async () => {
  app = await testApp();
  server = createServer(buildHandler(app));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const H = { "Content-Type": "application/json", "X-Requested-With": "fetch" };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { ...H, ...headers }, body: JSON.stringify(body) });

async function loginAs(empId: string): Promise<string> {
  const { ticket } = await (await post("/api/auth/login", { method: "ad", empId, secret: "pw" })).json();
  const res = await post("/api/auth/otp", { ticket, code: app.otp.current(empId) });
  return res.headers.get("set-cookie")!.split(";")[0];
}

describe("HTTP hardening", () => {
  it("serves the UI with strict security headers", async () => {
    const res = await fetch(base + "/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("does not serve files outside web/", async () => {
    for (const p of ["/../package.json", "/%2e%2e/package.json", "/data/pam-directory.json", "/src/server.ts"]) {
      expect((await fetch(base + p)).status).toBe(404);
    }
  });

  it("rejects cross-site and non-JSON POSTs (CSRF)", async () => {
    expect((await post("/api/auth/login", {}, { "X-Requested-With": "" })).status).toBe(403);
    expect((await post("/api/auth/login", {}, { Origin: "https://evil.example" })).status).toBe(403);
    const form = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "a=b" });
    expect(form.status).toBe(403);
  });

  it("rejects oversized bodies", async () => {
    const res = await post("/api/auth/login", { secret: "x".repeat(20_000) });
    expect(res.status).toBe(413);
  });

  it("requires a session for protected APIs", async () => {
    expect((await fetch(base + "/api/overview")).status).toBe(401);
    expect((await fetch(base + "/api/audit/export.csv")).status).toBe(401);
  });

  it("session cookie is HttpOnly + SameSite=Strict", async () => {
    const { ticket } = await (await post("/api/auth/login", { method: "ad", empId: "1000101", secret: "pw" })).json();
    const res = await post("/api/auth/otp", { ticket, code: app.otp.current("1000101") });
    const c = res.headers.get("set-cookie")!;
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Strict/);
  });

  it("only audit roles can export the trail; export is itself audited", async () => {
    const makerCookie = await loginAs("1000101");
    expect((await fetch(base + "/api/audit/export.csv", { headers: { Cookie: makerCookie } })).status).toBe(403);
    const auditCookie = await loginAs("1000201");
    const res = await fetch(base + "/api/audit/export.csv", { headers: { Cookie: auditCookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(app.audit.list({ action: "AUDIT_EXPORT" }).length).toBeGreaterThan(0);
    expect(app.audit.list({ action: "ACCESS_DENIED", actor: "1000101" }).length).toBeGreaterThan(0);
  });

  it("maker → checker over HTTP with step-up OTP", async () => {
    const mk = await loginAs("1000101");
    const r = await (await post("/api/requests", { type: "MINT", chain: "BESU", toWallet: "HQ", amount: 1000 }, { Cookie: mk })).json();
    expect(r.request.status).toBe("PENDING_APPROVAL");
    expect((await post(`/api/requests/${r.request.id}/approve`, { otp: "000000" }, { Cookie: mk })).status).toBe(403);
    const ck = await loginAs("1000102");
    expect((await post(`/api/requests/${r.request.id}/approve`, { otp: "000000" }, { Cookie: ck })).status).toBe(401);
    const ok = await (await post(`/api/requests/${r.request.id}/approve`, { otp: app.otp.current("1000102") }, { Cookie: ck })).json();
    expect(ok.request.status).toBe("SETTLED");
  });

  it("refuses to start with DEMO_MODE=false until a real identity provider is wired", async () => {
    await expect(testApp({ DEMO_MODE: "false", PAM_PROVIDER: "http", PAM_BASE_URL: "https://pam.example.test", PAM_TOKEN: "t" })).rejects.toThrow(/IdentityProvider/);
  });

  it("hides demo helpers when DEMO_MODE is off", async () => {
    const prod = await testApp();
    prod.config.demoMode = false;
    const s = createServer(buildHandler(prod));
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const b = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    const cfg = await (await fetch(b + "/api/config")).json();
    expect(cfg.demoMode).toBe(false);
    expect(cfg.demoStaff).toEqual([]);
    const res = await fetch(b + "/api/demo/otp", { method: "POST", headers: H, body: "{}" });
    expect(res.status).toBe(404);
    await new Promise<void>((r) => s.close(() => r()));
  });
});

describe("HTTP input handling", () => {
  it("rejects non-object JSON bodies with 400, not 500", async () => {
    for (const body of ["null", "[]", "42"]) {
      const res = await fetch(base + "/api/auth/otp", { method: "POST", headers: H, body });
      expect(res.status).toBe(400);
    }
  });
});
