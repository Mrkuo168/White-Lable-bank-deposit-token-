import { describe, expect, it } from "vitest";
import { checker, maker, maker2, admin, auditor, testApp } from "./helpers.js";

const bal = async (app: any, id: string) => (await app.ops.walletBalances()).find((w: any) => w.id === id).balances;

describe("maker / checker operations", () => {
  it("seeds opening balances through the real path and reconciles", async () => {
    const app = await testApp();
    const rec = await app.ops.reconcile();
    expect(rec.ok).toBe(true);
    expect(rec.supply).toEqual({ BESU: 400_000_000, CANTON: 1_000_000_000 });
    expect(rec.liability).toBe(1_400_000_000);
    expect((await bal(app, "BR-EAST")).CANTON).toBe(180_000_000);
  });

  it.each(["CANTON", "BESU"] as const)("runs mint → allocate → transfer → redeem on %s with the invariant intact", async (chain) => {
    const app = await testApp();
    const before = await app.ops.reconcile();
    const run = async (body: any) => {
      const r = await app.ops.create(maker, { chain, ...body });
      const done = await app.ops.approve(checker, r.id, true);
      expect(done.status, done.error).toBe("SETTLED");
      expect(done.chainRef).toBeTruthy();
      return done;
    };
    const hq0 = (await bal(app, "HQ"))[chain];
    await run({ type: "MINT", toWallet: "HQ", amount: 70_000_000 });
    await run({ type: "ALLOCATE", fromWallet: "HQ", toWallet: "BR-WEST", amount: 30_000_000 });
    await run({ type: "TRANSFER", fromWallet: "BR-WEST", toWallet: "BR-NORTH", amount: 10_000_000 });
    await run({ type: "REDEEM", fromWallet: "BR-NORTH", amount: 4_000_000 });
    expect((await bal(app, "HQ"))[chain]).toBe(hq0 + 40_000_000);
    const rec = await app.ops.reconcile();
    expect(rec.ok).toBe(true);
    expect(rec.totalSupply).toBe(before.totalSupply + 66_000_000);
    expect(app.audit.verify().ok).toBe(true);
  });

  it("enforces segregation of duties: no self-approval, admin cannot act", async () => {
    const app = await testApp();
    const r = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 1_000 });
    const makerAsChecker = { ...maker, entitlements: [...maker.entitlements, "APPROVE" as const] };
    await expect(app.ops.approve(makerAsChecker, r.id, true)).rejects.toThrow(/本人/);
    await expect(app.ops.approve(admin, r.id, true)).rejects.toThrow(/權限/);
    await expect(app.ops.approve(auditor, r.id, true)).rejects.toThrow(/權限/);
    await expect(app.ops.create(checker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 1 })).rejects.toThrow(/權限/);
    await expect(app.ops.create(admin, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 1 })).rejects.toThrow(/權限/);
  });

  it("requires the step-up second factor to approve", async () => {
    const app = await testApp();
    const r = await app.ops.create(maker, { type: "MINT", chain: "BESU", toWallet: "HQ", amount: 1_000 });
    await expect(app.ops.approve(checker, r.id, false)).rejects.toThrow(/OTP/);
    expect(app.ops.get(r.id).status).toBe("PENDING_APPROVAL");
  });

  it("refuses and audits failed pre-checks", async () => {
    const app = await testApp();
    const refused = async (body: any, id: string) => {
      const err: any = await app.ops.create(maker, body).catch((e: any) => e);
      expect(err.code).toBe("PRECHECK_FAILED");
      expect(err.details.checks.find((c: any) => c.id === id).ok).toBe(false);
    };
    await refused({ type: "ALLOCATE", chain: "CANTON", fromWallet: "HQ", toWallet: "BR-SOUTH", amount: 1_000 }, "whitelist");
    await refused({ type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 600_000_000 }, "amount");
    await refused({ type: "MINT", chain: "CANTON", toWallet: "BR-EAST", amount: 1_000 }, "route");
    await refused({ type: "TRANSFER", chain: "CANTON", fromWallet: "BR-EAST", toWallet: "BR-WEST", amount: 200_000_000 }, "balance");
    await refused({ type: "TRANSFER", chain: "BESU", fromWallet: "BR-EAST", toWallet: "BR-WEST", amount: 1 }, "balance");
    await refused({ type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 12.5 }, "amount");
    expect(app.audit.list({ result: "REFUSED", action: "REQUEST_ALLOCATE" })).toHaveLength(1);
  });

  it("counts pending requests against the available balance (no double spend)", async () => {
    const app = await testApp();
    await app.ops.create(maker, { type: "TRANSFER", chain: "CANTON", fromWallet: "BR-EAST", toWallet: "BR-WEST", amount: 100_000_000 });
    await expect(
      app.ops.create(maker2, { type: "TRANSFER", chain: "CANTON", fromWallet: "BR-EAST", toWallet: "BR-NORTH", amount: 100_000_000 })
    ).rejects.toThrow(/預檢/);
  });

  it("checker can reject with a reason; maker can cancel own pending", async () => {
    const app = await testApp();
    const a = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5 });
    await expect(app.ops.reject(checker, a.id, "")).rejects.toThrow(/原因/);
    expect((await app.ops.reject(checker, a.id, "金額有誤")).status).toBe("REJECTED");
    await expect(app.ops.approve(checker, a.id, true)).rejects.toThrow(/待覆核/);
    const b = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5 });
    await expect(app.ops.cancel(maker2, b.id)).rejects.toThrow();
    expect((await app.ops.cancel(maker, b.id)).status).toBe("CANCELLED");
  });

  it("pauses intake and raises an alert when the invariant breaks", async () => {
    const app = await testApp();
    app.core.tamperLiability(1);
    const rec = await app.ops.reconcile();
    expect(rec.ok).toBe(false);
    expect(app.ops.intakePaused).toBe(true);
    expect(app.audit.list({ action: "INVARIANT_CHECK", result: "ALERT" })).toHaveLength(1);
    await expect(app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5 })).rejects.toThrow(/預檢/);
  });

  it("does not release the earmark when submission times out after the ledger applied it", async () => {
    const app = await testApp();
    const adapter: any = app.router.route("CANTON").adapter;
    const original = adapter.submit.bind(adapter);
    adapter.submit = async (i: any) => {
      await original(i);
      throw new Error("socket hang up");
    };
    const r = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5_000_000 });
    const done = await app.ops.approve(checker, r.id, true);
    expect(done.status).toBe("SETTLED");
    expect((await app.ops.reconcile()).ok).toBe(true);
  });

  it("keeps the earmark while a timed-out submission is unconfirmed", async () => {
    const app = await testApp();
    const adapter: any = app.router.route("CANTON").adapter;
    adapter.submit = async () => {
      throw new Error("request timed out");
    };
    const r = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5_000_000 });
    const pending = await app.ops.approve(checker, r.id, true);
    expect(pending.status).toBe("SUBMITTED");
    expect(app.core.snapshot().earmarked).toBe(5_000_000);
    expect((await app.ops.reconcile()).ok).toBe(true);
  });

  it("fails and releases the earmark on a definite ledger refusal", async () => {
    const app = await testApp();
    const r = await app.ops.create(maker, { type: "MINT", chain: "CANTON", toWallet: "HQ", amount: 5_000_000 });
    const adapter: any = app.router.route("CANTON").adapter;
    const { LedgerRejection } = await import("../src/chains/sim/cantonSim.js");
    adapter.submit = async () => {
      throw new LedgerRejection("FAILED_PRECONDITION", "supplyCap exceeded");
    };
    const done = await app.ops.approve(checker, r.id, true);
    expect(done.status).toBe("FAILED");
    expect(app.core.snapshot().earmarked).toBe(0);
  });
});
