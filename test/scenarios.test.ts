import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { AuditLog } from "../src/audit/auditLog.js";
import { buildProgrammablePlatform } from "../src/compose.js";
import { TOKEN } from "../src/platform/platform.js";
import { runScenario, SCENARIOS } from "../src/apps/scenarios.js";
import { buildHandler } from "../src/server.js";
import { testApp } from "./helpers.js";

const platform = async () => {
  const audit = new AuditLog();
  const built = await buildProgrammablePlatform({ audit });
  return { ...built, p: built.platform, audit };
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
      const { p, audit } = await platform();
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
        const { p } = await platform();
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
    const { p } = await platform();
    for (let round = 0; round < 2; round++) for (const s of SCENARIOS) expect((await runScenario(p, s.id)).status).toBe("COMPLETED");
    expect((await p.reconcile()).ok).toBe(true);
    expect(p.paused).toBe(false);
  });

  it("rejects unknown scenarios and variants", async () => {
    const { p } = await platform();
    await expect(runScenario(p, "99")).rejects.toMatchObject({ code: "UNKNOWN_SCENARIO" });
    await expect(runScenario(p, "01", { variant: "nope" })).rejects.toMatchObject({ code: "UNKNOWN_VARIANT" });
  });
});

describe("programmable contracts (L2 reference specs through the L3 orchestrator)", () => {
  it("escrow: only the named attester can confirm; release needs every condition; refund only after deadline", async () => {
    const { p } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const b = await p.onboard({ id: "b", name: "B", kind: "CUSTOMER", tier: "STANDARD" });
    await p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 500 });
    const e = await p.escrow.open({ asset: TOKEN.TWD, amount: 500, payer: a.wallet, payee: b.wallet, conditions: [{ name: "X", by: "ORACLE" }, { name: "Y", by: "ORACLE2" }], deadline: new Date(p.now().getTime() + 1000) });
    expect(() => p.escrow.attest(e.id, "X", "SOMEONE")).toThrow(/不是條件/);
    p.escrow.attest(e.id, "X", "ORACLE");
    await expect(p.escrow.release(e.id)).rejects.toThrow(/條件未齊備/);
    await expect(p.escrow.refund(e.id)).rejects.toThrow(/尚未逾期/);
    p.advance(2000);
    expect(() => p.escrow.attest(e.id, "Y", "ORACLE2")).toThrow(/已逾期/);
    await p.escrow.refund(e.id);
    expect(p.view.balance(a.wallet, TOKEN.TWD)).toBe(500);
    expect(p.view.balance(e.wallet, TOKEN.TWD)).toBe(0);
  });

  it("atomic transfers are all-or-nothing (enforced by the ledger, not by L3)", async () => {
    const { p } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const b = await p.onboard({ id: "b", name: "B", kind: "CUSTOMER", tier: "STANDARD" });
    await p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 100 });
    await expect(p.atomic([
      { asset: TOKEN.TWD, from: a.wallet, to: b.wallet, amount: 60 },
      { asset: TOKEN.TWD, from: a.wallet, to: b.wallet, amount: 60 },
    ], "two legs, only one affordable")).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    expect(p.view.balance(a.wallet, TOKEN.TWD)).toBe(100);
    expect(p.view.balance(b.wallet, TOKEN.TWD)).toBe(0);
  });

  it("deposit tokens only go to credentialed wallets, and credentials are not transferable", async () => {
    const { p } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "BASIC" });
    const x = await p.onboard({ id: "x", name: "X", kind: "CUSTOMER" });
    await expect(p.tokenize("t", { account: x.account, wallet: x.wallet, amount: 10 })).rejects.toThrow(/不在白名單/);
    expect((await p.account("DEMO", x.account)).balance).toBe(0); // refused before any core posting
    await p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 10 });
    await expect(p.transfer(TOKEN.TWD, a.wallet, x.wallet, 5, "to non-allowlisted")).rejects.toThrow(/不在白名單/);
    await expect(p.issueCredential({ subject: "Mallory", wallet: a.wallet, tier: "ENHANCED" })).rejects.toThrow(/不可轉讓/);
    await expect(p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 60_000 })).rejects.toThrow(/單筆上限/);
  });

  it("mandate: a failed payment gives the limit back", async () => {
    const { p } = await platform();
    const u = await p.onboard({ id: "u", name: "U", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const shop = await p.openWallet("shop", "Shop", "CORPORATE", "DEMO", "INSTITUTION");
    await p.tokenize("t", { account: u.account, wallet: u.wallet, amount: 100 });
    const m = await p.mandate.grant({ principal: u.wallet, agent: "agent", asset: TOKEN.TWD, perTxCap: 500, totalCap: 500, purposes: ["P"], validHours: 1 });
    await expect(p.mandate.pay(m.id, { agent: "agent", payee: shop, amount: 300, purpose: "P", memo: "" })).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
    expect(p.contracts.get<typeof m>(m.id).spent).toBe(0);
    await expect(p.mandate.pay(m.id, { agent: "other", payee: shop, amount: 50, purpose: "P", memo: "" })).rejects.toThrow(/非受託代理人/);
  });

  it("interbank payment burns at the payer bank, settles reserves, mints at the payee bank", async () => {
    const { p } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    const m = await p.openWallet("m", "Merchant", "CORPORATE", "PEER", "INSTITUTION");
    await p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 400 });
    const cbBefore = await p.cbReserveOf("DEMO");
    const r = await p.payDomestic("t", { fromWallet: a.wallet, toWallet: m, amount: 250, memo: "" });
    expect(r.fisc?.status).toBe("SETTLED");
    expect(p.view.supply(TOKEN.TWD)).toBe(150);
    expect(p.view.supply(TOKEN.PEER_TWD)).toBe(250);
    expect(await p.cbReserveOf("DEMO")).toBe(cbBefore - 250);
    expect((await p.reconcile()).ok).toBe(true);
  });

  it("reconciliation pauses the platform on a break (a mint that skipped the core posting)", async () => {
    const { p } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    // An L3 bug that calls the orchestrator directly, bypassing tokenize(): signed and final, but unbacked.
    await p.orchestrator.execute({ type: "MINT", asset: TOKEN.TWD, legs: [{ to: a.wallet, amount: 10 }], memo: "minted without core posting" });
    const rec = await p.reconcile();
    expect(rec.ok).toBe(false);
    expect(rec.rows.find((r) => r.asset === TOKEN.TWD)).toMatchObject({ supply: 10, ledgerSupply: 10, tokenReserve: 0 });
    expect(p.paused).toBe(true);
    await expect(p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 1 })).rejects.toThrow(/暫停/);
  });

  it("saga ①: a definite ledger refusal puts the deposit back", async () => {
    const { p, ledger, core } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    ledger.inject({ rejectNext: "LEDGER_ERROR" });
    await expect(p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 300, ref: "TKZ-SAGA" })).rejects.toMatchObject({ code: "LEDGER_ERROR" });
    expect((await p.account("DEMO", a.account)).balance).toBe(1000);
    expect(core.entries("TKZ-SAGA").map((e) => e.entry)).toEqual(["TO_TOKEN_RESERVE", "REVERSAL"]);
    expect((await p.reconcile()).ok).toBe(true);
  });

  it("every token movement carries a compliance proof and a key-pillar receipt", async () => {
    const { p, custody, compliance } = await platform();
    const a = await p.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
    await p.tokenize("t", { account: a.account, wallet: a.wallet, amount: 100, maker: "1000101", checker: "1000102" });
    const mint = custody.receipts.find((r) => r.tier === "T1m")!;
    expect(mint.approvers).toEqual(["1000101", "1000102"]);
    expect(mint.gateResults.map((g) => g.ok)).toEqual([true, true, true]);
    expect(compliance.decisions.some((d) => d.decisionHash === mint.ruleDecisionHash)).toBe(true);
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
