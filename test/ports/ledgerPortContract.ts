import { generateKeyPairSync, KeyObject, sign } from "node:crypto";
import { expect, it } from "vitest";
import { LedgerIntent, uuidv7 } from "../../src/ports/intent.js";
import { KeyBinding, LedgerPort, LedgerRefusal, Signature, UnsignedPayload } from "../../src/ports/ledger.js";

/**
 * LedgerPort contract test suite (SA/SD v4 slide 12: Adapter 認證測試集).
 * Every adapter must pass it before it may hold a real asset. Run it with a
 * factory that returns a fresh, empty ledger. Covers: idempotent resubmit,
 * expiry, allowlist refusal, wrong-role signature, tampered payload,
 * atomic all-or-nothing, freeze, supply = Σ balances, event replay.
 */
export interface Fixture {
  ledger: LedgerPort;
  /** Advance the ledger clock (for expiry). */
  advance?: (ms: number) => void;
}

interface TestKey extends KeyBinding {
  priv: KeyObject;
}

function key(ref: string): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { keyRef: ref, publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"), algo: "ED25519", priv: privateKey };
}

function signAll(p: UnsignedPayload, keys: TestKey[]): Signature[] {
  return p.signerKeyRefs.map((ref, i) => {
    const k = keys.find((x) => x.keyRef === ref);
    if (!k) throw new Error(`test has no key ${ref}`);
    return { keyRef: ref, algo: "ED25519", signature: sign(null, Buffer.from(p.digests[i], "hex"), k.priv).toString("base64") };
  });
}

async function finalState(l: LedgerPort, id: string) {
  let last;
  for await (const e of l.track(id)) last = e;
  return last;
}

