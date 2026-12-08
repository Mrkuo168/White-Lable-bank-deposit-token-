import { describe, expect, it } from "vitest";
import { AuditLog } from "../../src/audit/auditLog.js";
import { buildProgrammablePlatform } from "../../src/compose.js";
import { intentHash, LedgerIntent } from "../../src/ports/intent.js";
import { CustodyRefusal } from "../../src/ports/custody.js";
import { KEYS, TOKEN } from "../../src/platform/platform.js";
import { DevCustody } from "../../src/pillars/custody/devCustody.js";
import { DemoApprovals } from "../../src/apps/demoApprovals.js";

/** Key pillar (slides 14–17): three gates, five powers, approval-bound signing. */
async function fixture() {
  const b = await buildProgrammablePlatform({ audit: new AuditLog() });
  const a = await b.platform.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
  const intent: LedgerIntent = {
    intentId: "0190a000-0000-7000-8000-00000000000a", businessRef: "TEST-1", type: "MINT", asset: TOKEN.TWD,
    legs: [{ from: "", to: a.wallet, amount: "100.00", scale: 2 }], valueTime: b.platform.now().toISOString(),
    expiresAt: new Date(b.platform.now().getTime() + 600_000).toISOString(), ruleDecisionHash: "cd".repeat(32), requiredCapabilities: ["TOKEN_BASIC"],
  };
  const payload = await b.ledger.prepare(intent);
  const h = intentHash(intent);
  const ok = [b.approvals.assertion("1000101", "MAKER", h), b.approvals.assertion("1000102", "CHECKER", h)];
  const req = (over: Partial<Parameters<typeof b.custody.sign>[0]> = {}) => ({ requestId: "r", keyRef: KEYS.mint("DEMO"), payload, intent, approvals: ok, ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt, ...over });
  return { ...b, a, intent, payload, h, ok, req };
}

const gate = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof CustodyRefusal) return `${e.gate}:${e.code}`;
    throw e;
  }
  return "signed";
};

describe("CustodyPort — DevCustody three gates", () => {
  it("signs a MINT with T1m after maker + checker device approvals; receipt records all three gates", async () => {
    const f = await fixture();
    const r = await f.custody.sign(f.req());
    expect(r.gateResults.map((g) => g.ok)).toEqual([true, true, true]);
    expect(f.payload.signerKeyRefs).toEqual([KEYS.mint("DEMO")]);
    expect(await f.ledger.submit(f.payload, r.signatures)).toMatchObject({ duplicate: false });
  });

  it("gate 1: missing checker, same person twice, approval for another intent, unknown device", async () => {
    const f = await fixture();
    expect(await gate(f.custody.sign(f.req({ approvals: [f.ok[0]] })))).toBe("1:MISSING_APPROVAL");
    expect(await gate(f.custody.sign(f.req({ approvals: [f.ok[0], f.approvals.assertion("1000101", "CHECKER", f.h)] })))).toBe("1:SOD");
    expect(await gate(f.custody.sign(f.req({ approvals: [f.ok[0], f.approvals.assertion("1000102", "CHECKER", "00".repeat(32))] })))).toBe("1:WRONG_INTENT");
    expect(await gate(f.custody.sign(f.req({ approvals: [f.ok[0], { ...f.ok[1], deviceKeyId: "dev:stolen" }] })))).toBe("1:UNKNOWN_DEVICE");
  });

  it("gate 2: a payload that does not do what was approved is refused (what you see is what you sign)", async () => {
    const f = await fixture();
    const evil = { ...f.intent, legs: [{ ...f.intent.legs[0], amount: "100000.00" }] };
    const evilPayload = await f.ledger.prepare(evil);
    // Approvals are for the honest intent; the L1 payload mints 1000× more.
    expect(await gate(f.custody.sign(f.req({ payload: { ...evilPayload, intentId: f.intent.intentId, decodedIntent: f.intent } })))).toMatch(/^2:PAYLOAD_MISMATCH/);
    // A key that is not a signer of this payload (T2 trying to sign a deposit-token MINT).
    expect(await gate(f.custody.sign(f.req({ keyRef: KEYS.ops })))).toBe("2:NOT_A_SIGNER");
  });

  it("gate 3: five powers — the redemption key cannot mint; compliance proof is mandatory; expiry", async () => {
    const f = await fixture();
    const p2 = { ...f.payload, signerKeyRefs: [KEYS.redeem("DEMO")] };
    // An L1 that names the redemption key as signer of a mint is already caught by the notary (gate 2)…
    expect(await gate(f.custody.sign(f.req({ keyRef: KEYS.redeem("DEMO"), payload: p2 })))).toMatch(/^2:PAYLOAD_MISMATCH/);
    // …and even with a decoder that trusts everything, the T1r policy refuses MINT (gate 3).
    const lax = new DevCustody({ decoders: [{ family: "SIM", compare: () => [] }], clock: () => f.platform.now() });
    await lax.createKey({ keyRef: "k:T1r:X", tier: "T1r", algo: "ED25519", backend: "SOFTWARE", policyId: "POL-T1r" });
    const devs = new DemoApprovals((d) => lax.registerDevice(d), () => f.platform.now());
    const appr = [devs.assertion("1000101", "MAKER", f.h), devs.assertion("1000102", "CHECKER", f.h)];
    expect(await gate(lax.sign(f.req({ keyRef: "k:T1r:X", payload: { ...f.payload, signerKeyRefs: ["k:T1r:X"] }, approvals: appr })))).toBe("3:TYPE_NOT_ALLOWED");
    expect(await gate(f.custody.sign(f.req({ ruleDecisionHash: "" })))).toBe("3:NO_COMPLIANCE_PROOF");
    f.platform.advance(3_600_000);
    // approvals re-signed "now" so only expiry fails
    const h = f.h;
    expect(await gate(f.custody.sign(f.req({ approvals: [f.approvals.assertion("1000101", "MAKER", h), f.approvals.assertion("1000102", "CHECKER", h)] })))).toBe("3:EXPIRED");
  });

  it("a revoked key refuses; attest() never claims to be an HSM", async () => {
    const f = await fixture();
    await f.custody.revoke(KEYS.mint("DEMO"), "test");
    expect(await gate(f.custody.sign(f.req()))).toBe("3:KEY_REVOKED");
    expect((await f.custody.attest(KEYS.ops)).statement).toMatch(/Not an HSM/);
  });

  it("an L1 that swapped the signer key is caught on-ledger (role bound to the T1m public key)", async () => {
    const f = await fixture();
    const r = await f.custody.sign(f.req());
    await f.ledger.submit(f.payload, r.signatures.map((s) => ({ ...s, keyRef: KEYS.ops })));
    let last;
    for await (const e of f.ledger.track(f.intent.intentId)) last = e;
    expect(last?.reason).toBe("BAD_SIGNATURE");
  });
});
