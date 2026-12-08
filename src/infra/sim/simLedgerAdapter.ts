import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { fromMinor, LedgerIntent, toMinor } from "../../ports/intent.js";
import {
  AccountSpec,
  AdapterHealth,
  AssetSpec,
  Capability,
  ContractRole,
  FinalityEvent,
  KeyBinding,
  LedgerDescriptor,
  LedgerEvent,
  LedgerMove,
  LedgerPort,
  LedgerRefusal,
  NativeAccountRef,
  NativeAssetRef,
  RejectReason,
  Signature,
  SubmitReceipt,
  UnsignedPayload,
} from "../../ports/ledger.js";
import { canonicalJson } from "../../util.js";

/**
 * Sim Adapter — L1 基礎設施, the in-memory ledger behind LedgerPort.
 *
 * Replaces both v2 ledger interfaces (chains/types ChainAdapter for the sim
 * part, and PR 7's ProgrammableLedger): one adapter, the same
 * prepare → sign → submit → track contract every real adapter implements.
 *
 * It also plays the L2 contracts for the simulator: the TOKEN contract with
 * five separate roles (MINTER / BURNER / FREEZER / PAUSER / UPGRADER), the
 * IDENTITY allowlist guardrail, supply caps, freeze and pause — enforced at
 * submit time against the signatures, so a wrong key is refused on-ledger
 * just like a real contract would (D-4: no relayer, no EIP-712; the role is
 * bound to the key).
 *
 * Native transaction = canonical JSON of the ops, base64. Digest = SHA-256
 * of those bytes. Signatures: Ed25519 (node:crypto).
 */

interface AssetState {
  spec: AssetSpec;
  scale: number;
  supply: bigint;
  cap?: bigint;
  paused: boolean;
}

interface AccountState {
  spec: AccountSpec;
  nativeId: string;
  frozen: boolean;
}

interface AllowEntry {
  until: string;
  perTxLimit?: bigint; // minor units of the asset being moved, per asset scale
}

interface NativeOp {
  op: "MINT" | "BURN" | "XFER" | "ALLOW" | "DISALLOW" | "FREEZE" | "UNFREEZE" | "PAUSE" | "UNPAUSE";
  asset?: string;
  from?: string;
  to?: string;
  /** minor units, decimal string */
  minor?: string;
  account?: string;
  until?: string;
  perTxLimit?: string;
}

interface NativeTx {
  v: 1;
  ledgerId: string;
  intentId: string;
  type: LedgerIntent["type"];
  ops: NativeOp[];
  contract?: LedgerIntent["contract"];
  signers: string[];
  expiresAt: string;
  memo?: string;
}

export interface SimFault {
  /** Reject the next submit with this reason (after signature checks). */
  rejectNext?: RejectReason;
  /** Mark the next submit as EXPIRED (never applied). */
  expireNext?: boolean;
}

const B64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const UNB64 = (s: string) => Buffer.from(s, "base64").toString("utf8");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

export class SimLedgerAdapter implements LedgerPort {
  private readonly assets = new Map<string, AssetState>();
  private readonly accounts = new Map<string, AccountState>();
  private readonly bal = new Map<string, Map<string, bigint>>();
  private readonly allow = new Map<string, AllowEntry>(); // party -> entry (IDENTITY contract)
  private readonly executed = new Map<string, string>(); // intentId -> ledgerRef
  private readonly finality = new Map<string, FinalityEvent[]>();
  private readonly log: LedgerEvent[] = [];
  private prev = "0".repeat(64);
  private fault: SimFault = {};

  constructor(
    private readonly opts: { ledgerId?: string; clock?: () => Date; capabilities?: Capability[] } = {},
  ) {}

  private now(): Date {
    return (this.opts.clock ?? (() => new Date()))();
  }

  get ledgerId(): string {
    return this.opts.ledgerId ?? "sim-1";
  }

