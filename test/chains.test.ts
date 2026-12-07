import { describe, expect, it } from "vitest";
import { Wallet } from "ethers";
import { buildSignedInstruction } from "../src/chains/instruction.js";
import { besuProfile, cantonProfile } from "../src/chains/profile.js";
import { LocalKeySigner } from "../src/chains/signer.js";
import { ROLE_ALL, SimBesuAdapter } from "../src/chains/sim/besuSim.js";
import { SimCantonAdapter } from "../src/chains/sim/cantonSim.js";
import { ChainRouter } from "../src/chains/router.js";
import { signerRoles } from "../src/chains/verify.js";
import { INTENT } from "../src/chains/types.js";
import { deriveInstructionId, recoverCsiSigner } from "../src/chains/csi.js";
import { toDamlDecimal, fromDamlDecimal } from "../src/chains/canton/decimal.js";
import { simCantonParty } from "../src/domain/wallets.js";

const signer = new LocalKeySigner();
const bp = besuProfile({ settlementContract: "0x5e771e0000000000000000000000000000000001", tokenAddress: "0x70ce000000000000000000000000000000000002" });
const issuer = simCantonParty("DemoBank");
const cp = cantonProfile({ issuerParty: issuer, symbol: "TWDTD" });
const hqB = Wallet.createRandom().address;
const hqC = simCantonParty("DemoHQ");
const brC = simCantonParty("DemoBranchEast");

describe("CSI v2", () => {
  it("signs one envelope that recovers to the bank key on both chains, in separate domains", async () => {
    const a = await buildSignedInstruction({ profile: bp, intent: INTENT.MINT_ONLY, to: hqB, amountRaw: 10n, reference: { r: 1 } }, signer);
    const b = await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 10n, reference: { r: 1 } }, signer);
    expect(recoverCsiSigner(a.csi, a.verifyingContract, a.signature)).toBe(signer.address());
    expect(recoverCsiSigner(b.csi, b.verifyingContract, b.signature)).toBe(signer.address());
    expect(a.csi.chainId).not.toBe(b.csi.chainId);
    expect(deriveInstructionId(a.csi)).toBe(a.csi.instructionId);
  });
});

describe("Besu simulator (SettlementConsumer semantics)", () => {
  const mk = () => new SimBesuAdapter(bp, new Map([[signer.address(), ROLE_ALL]]));

  it("settles once and is idempotent on instructionId", async () => {
    const besu = mk();
    const i = await buildSignedInstruction({ profile: bp, intent: INTENT.MINT_ONLY, to: hqB, amountRaw: 100n, reference: {} }, signer);
    const r1 = await besu.submit(i);
    const r2 = await besu.submit(i);
    expect(r2).toEqual({ chainRef: r1.chainRef, alreadyExecuted: true });
    expect(await besu.totalSupply()).toBe(100n);
  });

  it("rejects an unregistered signer, a tampered amount and an expired CSI", async () => {
    const besu = mk();
    const rogue = new LocalKeySigner();
    const bad = await buildSignedInstruction({ profile: bp, intent: INTENT.MINT_ONLY, to: hqB, amountRaw: 1n, reference: {} }, rogue);
    await expect(besu.submit(bad)).rejects.toThrow(/not authorized/);
    const ok = await buildSignedInstruction({ profile: bp, intent: INTENT.MINT_ONLY, to: hqB, amountRaw: 1n, reference: {} }, signer);
    await expect(besu.submit({ ...ok, csi: { ...ok.csi, amount: 1_000n } })).rejects.toThrow(/instructionId mismatch/);
    const old = await buildSignedInstruction({ profile: bp, intent: INTENT.MINT_ONLY, to: hqB, amountRaw: 1n, reference: {}, now: 1_000 }, signer);
    await expect(besu.submit(old)).rejects.toThrow(/expired/);
  });

  it("rejects a Canton-signed CSI (domain separation)", async () => {
    const besu = mk();
    const c = await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 1n, reference: {} }, signer);
    await expect(besu.submit({ ...c, chain: "BESU" })).rejects.toThrow(/chainId/);
  });
});

