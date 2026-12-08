import { describe, expect, it } from "vitest";
import { resolveAccess } from "../src/auth/roles.js";
import { TotpVerifier, hotp } from "../src/auth/otp.js";
import { testApp } from "./helpers.js";

const P = "DEMOBANK-TWDTD";
const base = { empId: "1", name: "n", unit: "u", title: "t", status: "ACTIVE" as const, statusLabel: "在職" };

describe("PAM group → role mapping", () => {
  it("maps each TWD-TD group to one role", () => {
    for (const [g, role] of [["TREASURY-MAKER", "maker"], ["TREASURY-CHECKER", "checker"], ["AUDIT-READONLY", "audit"], ["SYSADMIN-PRIV", "admin"]]) {
      const d = resolveAccess({ ...base, groups: [`${P}-${g}`, "DEMOBANK-AD-USERS"] }, P);
      expect(d.ok && d.role).toBe(role);
    }
  });
  it("refuses unknown, disabled, no-group and SoD-conflict identities", () => {
    expect(resolveAccess(undefined, P)).toMatchObject({ ok: false, code: "PAM_NOT_FOUND" });
    expect(resolveAccess({ ...base, status: "DISABLED", statusLabel: "停用", groups: [`${P}-TREASURY-MAKER`] }, P)).toMatchObject({ ok: false, code: "PAM_DISABLED" });
    expect(resolveAccess({ ...base, groups: ["DEMOBANK-AD-USERS"] }, P)).toMatchObject({ ok: false, code: "NO_GROUP" });
    expect(resolveAccess({ ...base, groups: [`${P}-TREASURY-MAKER`, `${P}-TREASURY-CHECKER`] }, P)).toMatchObject({ ok: false, code: "SOD_CONFLICT" });
    expect(resolveAccess({ ...base, groups: [`${P}-AUDIT-READONLY`, `${P}-SYSADMIN-PRIV`] }, P)).toMatchObject({ ok: false, code: "SOD_CONFLICT" });
  });
  it("ignores groups with another prefix", () => {
    expect(resolveAccess({ ...base, groups: ["OTHER-TWDTD-TREASURY-MAKER"] }, P)).toMatchObject({ ok: false, code: "NO_GROUP" });
  });
  it("prototype-named groups do not map to a role", () => {
    for (const g of ["__proto__", "constructor", "toString"]) {
      expect(resolveAccess({ ...base, groups: [`${P}-${g}`] }, P)).toMatchObject({ ok: false, code: "NO_GROUP" });
    }
  });
  it("admin requires JIT", () => {
    const d = resolveAccess({ ...base, groups: [`${P}-SYSADMIN-PRIV`] }, P);
    expect(d.ok && d.jitRequired).toBe(true);
    expect(d.ok && d.entitlements).toEqual(["SYSTEM_VIEW", "SECURITY_VIEW", "KILL_SWITCH", "SYSTEM_CONFIG", "BATCH_RUN"]);
  });
});

describe("TOTP", () => {
  it("matches the RFC 4226 test vector", () => {
    expect(hotp(Buffer.from("12345678901234567890"), 1)).toBe("287082");
  });
  it("accepts the current code within ±1 step and rejects others", () => {
    const v = new TotpVerifier("seed-seed-seed-seed");
    const now = 1_800_000_000_000;
    const code = v.current("1000101", now);
    expect(v.verify("1000101", code, now)).toBe(true);
    expect(v.verify("1000101", code, now + 30_000)).toBe(true);
    expect(v.verify("1000101", code, now + 120_000)).toBe(false);
    expect(v.verify("1000102", code, now)).toBe(v.current("1000102", now) === code);
    expect(v.verify("1000101", "abc", now)).toBe(false);
  });
});

describe("login flow", () => {
  async function loginTo(empId: string) {
    const app = await testApp();
    const { ticket } = await app.auth.login("ad", empId, "pw");
    const r = await app.auth.verifyOtp(ticket, app.otp.current(empId));
    return { app, r, ticket };
  }

  it("maker gets a session with maker entitlements", async () => {
    const { r } = await loginTo("1000101");
    expect(r.session?.role).toBe("maker");
    expect(r.session?.entitlements).toContain("REQUEST_MINT");
    expect(r.session?.entitlements).not.toContain("APPROVE");
  });

  it.each([["1000401", "NO_GROUP"], ["1000501", "PAM_DISABLED"], ["1000601", "SOD_CONFLICT"], ["1999999", "PAM_NOT_FOUND"]])(
    "%s is refused with %s and audited",
    async (emp, code) => {
      const { app, r } = await loginTo(emp);
      expect(r.session).toBeUndefined();
      expect(r.decision).toMatchObject({ ok: false, code });
      expect(app.audit.list({ actor: emp, action: "LOGIN_PAM", result: "REFUSED" })).toHaveLength(1);
    }
  );

  it("admin must request time-boxed JIT", async () => {
    const { app, r } = await loginTo("1000301");
    expect(r.session).toBeUndefined();
    expect(r.ticket).toBeTruthy();
    expect(() => app.auth.requestJit(r.ticket!, "x", 60)).toThrow(/事由/);
    expect(() => app.auth.requestJit(r.ticket!, "變更單 CHG-1", 500)).toThrow(/JIT/);
    const s = app.auth.requestJit(r.ticket!, "變更單 CHG-1", 60);
    expect(s.expiresAt! - s.createdAt).toBe(60 * 60_000);
  });

  it("wrong OTP is refused and the ticket dies after 3 tries", async () => {
    const app = await testApp();
    const { ticket } = await app.auth.login("ad", "1000101", "pw");
    for (let i = 0; i < 3; i++) await expect(app.auth.verifyOtp(ticket, "000000")).rejects.toThrow();
    await expect(app.auth.verifyOtp(ticket, app.otp.current("1000101"))).rejects.toThrow(/重新登入/);
  });

  it("locks the employee after repeated failures", async () => {
    const app = await testApp();
    for (let i = 0; i < 5; i++) {
      const { ticket } = await app.auth.login("ad", "1000102", "pw");
      await expect(app.auth.verifyOtp(ticket, "000000")).rejects.toThrow();
    }
    await expect(app.auth.login("ad", "1000102", "pw")).rejects.toThrow(/鎖定/);
  });

  it("rejects malformed employee ids before touching the directory", async () => {
    const app = await testApp();
    await expect(app.auth.login("ad", "abc", "pw")).rejects.toThrow(/7 位數/);
  });

  it("expires idle sessions", async () => {
    let now = 1_000_000;
    const app = await testApp();
    const { AuthService } = await import("../src/auth/authService.js");
    const auth = new AuthService(
      { name: "d", authenticate: async () => true },
      app.otp, app.pam, app.audit, app.auth.cfg, () => now
    );
    const { ticket } = await auth.login("ad", "1000101", "pw");
    const r = await auth.verifyOtp(ticket, app.otp.current("1000101"));
    expect(auth.touch(r.session!.id)).toBeTruthy();
    now += 16 * 60_000;
    expect(auth.touch(r.session!.id)).toBeUndefined();
  });
});