  describe(): LedgerDescriptor {
    return {
      ledgerId: this.ledgerId,
      family: "SIM",
      network: "in-memory",
      capabilities: this.opts.capabilities ?? [
        "TOKEN_BASIC", "ALLOWLIST_ONCHAIN", "FREEZE_CLAWBACK", "ATOMIC_MULTI_LEG",
        "CONTRACT_ESCROW", "CONTRACT_SWAP", "CONTRACT_MANDATE", "CONTRACT_COLLATERAL", "POLICY_WRAPPER",
      ],
      finality: { model: "IMMEDIATE", typicalSec: 0 },
      signAlgos: ["ED25519"],
    };
  }

  /** Test / demo hook: inject a failure into the next submit (slide 9: 可注入延遲與故障). */
  inject(f: SimFault): void {
    this.fault = { ...f };
  }

  async bindAsset(spec: AssetSpec): Promise<NativeAssetRef> {
    const existing = this.assets.get(spec.asset);
    if (existing) {
      // Re-binding may only add roles (UPGRADER-governed changes are out of scope for the sim).
      existing.spec = { ...existing.spec, roles: { ...existing.spec.roles, ...spec.roles } };
    } else {
      this.assets.set(spec.asset, {
        spec,
        scale: spec.scale,
        supply: 0n,
        cap: spec.supplyCap !== undefined ? toMinor(spec.supplyCap, spec.scale) : undefined,
        paused: false,
      });
    }
    return { asset: spec.asset, ledgerId: this.ledgerId, nativeId: `sim-asset:${spec.asset}` };
  }

  async openAccount(spec: AccountSpec): Promise<NativeAccountRef> {
    if (!this.accounts.has(spec.party)) {
      this.accounts.set(spec.party, { spec, nativeId: `sim:${sha256(spec.controller.publicKey).slice(0, 16)}:${spec.party}`, frozen: false });
      this.bal.set(spec.party, new Map());
    }
    return { party: spec.party, nativeId: this.accounts.get(spec.party)!.nativeId };
  }

  // --- prepare ------------------------------------------------------------------------

