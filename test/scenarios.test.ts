import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { AuditLog } from "../src/audit/auditLog.js";
import { LocalKeySigner } from "../src/chains/signer.js";
import { ProgrammablePlatform, TOKEN } from "../src/programmable/platform.js";
import { runScenario, SCENARIOS } from "../src/programmable/scenarios.js";
import { buildHandler } from "../src/server.js";
import { testApp } from "./helpers.js";

const platform = () => {
  const audit = new AuditLog();
  return { p: new ProgrammablePlatform({ audit, signer: new LocalKeySigner() }), audit };
};

/** Expected outcome of every exception path. */
const VARIANT_STATUS: Record<string, "COMPLETED" | "REFUSED"> = {
  "01/deepfake": "REFUSED", "01/no-credential": "REFUSED",
  "02/expired": "COMPLETED",
  "03/seller-no-show": "COMPLETED",
  "04/no-lien": "REFUSED",
  "05/same-bank": "COMPLETED", "05/fraud": "REFUSED",
  "06/overspend": "REFUSED",
  "07/sanctioned": "REFUSED",
  "08/burst": "REFUSED",
  "09/unsuitable": "REFUSED",
  "10/self-approve": "REFUSED",
  "11/below-floor": "COMPLETED",
  "12/retail-investor": "REFUSED",
  "13/over-threshold": "REFUSED",
  "14/out-of-band": "REFUSED",
  "15/default": "COMPLETED",
  "16/discrepancy": "COMPLETED",
  "17/double-financing": "REFUSED",
};

describe("17 application scenarios", () => {
  it("covers slides 61–77 with one definition each", () => {
    expect(SCENARIOS.map((s) => s.id)).toEqual(Array.from({ length: 17 }, (_, i) => String(i + 1).padStart(2, "0")));
    expect(SCENARIOS.map((s) => s.slide)).toEqual(Array.from({ length: 17 }, (_, i) => 61 + i));
    for (const s of SCENARIOS) for (const v of Object.keys(s.variants)) expect(VARIANT_STATUS[`${s.id}/${v}`], `${s.id}/${v}`).toBeDefined();
  });

  for (const s of SCENARIOS) {
    it(`${s.id} ${s.title}: main path completes and reconciles`, async () => {
      const { p, audit } = platform();
      const r = await runScenario(p, s.id);
      expect(r.status, r.outcome).toBe("COMPLETED");
      expect(r.steps.every((x) => x.ok)).toBe(true);
      expect(r.steps.length).toBeGreaterThanOrEqual(8);
      expect(r.reconciliation.ok).toBe(true);
      expect(r.steps.flatMap((x) => x.txs).length).toBeGreaterThan(0);
      expect(audit.verify().ok).toBe(true);
      expect(audit.list({ action: "SCN_RUN_DONE" }).length).toBe(1);
    });

    for (const v of Object.keys(s.variants)) {
      it(`${s.id} variant ${v}: ${s.variants[v]}`, async () => {
        const { p } = platform();
        const r = await runScenario(p, s.id, { variant: v });
        expect(r.status, r.outcome).toBe(VARIANT_STATUS[`${s.id}/${v}`]);
        if (r.status === "REFUSED") {
          expect(r.error?.code).toBeTruthy();
          expect(r.steps.at(-1)?.ok).toBe(false);
        }
        // An exception path must never leave tokens without deposit backing.
        expect(r.reconciliation.ok).toBe(true);
      });
    }
  }

  it("all scenarios can share one platform and run repeatedly", async () => {
    const { p } = platform();
    for (let round = 0; round < 2; round++) for (const s of SCENARIOS) expect((await runScenario(p, s.id)).status).toBe("COMPLETED");
    expect(p.reconcile().ok).toBe(true);
    expect(p.paused).toBe(false);
  });

  it("rejects unknown scenarios and variants", async () => {
    const { p } = platform();
    await expect(runScenario(p, "99")).rejects.toMatchObject({ code: "UNKNOWN_SCENARIO" });
    await expect(runScenario(p, "01", { variant: "nope" })).rejects.toMatchObject({ code: "UNKNOWN_VARIANT" });
  });
});

