import { describe, expect, it } from "vitest";
import { Interface, Transaction } from "ethers";
import { AuditLog } from "../../src/audit/auditLog.js";
import { buildProgrammablePlatform } from "../../src/compose.js";
import { intentHash, LedgerIntent } from "../../src/ports/intent.js";
import { CustodyRefusal } from "../../src/ports/custody.js";
import type { UnsignedPayload } from "../../src/ports/ledger.js";
import { KEYS, TOKEN } from "../../src/platform/platform.js";
import { ProviderCustody } from "../../src/pillars/custody/providerCustody.js";
import { DfnsSigner } from "../../src/pillars/custody/remote/dfns.js";
import { UtilaSigner } from "../../src/pillars/custody/remote/utila.js";
import { DEPOSIT_TOKEN_V2_ABI, evmTokenDecoder, intentIdBytes32 } from "../../src/pillars/custody/evmDecoder.js";
import { FakeDfns } from "./fakes/fakeDfns.js";
import { FakeUtila } from "./fakes/fakeUtila.js";

const gate = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof CustodyRefusal) return `${e.gate}:${e.code}`;
    throw e;
  }
  return "signed";
};

/** Whole v4 platform with 支柱 K on Dfns: HSM for T0/T1/TC, Dfns MPC for T2/T3 (Ed25519). */
async function dfnsPlatform() {
  const dfns = new FakeDfns();
  const common = { authToken: dfns.token, credentialId: dfns.credentialId, credentialKey: dfns.credentialPem(), fetch: dfns.fetch, pollIntervalMs: 1 };
  const b = await buildProgrammablePlatform({
    audit: new AuditLog(),
    custody: (g) => new ProviderCustody({
      ...g,
      signers: [new DfnsSigner({ ...common, backend: "HSM", keyCreateExtras: { store: { kind: "Hsm" } } }), new DfnsSigner({ ...common, backend: "MPC" })],
    }),
  });
  const a = await b.platform.onboard({ id: "a", name: "A", kind: "CUSTOMER", deposit: 1000, tier: "STANDARD" });
  const intent: LedgerIntent = {
    intentId: "0190a000-0000-7000-8000-00000000000b", businessRef: "TEST-P1", type: "MINT", asset: TOKEN.TWD,
    legs: [{ from: "", to: a.wallet, amount: "100.00", scale: 2 }], valueTime: b.platform.now().toISOString(),
    expiresAt: new Date(b.platform.now().getTime() + 600_000).toISOString(), ruleDecisionHash: "cd".repeat(32), requiredCapabilities: ["TOKEN_BASIC"],
  };
  const payload = await b.ledger.prepare(intent);
  const h = intentHash(intent);
  const ok = [b.approvals.assertion("1000101", "MAKER", h), b.approvals.assertion("1000102", "CHECKER", h)];
  const req = (over: Record<string, unknown> = {}) => ({ requestId: "r-1", keyRef: KEYS.mint("DEMO"), payload, intent, approvals: ok, ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt, ...over });
  return { ...b, custody: b.custody as ProviderCustody, dfns, intent, payload, req };
}

describe("ProviderCustody × Dfns (HSM + MPC)", () => {
  it("provisions every platform key tier through Dfns, each call user-action signed", async () => {
    const f = await dfnsPlatform();
    expect(f.custody.placement(KEYS.mint("DEMO")).provider).toBe("dfns-hsm");
    expect(f.custody.placement(KEYS.ops).provider).toBe("dfns-mpc");
    expect((await f.custody.attest(KEYS.mint("DEMO"))).statement).toMatch(/Dfns key .* placement HSM, store Hsm/);
    expect(f.dfns.calls.filter((c) => c === "POST /auth/action").length).toBeGreaterThan(5);
  });

  it("MINT: three gates pass, Dfns HSM signs, signature verified locally and accepted by the ledger", async () => {
    const f = await dfnsPlatform();
    f.dfns.pendingPolls = 2; // Dfns policy holds it for approval, then signs
    const r = await f.custody.sign(f.req());
    expect(r.gateResults.map((g) => g.ok)).toEqual([true, true, true]);
    expect(f.custody.receipts.at(-1)).toMatchObject({ provider: "dfns-hsm", providerRef: expect.stringMatching(/^sig-/) });
    expect(await f.ledger.submit(f.payload, r.signatures)).toMatchObject({ duplicate: false });
  });

  it("a bank gate refusal never reaches the provider", async () => {
    const f = await dfnsPlatform();
    const before = f.dfns.calls.length;
    expect(await gate(f.custody.sign(f.req({ approvals: [] })))).toBe("1:MISSING_APPROVAL");
    expect(f.dfns.calls.length).toBe(before);
  });

  it("Dfns policy rejection → gate 3; a provider that signs another digest → refused after signing", async () => {
    const f = await dfnsPlatform();
    f.dfns.rejectNext = true;
    expect(await gate(f.custody.sign(f.req()))).toBe("3:PROVIDER_REJECTED");
    f.dfns.tamper = true;
    expect(await gate(f.custody.sign(f.req()))).toBe("2:PROVIDER_SIGNATURE_MISMATCH");
  });

  it("routing: issuance keys must be HSM, software keys are refused", async () => {
    const f = await dfnsPlatform();
    expect(await gate(f.custody.createKey({ keyRef: "k:x", tier: "T1m", algo: "ED25519", backend: "MPC", policyId: "POL-T1m" }))).toBe("3:WRONG_BACKEND");
    expect(await gate(f.custody.createKey({ keyRef: "k:y", tier: "T2", algo: "ED25519", backend: "SOFTWARE", policyId: "POL-T2" }))).toBe("3:SOFTWARE_KEY");
  });
});