  async prepare(intent: LedgerIntent): Promise<UnsignedPayload> {
    const caps = this.describe().capabilities;
    const missing = intent.requiredCapabilities.filter((c) => !caps.includes(c as Capability));
    if (missing.length) throw new LedgerRefusal("CAPABILITY_MISSING", `ledger ${this.ledgerId} lacks ${missing.join(", ")}`);
    if (Date.parse(intent.expiresAt) <= this.now().getTime()) throw new LedgerRefusal("EXPIRED", "intent already expired");

    const ops: NativeOp[] = [];
    const signers = new Set<string>();
    const assetOf = (a: string) => {
      const s = this.assets.get(a);
      if (!s) throw new LedgerRefusal("UNKNOWN_ASSET", `asset ${a} not bound on ${this.ledgerId}`);
      return s;
    };
    const acct = (p: string) => {
      const a = this.accounts.get(p);
      if (!a) throw new LedgerRefusal("UNKNOWN_ACCOUNT", `account ${p} not open on ${this.ledgerId}`);
      return a;
    };
    const role = (a: AssetState, r: ContractRole): KeyBinding => {
      const k = a.spec.roles[r];
      if (!k) throw new LedgerRefusal("ROLE_MISSING", `${a.spec.asset} has no ${r}`);
      return k;
    };

    if (intent.contract && ["IDENTITY", "GOVERNANCE"].includes(intent.contract.specId)) {
      // Allowlist and governance calls: no token legs.
      const a = assetOf(intent.asset);
      const c = intent.contract;
      const opMap: Record<string, NativeOp["op"]> = { allow: "ALLOW", disallow: "DISALLOW", freeze: "FREEZE", unfreeze: "UNFREEZE", pause: "PAUSE", unpause: "UNPAUSE" };
      const op = opMap[c.call];
      if (!op) throw new LedgerRefusal("INVALID_INTENT", `unknown ${c.specId} call ${c.call}`);
      if (op === "ALLOW" || op === "DISALLOW" || op === "FREEZE" || op === "UNFREEZE") {
        acct(c.args.account);
        ops.push({ op, asset: a.spec.asset, account: c.args.account, until: c.args.until, perTxLimit: c.args.perTxLimit });
        signers.add(role(a, "FREEZER").keyRef);
      } else {
        ops.push({ op, asset: a.spec.asset });
        signers.add(role(a, op === "PAUSE" ? "PAUSER" : "UPGRADER").keyRef);
      }
    } else {
      if (!intent.legs.length) throw new LedgerRefusal("INVALID_INTENT", "no legs");
      for (const l of intent.legs) {
        const a = assetOf(l.asset ?? intent.asset);
        if (l.scale !== a.scale) throw new LedgerRefusal("INVALID_INTENT", `scale ${l.scale} ≠ ${a.scale} for ${a.spec.asset}`);
        const minor = toMinor(l.amount, l.scale);
        if (minor <= 0n) throw new LedgerRefusal("INVALID_INTENT", "amount must be positive");
        if (intent.type === "MINT") {
          acct(l.to);
          ops.push({ op: "MINT", asset: a.spec.asset, to: l.to, minor: minor.toString() });
          signers.add(role(a, "MINTER").keyRef);
        } else if (intent.type === "BURN") {
          acct(l.from);
          ops.push({ op: "BURN", asset: a.spec.asset, from: l.from, minor: minor.toString() });
          signers.add(role(a, "BURNER").keyRef);
        } else {
          if (l.from === l.to) throw new LedgerRefusal("INVALID_INTENT", "from = to");
          const f = acct(l.from);
          acct(l.to);
          ops.push({ op: "XFER", asset: a.spec.asset, from: l.from, to: l.to, minor: minor.toString() });
          signers.add(f.spec.controller.keyRef);
        }
      }
      if (intent.type === "TRANSFER" && intent.legs.length !== 1) throw new LedgerRefusal("INVALID_INTENT", "TRANSFER has exactly one leg");
    }

    const tx: NativeTx = {
      v: 1,
      ledgerId: this.ledgerId,
      intentId: intent.intentId,
      type: intent.type,
      ops,
      contract: intent.contract,
      signers: [...signers].sort(),
      expiresAt: intent.expiresAt,
      memo: intent.memo,
    };
    const bytes = canonicalJson(tx);
    const digest = sha256(Buffer.from(bytes, "utf8"));
    return {
      payloadId: randomUUID(),
      intentId: intent.intentId,
      ledgerId: this.ledgerId,
      family: "SIM",
      chainPayload: B64(bytes),
      digests: tx.signers.map(() => digest),
      algo: "ED25519",
      signerKeyRefs: tx.signers,
      notBefore: this.now().toISOString(),
      expiresAt: intent.expiresAt,
      decodedIntent: intent,
    };
  }

  // --- submit -------------------------------------------------------------------------