export function ledgerPortContract(name: string, make: () => Promise<Fixture>) {
  const minter = key("k:minter");
  const burner = key("k:burner");
  const freezer = key("k:freezer");
  const pauser = key("k:pauser");
  const upgrader = key("k:upgrader");
  const holder = key("k:holder");
  const all = [minter, burner, freezer, pauser, upgrader, holder];

  const intent = (over: Partial<LedgerIntent>): LedgerIntent => ({
    intentId: uuidv7(), businessRef: `T-${Math.random().toString(36).slice(2)}`, type: "MINT", asset: "TKN", legs: [],
    valueTime: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
    ruleDecisionHash: "ab".repeat(32), requiredCapabilities: ["TOKEN_BASIC"], ...over,
  });
  const leg = (from: string, to: string, amount: string) => ({ from, to, amount, scale: 2 });

  async function setup() {
    const f = await make();
    const l = f.ledger;
    await l.bindAsset({ asset: "TKN", specId: "TOKEN", version: "1.0.0", scale: 2, allowlisted: true, roles: { MINTER: minter, BURNER: burner, FREEZER: freezer, PAUSER: pauser, UPGRADER: upgrader }, supplyCap: "1000.00" });
    for (const p of ["alice", "bob", "carol"]) await l.openAccount({ party: p, controller: holder });
    for (const p of ["alice", "bob"]) await run(l, intent({ type: "CONTRACT_CALL", contract: { specId: "IDENTITY", version: "1.0.0", call: "allow", args: { account: p } }, requiredCapabilities: ["ALLOWLIST_ONCHAIN"] }));
    return f;
  }

  async function run(l: LedgerPort, i: LedgerIntent, keys: TestKey[] = all) {
    const p = await l.prepare(i);
    const r = await l.submit(p, signAll(p, keys));
    return { p, r, final: await finalState(l, i.intentId) };
  }

  it(`${name}: describes itself with capabilities and finality`, async () => {
    const { ledger } = await make();
    const d = ledger.describe();
    expect(d.capabilities).toContain("TOKEN_BASIC");
    expect(d.signAlgos.length).toBeGreaterThan(0);
    expect((await ledger.health()).ok).toBe(true);
  });

  it(`${name}: prepare → sign → submit → FINAL; resubmit is idempotent`, async () => {
    const { ledger } = await setup();
    const i = intent({ legs: [leg("", "alice", "100.00")] });
    const { p, r, final } = await run(ledger, i);
    expect(p.signerKeyRefs).toEqual(["k:minter"]);
    expect(final?.state).toBe("FINAL");
    const again = await ledger.submit(p, signAll(p, all));
    expect(again).toMatchObject({ duplicate: true, ledgerRef: r.ledgerRef });
    expect(await ledger.balanceOf("alice", "TKN")).toBe("100.00");
    expect(await ledger.supplyOf("TKN")).toBe("100.00");
    expect(await ledger.isExecuted(i.intentId)).toBe(true);
  });

  it(`${name}: refuses a signature from a key that does not hold the role`, async () => {
    const { ledger } = await setup();
    const i = intent({ legs: [leg("", "alice", "1.00")] });
    const p = await ledger.prepare(i);
    const forged = signAll({ ...p, signerKeyRefs: ["k:burner"] }, all).map((s) => ({ ...s, keyRef: "k:minter" }));
    await ledger.submit(p, forged);
    expect((await finalState(ledger, i.intentId))?.reason).toBe("BAD_SIGNATURE");
    expect(await ledger.supplyOf("TKN")).toBe("0.00");
  });

  it(`${name}: a tampered payload no longer matches its signature`, async () => {
    const { ledger } = await setup();
    const i = intent({ legs: [leg("", "alice", "1.00")] });
    const p = await ledger.prepare(i);
    const sigs = signAll(p, all);
    const tampered = Buffer.from(Buffer.from(p.chainPayload, "base64").toString("utf8").replace('"100"', '"99999"')).toString("base64");
    await ledger.submit({ ...p, chainPayload: tampered }, sigs);
    expect((await finalState(ledger, i.intentId))?.state).toBe("REJECTED");
  });

  it(`${name}: allowlist guardrail refuses a non-allowlisted receiver`, async () => {
    const { ledger } = await setup();
    const i = intent({ legs: [leg("", "carol", "1.00")] });
    const { final } = await run(ledger, i);
    expect(final).toMatchObject({ state: "REJECTED", reason: "NOT_ALLOWLISTED" });
  });

  it(`${name}: supply cap is enforced on-ledger`, async () => {
    const { ledger } = await setup();
    const { final } = await run(ledger, intent({ legs: [leg("", "alice", "1000.01")] }));
    expect(final).toMatchObject({ state: "REJECTED", reason: "SUPPLY_CAP" });
  });

  it(`${name}: atomic intents are all-or-nothing`, async () => {
    const { ledger } = await setup();
    await run(ledger, intent({ legs: [leg("", "alice", "100.00")] }));
    const { final } = await run(ledger, intent({ type: "ATOMIC", legs: [leg("alice", "bob", "60.00"), leg("alice", "bob", "60.00")], requiredCapabilities: ["TOKEN_BASIC", "ATOMIC_MULTI_LEG"] }));
    expect(final).toMatchObject({ state: "REJECTED", reason: "INSUFFICIENT_BALANCE" });
    expect(await ledger.balanceOf("alice", "TKN")).toBe("100.00");
    expect(await ledger.balanceOf("bob", "TKN")).toBe("0.00");
  });

  it(`${name}: freeze stops a holder; pause stops the asset`, async () => {
    const { ledger } = await setup();
    await run(ledger, intent({ legs: [leg("", "alice", "10.00")] }));
    await run(ledger, intent({ type: "CONTRACT_CALL", contract: { specId: "IDENTITY", version: "1.0.0", call: "freeze", args: { account: "alice" } }, requiredCapabilities: ["ALLOWLIST_ONCHAIN"] }));
    expect((await run(ledger, intent({ type: "TRANSFER", legs: [leg("alice", "bob", "1.00")] }))).final?.reason).toBe("FROZEN");
    await run(ledger, intent({ type: "CONTRACT_CALL", contract: { specId: "GOVERNANCE", version: "1.0.0", call: "pause", args: {} } }));
    expect((await run(ledger, intent({ legs: [leg("", "bob", "1.00")] }))).final?.reason).toBe("PAUSED");
  });

  it(`${name}: refuses intents that need capabilities it does not declare, and expired intents`, async () => {
    const f = await setup();
    await expect(f.ledger.prepare(intent({ legs: [leg("", "alice", "1.00")], requiredCapabilities: ["PRIVACY_SUBTX", "CONFIDENTIAL_AMOUNT"] }))).rejects.toBeInstanceOf(LedgerRefusal);
    await expect(f.ledger.prepare(intent({ legs: [leg("", "alice", "1.00")], expiresAt: new Date(Date.now() - 1).toISOString() }))).rejects.toMatchObject({ reason: "EXPIRED" });
  });

  it(`${name}: replaying events rebuilds balances and supply = Σ balances`, async () => {
    const { ledger } = await setup();
    await run(ledger, intent({ legs: [leg("", "alice", "300.00")] }));
    await run(ledger, intent({ type: "TRANSFER", legs: [leg("alice", "bob", "120.50")] }));
    await run(ledger, intent({ type: "BURN", legs: [leg("bob", "", "20.50")] }));
    const bal = new Map<string, number>();
    for await (const e of ledger.events()) for (const m of e.moves) {
      const v = Math.round(Number(m.amount) * 100);
      if (m.from) bal.set(m.from, (bal.get(m.from) ?? 0) - v);
      if (m.to) bal.set(m.to, (bal.get(m.to) ?? 0) + v);
    }
    expect(bal.get("alice")).toBe(17950);
    expect(bal.get("bob")).toBe(10000);
    expect(await ledger.supplyOf("TKN")).toBe("279.50");
  });
}