// --- Utila MPC on an EVM ledger (DepositTokenV2) --------------------------------

const TOKEN_ADDR = "0x00000000000000000000000000000000000000A1";
const BOB = "0x00000000000000000000000000000000000000B0";
const iface = new Interface(DEPOSIT_TOKEN_V2_ABI);

async function utilaSetup() {
  const u = new FakeUtila();
  const now = new Date("2026-12-09T00:00:00Z");
  const parties: Record<string, string> = { bob: BOB };
  let custody!: ProviderCustody;
  custody = new ProviderCustody({
    clock: () => now,
    signers: [new UtilaSigner({ vaultId: u.vault, serviceAccountEmail: u.email, privateKey: u.pem(), networks: { "1337": "networks/besu-demo" }, fetch: u.fetch, pollIntervalMs: 1 })],
    decoders: [evmTokenDecoder({ chainId: 1337n, tokenOf: (a) => (a === "TWDTD" ? TOKEN_ADDR : undefined), addressOf: (p) => parties[p], signerAddressOf: (k) => custody.placement(k).address })],
  });
  const info = await custody.createKey({ keyRef: "k:T2:ops", tier: "T2", algo: "SECP256K1", backend: "MPC", policyId: "POL-T2" });
  const ops = custody.placement("k:T2:ops").address!;
  parties.ops = ops;
  const intent: LedgerIntent = {
    intentId: "0190a000-0000-7000-8000-0000000000c1", businessRef: "EVM-1", type: "TRANSFER", asset: "TWDTD",
    legs: [{ from: "ops", to: "bob", amount: "250.00", scale: 2 }], valueTime: now.toISOString(),
    expiresAt: new Date(now.getTime() + 600_000).toISOString(), ruleDecisionHash: "ab".repeat(32), requiredCapabilities: ["TOKEN_BASIC"],
  };
  const build = (amountMinor: bigint, nonce = 7) => {
    const tx = Transaction.from({
      type: 2, chainId: 1337n, nonce, gasLimit: 120_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n, to: TOKEN_ADDR, value: 0n,
      data: iface.encodeFunctionData("transferWithIntent", [intentIdBytes32(intent.intentId), BOB, amountMinor]),
    });
    const p: UnsignedPayload = {
      payloadId: "p1", intentId: intent.intentId, ledgerId: "besu-demo", family: "EVM", chainPayload: Buffer.from(tx.unsignedSerialized.slice(2), "hex").toString("base64"),
      digests: [tx.unsignedHash.slice(2)], algo: "SECP256K1", signerKeyRefs: ["k:T2:ops"], notBefore: now.toISOString(), expiresAt: intent.expiresAt, decodedIntent: intent,
    };
    return { tx, p };
  };
  const req = (payload: UnsignedPayload) => ({ requestId: "r-evm", keyRef: "k:T2:ops", payload, intent, approvals: [], ruleDecisionHash: intent.ruleDecisionHash, expiresAt: intent.expiresAt });
  return { u, custody, info, ops, intent, build, req };
}

describe("ProviderCustody × Utila (MPC, EVM)", () => {
  it("creates a wallet, proves possession, and binds its public key to the wallet address", async () => {
    const s = await utilaSetup();
    expect(s.info.algo).toBe("SECP256K1");
    expect(s.u.calls.filter((c) => c.endsWith("transactions:initiate")).length).toBe(1); // the PoP personal-sign
    expect((await s.custody.attest("k:T2:ops")).statement).toMatch(/Utila MPC wallet vaults\/v1\/wallets\//);
  });

  it("signs a DepositTokenV2 transferWithIntent via Utila (publish=false, pinned nonce/fees); the signed tx recovers to the wallet", async () => {
    const s = await utilaSetup();
    s.u.approvalPolls = 2; // Utila quorum approves after two polls
    const { tx, p } = s.build(25_000n);
    const r = await s.custody.sign(s.req(p));
    expect(r.gateResults.every((g) => g.ok)).toBe(true);
    expect(s.u.lastEvmRequest).toMatchObject({ publish: false, fromAddress: expect.stringMatching(/^vaults\/v1\/wallets\//), overrideParams: { nonce: "7", gasLimit: "120000" } });
    const sig = Buffer.from(r.signatures[0].signature, "base64");
    const signed = tx.clone();
    signed.signature = { r: "0x" + sig.subarray(0, 32).toString("hex"), s: "0x" + sig.subarray(32, 64).toString("hex"), v: sig[64] };
    expect(signed.from).toBe(s.ops);
  });

  it("gate 2: wrong amount in calldata is refused before Utila is called", async () => {
    const s = await utilaSetup();
    const before = s.u.calls.length;
    expect(await gate(s.custody.sign(s.req(s.build(2_500_000n).p)))).toBe("2:PAYLOAD_MISMATCH");
    expect(s.u.calls.length).toBe(before);
  });

  it("Utila signing a different nonce than pinned → refused; Utila decline → gate 3", async () => {
    const s = await utilaSetup();
    s.u.ownNonce = true;
    expect(await gate(s.custody.sign(s.req(s.build(25_000n).p)))).toBe("2:PROVIDER_SIGNATURE_MISMATCH");
    s.u.ownNonce = false;
    s.u.declineNext = true;
    expect(await gate(s.custody.sign(s.req(s.build(25_000n).p)))).toBe("3:PROVIDER_DECLINED");
  });

  it("Utila cannot hold Ed25519 / Canton keys (routes them elsewhere or refuses)", async () => {
    const s = await utilaSetup();
    expect(await gate(s.custody.createKey({ keyRef: "k:T2:canton", tier: "T2", algo: "ED25519", backend: "MPC", policyId: "POL-T2" }))).toBe("3:NO_PROVIDER");
  });
});