describe("programmable contracts", () => {
  it("escrow: only the named attester can confirm; release needs every condition; refund only after deadline", () => {
    const { p } = platform();
    const a = p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const b = p.onboard({ id: "b", name: "B", kind: "CUSTOMER", tier: "STANDARD" });
    p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 500 });
    const e = p.escrow.open({ asset: TOKEN.TWD, amount: 500, payer: a.wallet, payee: b.wallet, conditions: [{ name: "X", by: "ORACLE" }, { name: "Y", by: "ORACLE2" }], deadline: new Date(p.now().getTime() + 1000) });
    expect(() => p.escrow.attest(e.id, "X", "SOMEONE")).toThrow(/不是條件/);
    p.escrow.attest(e.id, "X", "ORACLE");
    expect(() => p.escrow.release(e.id)).toThrow(/條件未齊備/);
    expect(() => p.escrow.refund(e.id)).toThrow(/尚未逾期/);
    p.advance(2000);
    expect(() => p.escrow.attest(e.id, "Y", "ORACLE2")).toThrow(/已逾期/);
    p.escrow.refund(e.id);
    expect(p.ledger.balance(a.wallet, TOKEN.TWD)).toBe(500);
    expect(p.ledger.balance(e.wallet, TOKEN.TWD)).toBe(0);
  });

  it("atomic transfers are all-or-nothing", () => {
    const { p } = platform();
    const a = p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const b = p.onboard({ id: "b", name: "B", kind: "CUSTOMER", tier: "STANDARD" });
    p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 100 });
    expect(() => p.ledger.atomic([
      { asset: TOKEN.TWD, from: a.wallet, to: b.wallet, amount: 60 },
      { asset: TOKEN.TWD, from: a.wallet, to: b.wallet, amount: 60 },
    ], "two legs, only one affordable")).toThrow(/餘額不足/);
    expect(p.ledger.balance(a.wallet, TOKEN.TWD)).toBe(100);
    expect(p.ledger.balance(b.wallet, TOKEN.TWD)).toBe(0);
  });

  it("deposit tokens only go to credentialed wallets, and credentials are not transferable", () => {
    const { p } = platform();
    const a = p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "BASIC" });
    const x = p.onboard({ id: "x", name: "X", kind: "CUSTOMER" });
    expect(() => p.tokenize("t", { account: x.account, wallet: x.wallet, amount: 10 })).toThrow(/不在白名單/);
    expect(p.core.account("DEMO", x.account).balance).toBe(0); // refused before any core posting
    p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 10 });
    expect(() => p.ledger.transfer(TOKEN.TWD, a.wallet, x.wallet, 5, "to non-allowlisted")).toThrow(/不在白名單/);
    expect(() => p.creds.issue({ subject: "Mallory", wallet: a.wallet, tier: "ENHANCED" })).toThrow(/不可轉讓/);
    expect(() => p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 60_000 })).toThrow(/單筆上限/);
  });

  it("mandate: a failed payment gives the limit back", () => {
    const { p } = platform();
    const u = p.onboard({ id: "u", name: "U", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const shop = p.openWallet("shop", "Shop", "CORPORATE", "DEMO", "INSTITUTION");
    p.tokenize("t", { account: u.account, wallet: u.wallet, amount: 100 });
    const m = p.mandate.grant({ principal: u.wallet, agent: "agent", asset: TOKEN.TWD, perTxCap: 500, totalCap: 500, purposes: ["P"], validHours: 1 });
    expect(() => p.mandate.pay(m.id, { agent: "agent", payee: shop, amount: 300, purpose: "P", memo: "" })).toThrow(/餘額不足/);
    expect(p.contracts.get<typeof m>(m.id).spent).toBe(0);
    expect(() => p.mandate.pay(m.id, { agent: "other", payee: shop, amount: 50, purpose: "P", memo: "" })).toThrow(/非受託代理人/);
  });

  it("interbank payment burns at the payer bank, settles reserves, mints at the payee bank", () => {
    const { p } = platform();
    const a = p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const m = p.openWallet("m", "Merchant", "CORPORATE", "PEER", "INSTITUTION");
    p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 400 });
    const cbBefore = p.core.cbReserveOf("DEMO");
    const r = p.payDomestic("t", { fromWallet: a.wallet, toWallet: m, amount: 250, memo: "" });
    expect(r.fisc?.status).toBe("SETTLED");
    expect(p.ledger.supply(TOKEN.TWD)).toBe(150);
    expect(p.ledger.supply(TOKEN.PEER_TWD)).toBe(250);
    expect(p.core.cbReserveOf("DEMO")).toBe(cbBefore - 250);
    expect(p.reconcile().ok).toBe(true);
  });

  it("reconciliation pauses the platform on a break", () => {
    const { p } = platform();
    const a = p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    p.ledger.mint(TOKEN.TWD, a.wallet, 10, "minted without core posting");
    expect(p.reconcile().ok).toBe(false);
    expect(p.paused).toBe(true);
    expect(() => p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 1 })).toThrow(/暫停/);
  });
});

describe("scenario API", () => {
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
  const login = async (empId: string) => {
    const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: H, body: JSON.stringify(body) });
    const { ticket } = await (await post("/api/auth/login", { method: "ad", empId, secret: "pw" })).json();
    const res = await post("/api/auth/otp", { ticket, code: app.otp.current(empId) });
    return res.headers.get("set-cookie")!.split(";")[0];
  };

  it("lists, runs and reads back a scenario; auditors can view but not run", async () => {
    const maker = await login("1000101");
    const list = await (await fetch(base + "/api/scenarios", { headers: { Cookie: maker } })).json();
    expect(list.scenarios).toHaveLength(17);
    const res = await fetch(base + "/api/scenarios/16/run", { method: "POST", headers: { ...H, Cookie: maker }, body: JSON.stringify({}) });
    expect(res.status).toBe(200);
    const { run } = await res.json();
    expect(run.status).toBe("COMPLETED");
    const back = await (await fetch(base + `/api/scenarios/runs/${run.runId}`, { headers: { Cookie: maker } })).json();
    expect(back.txs.length).toBeGreaterThan(0);
    const snap = await (await fetch(base + "/api/programmable", { headers: { Cookie: maker } })).json();
    expect(snap.reconciliation.ok).toBe(true);

    const auditor = await login("1000201");
    expect((await fetch(base + "/api/scenarios", { headers: { Cookie: auditor } })).status).toBe(200);
    expect((await fetch(base + "/api/scenarios/01/run", { method: "POST", headers: { ...H, Cookie: auditor }, body: "{}" })).status).toBe(403);
  });
});