  async submit(p: UnsignedPayload, signatures: Signature[]): Promise<SubmitReceipt> {
    const done = this.executed.get(p.intentId);
    if (done) return { intentId: p.intentId, ledgerRef: done, duplicate: true };
    const ev = (state: FinalityEvent["state"], extra: Partial<FinalityEvent> = {}) => {
      const list = this.finality.get(p.intentId) ?? [];
      list.push({ intentId: p.intentId, state, at: this.now().toISOString(), ...extra });
      this.finality.set(p.intentId, list);
    };
    const reject = (reason: RejectReason, detail: string): SubmitReceipt => {
      ev("REJECTED", { reason, detail });
      return { intentId: p.intentId, ledgerRef: "", duplicate: false };
    };
    ev("SUBMITTED");

    const bytes = UNB64(p.chainPayload);
    const tx = JSON.parse(bytes) as NativeTx;
    const digest = sha256(Buffer.from(bytes, "utf8"));
    if (tx.intentId !== p.intentId || tx.ledgerId !== this.ledgerId) return reject("INVALID_INTENT", "payload does not match intent / ledger");
    if (Date.parse(tx.expiresAt) <= this.now().getTime() || this.fault.expireNext) {
      this.fault.expireNext = false;
      ev("EXPIRED", { reason: "EXPIRED", detail: "payload expired before inclusion" });
      return { intentId: p.intentId, ledgerRef: "", duplicate: false };
    }
    // Every required signer must have signed this exact digest with its registered key.
    for (const keyRef of tx.signers) {
      const s = signatures.find((x) => x.keyRef === keyRef);
      const pub = this.publicKeyOf(keyRef);
      if (!s || !pub) return reject("BAD_SIGNATURE", `missing signature for ${keyRef}`);
      const ok = verify(null, Buffer.from(digest, "hex"), createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" }), Buffer.from(s.signature, "base64"));
      if (!ok) return reject("BAD_SIGNATURE", `bad signature for ${keyRef}`);
    }
    if (this.fault.rejectNext) {
      const r = this.fault.rejectNext;
      this.fault.rejectNext = undefined;
      return reject(r, "injected fault");
    }

    // Contract-side checks against a scratch copy: all ops apply or none.
    const scratch = new Map<string, bigint>();
    const k = (party: string, asset: string) => `${party}\u0000${asset}`;
    const get = (party: string, asset: string) => scratch.get(k(party, asset)) ?? this.bal.get(party)?.get(asset) ?? 0n;
    const supplyDelta = new Map<string, bigint>();
    const allowChanges: Array<() => void> = [];
    for (const op of tx.ops) {
      const a = op.asset ? this.assets.get(op.asset) : undefined;
      if (op.asset && !a) return reject("UNKNOWN_ASSET", op.asset);
      const minor = op.minor ? BigInt(op.minor) : 0n;
      if (a?.paused && op.op !== "UNPAUSE") return reject("PAUSED", `${a.spec.asset} is paused`);
      switch (op.op) {
        case "MINT": {
          const why = this.receiverRefusal(op.to!, a!, minor);
          if (why) return reject(why.reason, why.detail);
          const next = a!.supply + (supplyDelta.get(a!.spec.asset) ?? 0n) + minor;
          if (a!.cap !== undefined && next > a!.cap) return reject("SUPPLY_CAP", `${a!.spec.asset} cap exceeded`);
          supplyDelta.set(a!.spec.asset, (supplyDelta.get(a!.spec.asset) ?? 0n) + minor);
          scratch.set(k(op.to!, op.asset!), get(op.to!, op.asset!) + minor);
          break;
        }
        case "BURN": {
          if (this.accounts.get(op.from!)?.frozen) return reject("FROZEN", `${op.from} is frozen`);
          const have = get(op.from!, op.asset!);
          if (have < minor) return reject("INSUFFICIENT_BALANCE", `${op.from} has ${fromMinor(have, a!.scale)} ${op.asset}`);
          scratch.set(k(op.from!, op.asset!), have - minor);
          supplyDelta.set(a!.spec.asset, (supplyDelta.get(a!.spec.asset) ?? 0n) - minor);
          break;
        }
        case "XFER": {
          if (this.accounts.get(op.from!)?.frozen) return reject("FROZEN", `${op.from} is frozen`);
          const why = this.receiverRefusal(op.to!, a!, minor);
          if (why) return reject(why.reason, why.detail);
          const have = get(op.from!, op.asset!);
          if (have < minor) return reject("INSUFFICIENT_BALANCE", `${op.from} has ${fromMinor(have, a!.scale)} ${op.asset}`);
          scratch.set(k(op.from!, op.asset!), have - minor);
          scratch.set(k(op.to!, op.asset!), get(op.to!, op.asset!) + minor);
          break;
        }
        case "ALLOW":
          allowChanges.push(() => this.allow.set(op.account!, { until: op.until ?? "9999-12-31T00:00:00.000Z", perTxLimit: op.perTxLimit !== undefined ? BigInt(op.perTxLimit) : undefined }));
          break;
        case "DISALLOW":
          allowChanges.push(() => this.allow.delete(op.account!));
          break;
        case "FREEZE":
        case "UNFREEZE":
          allowChanges.push(() => (this.accounts.get(op.account!)!.frozen = op.op === "FREEZE"));
          break;
        case "PAUSE":
        case "UNPAUSE":
          allowChanges.push(() => (a!.paused = op.op === "PAUSE"));
          break;
      }
    }

    // Apply.
    for (const [key, v] of scratch) {
      const [party, asset] = key.split("\u0000");
      const m = this.bal.get(party)!;
      if (v === 0n) m.delete(asset);
      else m.set(asset, v);
    }
    for (const [asset, d] of supplyDelta) this.assets.get(asset)!.supply += d;
    allowChanges.forEach((f) => f());

    const at = this.now().toISOString();
    const ledgerRef = "0x" + sha256(this.prev + bytes);
    this.prev = ledgerRef.slice(2);
    const moves: LedgerMove[] = tx.ops
      .filter((o) => o.op === "MINT" || o.op === "BURN" || o.op === "XFER")
      .map((o) => ({ asset: o.asset!, from: o.from, to: o.to, amount: fromMinor(BigInt(o.minor!), this.assets.get(o.asset!)!.scale) }));
    this.log.push({ cursor: String(this.log.length + 1), ledgerRef, intentId: tx.intentId, type: tx.type, moves, contract: tx.contract, memo: tx.memo, at });
    this.executed.set(p.intentId, ledgerRef);
    ev("INCLUDED", { ledgerRef });
    ev("FINAL", { ledgerRef });
    return { intentId: p.intentId, ledgerRef, duplicate: false };
  }

  /** IDENTITY guardrail: allowlisted assets only reach allowlisted, unexpired, within-limit accounts. */
  private receiverRefusal(party: string, a: AssetState, minor: bigint): { reason: RejectReason; detail: string } | undefined {
    const acct = this.accounts.get(party);
    if (!acct) return { reason: "UNKNOWN_ACCOUNT", detail: party };
    if (acct.frozen) return { reason: "FROZEN", detail: `${party} is frozen` };
    if (!a.spec.allowlisted || acct.spec.system) return undefined;
    const e = this.allow.get(party);
    if (!e) return { reason: "NOT_ALLOWLISTED", detail: `${party} is not on the ${a.spec.asset} allowlist` };
    if (Date.parse(e.until) < this.now().getTime()) return { reason: "NOT_ALLOWLISTED", detail: `${party} credential expired on-chain` };
    if (e.perTxLimit !== undefined && minor > e.perTxLimit * 10n ** BigInt(a.scale)) return { reason: "NOT_ALLOWLISTED", detail: `${party} per-transaction limit exceeded` };
    return undefined;
  }

  private publicKeyOf(keyRef: string): string | undefined {
    for (const a of this.assets.values()) for (const k of Object.values(a.spec.roles)) if (k?.keyRef === keyRef) return k.publicKey;
    for (const a of this.accounts.values()) if (a.spec.controller.keyRef === keyRef) return a.spec.controller.publicKey;
    return undefined;
  }

  // --- track / query --------------------------------------------------------------

  async *track(intentId: string): AsyncIterable<FinalityEvent> {
    for (const e of this.finality.get(intentId) ?? []) yield e;
  }

  async balanceOf(party: string, asset: string): Promise<string> {
    const a = this.assets.get(asset);
    if (!a) throw new LedgerRefusal("UNKNOWN_ASSET", asset);
    return fromMinor(this.bal.get(party)?.get(asset) ?? 0n, a.scale);
  }

  async supplyOf(asset: string): Promise<string> {
    const a = this.assets.get(asset);
    if (!a) throw new LedgerRefusal("UNKNOWN_ASSET", asset);
    return fromMinor(a.supply, a.scale);
  }

  async isExecuted(intentId: string): Promise<boolean> {
    return this.executed.has(intentId);
  }

  async *events(cursor?: string): AsyncIterable<LedgerEvent> {
    const from = cursor ? Number(cursor) : 0;
    for (const e of this.log.slice(from)) yield e;
  }

  async health(): Promise<AdapterHealth> {
    return { ok: true, height: String(this.log.length) };
  }
}