describe("Canton simulator (DepositToken semantics)", () => {
  const mk = (actAs = [issuer, hqC, brC]) =>
    new SimCantonAdapter({ profile: cp, issuerParty: issuer, relayerActAs: new Set(actAs), accounts: new Set([hqC, brC]), kyc: new Set([hqC, brC]), supplyCap: 1_000n, signerRoles: signerRoles([[signer.address(), ROLE_ALL]]) });

  it("mints, transfers with change (UTXO) and burns", async () => {
    const c = mk();
    const s = (intent: any, from: string | undefined, to: string | undefined, amt: bigint) =>
      buildSignedInstruction({ profile: cp, intent, from, to, amountRaw: amt, reference: { amt: String(amt) } }, signer).then((i) => c.submit(i));
    await s(INTENT.MINT_ONLY, undefined, hqC, 120n);
    await s(INTENT.BURN_AND_MINT, hqC, brC, 100n);
    expect(await c.balanceOf(hqC)).toBe(20n);
    expect(c.holdingCount(hqC)).toBe(1);
    await s(INTENT.BURN_ONLY, brC, undefined, 60n);
    expect(await c.totalSupply()).toBe(60n);
  });

  it("enforces supplyCap, actAs rights and onboarding", async () => {
    const c = mk([issuer, hqC]);
    const sign = (intent: any, from: string | undefined, to: string | undefined, amt: bigint) =>
      buildSignedInstruction({ profile: cp, intent, from, to, amountRaw: amt, reference: {} }, signer);
    await expect(c.submit(await sign(INTENT.MINT_ONLY, undefined, hqC, 2_000n))).rejects.toThrow(/supplyCap/);
    await c.submit(await sign(INTENT.MINT_ONLY, undefined, hqC, 10n));
    await expect(c.submit(await sign(INTENT.BURN_AND_MINT, hqC, brC, 5n))).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(c.submit(await sign(INTENT.MINT_ONLY, undefined, simCantonParty("DemoBranchSouth"), 1n))).rejects.toThrow(/NOT_FOUND/);
  });

  it("rejects native ids that do not match the signed CSI", async () => {
    const c = mk();
    const i = await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 1n, reference: {} }, signer);
    await expect(c.submit({ ...i, native: { ...i.native, to: brC } })).rejects.toThrow(/does not match/);
  });

  it("rejects a CSI signed by a key that is not a bank key, or edited after signing", async () => {
    const c = mk();
    const stranger = new LocalKeySigner("0x" + "77".repeat(32));
    const forged = await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 1n, reference: {} }, stranger);
    await expect(c.submit(forged)).rejects.toThrow(/not authorized for intent 0/);
    const good = await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 1n, reference: {} }, signer);
    await expect(c.submit({ ...good, csi: { ...good.csi, amount: 999n } })).rejects.toThrow(/instructionId/);
    expect(await c.totalSupply()).toBe(0n);
  });

  it("enforces per-intent signer roles (redeem-only key cannot mint)", async () => {
    const c = new SimCantonAdapter({
      profile: cp, issuerParty: issuer, relayerActAs: new Set([issuer, hqC, brC]), accounts: new Set([hqC, brC]), kyc: new Set([hqC, brC]),
      supplyCap: 1_000n, signerRoles: signerRoles([[signer.address(), 1 << INTENT.BURN_ONLY]]),
    });
    const mint = await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 1n, reference: {} }, signer);
    await expect(c.submit(mint)).rejects.toThrow(/not authorized for intent 0/);
  });
});

describe("Chain Router", () => {
  it("dispatches on the CSI chain field", async () => {
    const besu = new SimBesuAdapter(bp, new Map([[signer.address(), ROLE_ALL]]));
    const canton = new SimCantonAdapter({ profile: cp, issuerParty: issuer, relayerActAs: new Set([issuer]), accounts: new Set([hqC]), kyc: new Set(), supplyCap: 10n ** 30n, signerRoles: signerRoles([[signer.address(), ROLE_ALL]]) });
    const router = new ChainRouter({ BESU: { adapter: besu, profile: bp }, CANTON: { adapter: canton, profile: cp } });
    await router.submit(await buildSignedInstruction({ profile: cp, intent: INTENT.MINT_ONLY, to: hqC, amountRaw: 7n, reference: {} }, signer));
    expect(await canton.totalSupply()).toBe(7n);
    expect(await besu.totalSupply()).toBe(0n);
  });
});

describe("Daml decimal conversion", () => {
  it("round-trips and refuses precision loss", () => {
    expect(toDamlDecimal(1_500_000_000_000_000_000n)).toBe("1.5");
    expect(fromDamlDecimal("1.5")).toBe(1_500_000_000_000_000_000n);
    expect(() => toDamlDecimal(1n)).toThrow();
  });
});
