import { createPublicKey, generateKeyPairSync, KeyObject, randomUUID, sign as edSign, timingSafeEqual, verify } from "node:crypto";
import { intentHash, LedgerIntent, toMinor } from "../../ports/intent.js";
import type { LedgerFamily } from "../../ports/ledger.js";
import {
  ApprovalEvidence,
  AttestationReport,
  CeremonyEvidence,
  CustodyPort,
  CustodyRefusal,
  GateResult,
  KeyInfo,
  KeySpec,
  KeyTier,
  SignRequest,
  SignResult,
} from "../../ports/custody.js";
import { PayloadDecoder, simDecoder } from "./decoders.js";

/**
 * DevCustody — 支柱 K, software implementation of CustodyPort for
 * development and the demo (R3 replaces it with SoftHSM, then a real HSM for
 * T0/T1 and an MPC cluster for T2/T3). Same three gates as production:
 *
 *   gate 1  approval evidence: device signatures (FIDO2 stand-in, Ed25519)
 *           over intentHash, by the roles the key policy requires
 *   gate 2  notarisation: own decoder per ledger family vs approved intent
 *   gate 3  key policy: tier ↔ intent type, per-intent limit, expiry,
 *           compliance decision hash present
 *
 * Keys are Ed25519 in process memory. attest() says so; never use for real value.
 */

export interface KeyPolicy {
  id: string;
  tiers: KeyTier[];
  intentTypes: LedgerIntent["type"][];
  /** Contract calls this tier may sign (specId[:call]); undefined = any. */
  contractCalls?: string[];
  /** Roles that must each be present (distinct approvers). */
  approvals: ApprovalEvidence["role"][];
  /** Above this per-intent total (whole units) the `approvalsAbove` set is required instead. */
  threshold?: number;
  approvalsAbove?: ApprovalEvidence["role"][];
  /** Hard per-intent cap, whole units. */
  maxPerIntent?: number;
}

/** Default policies, slide 15 (PwC three wallets + five powers). */
export const DEFAULT_POLICIES: KeyPolicy[] = [
  { id: "POL-T0", tiers: ["T0"], intentTypes: ["CONTRACT_CALL"], contractCalls: ["GOVERNANCE"], approvals: ["DUTY_OFFICER", "COMPLIANCE", "CHECKER"] },
  { id: "POL-T0e", tiers: ["T0e"], intentTypes: ["CONTRACT_CALL"], contractCalls: ["GOVERNANCE:pause"], approvals: ["DUTY_OFFICER"] },
  { id: "POL-T1m", tiers: ["T1m"], intentTypes: ["MINT"], approvals: ["MAKER", "CHECKER"], maxPerIntent: 5_000_000_000 },
  { id: "POL-T1r", tiers: ["T1r"], intentTypes: ["BURN"], approvals: ["MAKER", "CHECKER"], maxPerIntent: 5_000_000_000 },
  { id: "POL-TC", tiers: ["TC"], intentTypes: ["CONTRACT_CALL"], contractCalls: ["IDENTITY"], approvals: ["COMPLIANCE"] },
  {
    id: "POL-T2", tiers: ["T2"], intentTypes: ["TRANSFER", "ATOMIC", "CONTRACT_CALL", "MINT", "BURN"],
    contractCalls: ["ESCROW", "SWAP", "MANDATE", "COLLATERAL", "LOAN", "RECEIVABLE", "POLICY_WRAPPER"],
    approvals: [], threshold: 50_000_000, approvalsAbove: ["CHECKER"],
  },
  { id: "POL-T3", tiers: ["T3"], intentTypes: ["TRANSFER", "ATOMIC", "CONTRACT_CALL"], approvals: ["CLIENT"] },
];

interface Device {
  deviceKeyId: string;
  approverId: string;
  role: ApprovalEvidence["role"];
  publicKey: KeyObject;
}

interface Key {
  info: KeyInfo;
  priv: KeyObject;
}

export interface SignReceipt {
  receiptId: string;
  keyRef: string;
  tier: KeyTier;
  intentId: string;
  intentHash: string;
  ruleDecisionHash: string;
  approvers: string[];
  gateResults: GateResult[];
  signedAt: string;
}

export class DevCustody implements CustodyPort {
  private readonly keys = new Map<string, Key>();
  private readonly devices = new Map<string, Device>();
  private readonly decoders = new Map<LedgerFamily, PayloadDecoder>();
  private readonly policies: KeyPolicy[];
  readonly receipts: SignReceipt[] = [];

  constructor(opts: { policies?: KeyPolicy[]; decoders?: PayloadDecoder[]; clock?: () => Date; approvalMaxAgeMs?: number } = {}) {
    this.policies = opts.policies ?? DEFAULT_POLICIES;
    for (const d of opts.decoders ?? [simDecoder]) this.decoders.set(d.family, d);
    this.clock = opts.clock ?? (() => new Date());
    this.approvalMaxAgeMs = opts.approvalMaxAgeMs ?? 15 * 60_000;
  }

  private readonly clock: () => Date;
  private readonly approvalMaxAgeMs: number;

  /** Registers an approver device (L4 FIDO2 authenticator stand-in). */
  registerDevice(d: { deviceKeyId: string; approverId: string; role: ApprovalEvidence["role"]; publicKey: string }): void {
    this.devices.set(d.deviceKeyId, { ...d, publicKey: createPublicKey({ key: Buffer.from(d.publicKey, "base64"), format: "der", type: "spki" }) });
  }

  async createKey(spec: KeySpec): Promise<KeyInfo> {
    const existing = this.keys.get(spec.keyRef);
    if (existing) return existing.info;
    if (spec.algo !== "ED25519") throw new Error(`DevCustody supports ED25519 only (asked ${spec.algo})`);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const info: KeyInfo = {
      ...spec,
      publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
      createdAt: this.clock().toISOString(),
      revoked: false,
    };
    this.keys.set(spec.keyRef, { info, priv: privateKey });
    return info;
  }

  async publicKey(keyRef: string): Promise<string> {
    return this.key(keyRef).info.publicKey;
  }

  keyInfo(keyRef: string): KeyInfo {
    return this.key(keyRef).info;
  }

  private key(keyRef: string): Key {
    const k = this.keys.get(keyRef);
    if (!k) throw new CustodyRefusal(3, "UNKNOWN_KEY", `unknown key ${keyRef}`);
    return k;
  }

  policyFor(tier: KeyTier): KeyPolicy {
    const p = this.policies.find((x) => x.tiers.includes(tier));
    if (!p) throw new CustodyRefusal(3, "NO_POLICY", `no policy for ${tier}`);
    return p;
  }

  /** Roles gate 1 will require for this key and intent (L3 uses it to ask L4 for approvals). */
  requiredApprovals(keyRef: string, intent: LedgerIntent): ApprovalEvidence["role"][] {
    const pol = this.policyFor(this.key(keyRef).info.tier);
    return pol.threshold !== undefined && total(intent) > pol.threshold ? pol.approvalsAbove ?? pol.approvals : pol.approvals;
  }

  async sign(req: SignRequest): Promise<SignResult> {
    const k = this.key(req.keyRef);
    const pol = this.policyFor(k.info.tier);
    const now = this.clock();
    const results: GateResult[] = [];
    const refuse = (gate: 1 | 2 | 3, code: string, detail: string): never => {
      results.push({ gate, ok: false, detail });
      throw new CustodyRefusal(gate, code, `gate ${gate}: ${detail}`);
    };

    // Gate 1 — approval evidence.
    const hash = intentHash(req.intent);
    const need = this.requiredApprovals(req.keyRef, req.intent);
    const seen = new Map<ApprovalEvidence["role"], string>();
    for (const a of req.approvals) {
      const dev = this.devices.get(a.deviceKeyId);
      if (!dev) refuse(1, "UNKNOWN_DEVICE", `unknown approver device ${a.deviceKeyId}`);
      if (dev!.approverId !== a.approverId || dev!.role !== a.role) refuse(1, "DEVICE_MISMATCH", `device ${a.deviceKeyId} is not ${a.approverId}/${a.role}`);
      if (!sameHex(a.intentHash, hash)) refuse(1, "WRONG_INTENT", `approval by ${a.approverId} is for another intent`);
      if (!verify(null, Buffer.from(hash, "hex"), dev!.publicKey, Buffer.from(a.signature, "base64"))) refuse(1, "BAD_APPROVAL_SIG", `approval signature of ${a.approverId} does not verify`);
      if (now.getTime() - Date.parse(a.signedAt) > this.approvalMaxAgeMs) refuse(1, "STALE_APPROVAL", `approval by ${a.approverId} is too old`);
      if (!seen.has(a.role)) seen.set(a.role, a.approverId);
    }
    for (const r of need) if (!seen.has(r)) refuse(1, "MISSING_APPROVAL", `requires ${need.join(" + ")}; missing ${r}`);
    const approvers = need.map((r) => seen.get(r)!);
    if (new Set(approvers).size !== approvers.length) refuse(1, "SOD", "the same person approved in two roles (separation of duties)");
    results.push({ gate: 1, ok: true, detail: need.length ? `approved by ${need.map((r, i) => `${r}:${approvers[i]}`).join(", ")}` : "no approval required under threshold" });

    // Gate 2 — notarisation with the pillar's own decoder.
    const dec = this.decoders.get(req.payload.family);
    if (!dec) refuse(2, "NO_DECODER", `no decoder for ${req.payload.family}`);
    if (!req.payload.signerKeyRefs.includes(req.keyRef)) refuse(2, "NOT_A_SIGNER", `${req.keyRef} is not a required signer of this payload`);
    const diffs = dec!.compare(req.payload, req.intent);
    if (diffs.length) refuse(2, "PAYLOAD_MISMATCH", diffs.join("; "));
    results.push({ gate: 2, ok: true, detail: `${req.payload.family} payload matches approved intent` });

    // Gate 3 — key policy.
    if (k.info.revoked) refuse(3, "KEY_REVOKED", `${req.keyRef} is revoked`);
    if (!pol.intentTypes.includes(req.intent.type)) refuse(3, "TYPE_NOT_ALLOWED", `${k.info.tier} may not sign ${req.intent.type}`);
    if (req.intent.contract && pol.contractCalls) {
      const c = req.intent.contract;
      const ok = pol.contractCalls.some((x) => x === c.specId || x === `${c.specId}:${c.call}`);
      if (!ok) refuse(3, "CALL_NOT_ALLOWED", `${k.info.tier} may not sign ${c.specId}.${c.call}`);
    }
    if (pol.maxPerIntent !== undefined && total(req.intent) > pol.maxPerIntent) refuse(3, "LIMIT", `over ${pol.maxPerIntent} per intent`);
    if (Date.parse(req.intent.expiresAt) <= now.getTime() || Date.parse(req.expiresAt) <= now.getTime()) refuse(3, "EXPIRED", "intent or request expired");
    if (!req.ruleDecisionHash || req.ruleDecisionHash !== req.intent.ruleDecisionHash) refuse(3, "NO_COMPLIANCE_PROOF", "ruleDecisionHash missing or not the intent's");
    results.push({ gate: 3, ok: true, detail: `${pol.id} allows ${req.intent.type}` });

    const i = req.payload.signerKeyRefs.indexOf(req.keyRef);
    const digest = req.payload.digests[i] ?? req.payload.digests[0];
    const sig = edSign(null, Buffer.from(digest, "hex"), k.priv).toString("base64");
    const receipt: SignReceipt = {
      receiptId: `SR-${randomUUID()}`,
      keyRef: req.keyRef,
      tier: k.info.tier,
      intentId: req.intent.intentId,
      intentHash: hash,
      ruleDecisionHash: req.ruleDecisionHash,
      approvers,
      gateResults: results,
      signedAt: now.toISOString(),
    };
    this.receipts.push(receipt);
    return { signatures: [{ keyRef: req.keyRef, algo: "ED25519", signature: sig }], receiptId: receipt.receiptId, gateResults: results, signedAt: receipt.signedAt };
  }

  async rotate(keyRef: string, ceremony: CeremonyEvidence): Promise<KeyInfo> {
    const old = this.key(keyRef);
    if (ceremony.participants.length < 2) throw new CustodyRefusal(3, "CEREMONY", "rotation needs at least two ceremony participants");
    old.info.revoked = true;
    this.keys.delete(keyRef);
    return this.createKey({ keyRef, tier: old.info.tier, algo: old.info.algo, backend: old.info.backend, policyId: old.info.policyId });
  }

  async revoke(keyRef: string, _reason: string): Promise<void> {
    this.key(keyRef).info.revoked = true;
  }

  async attest(keyRef: string): Promise<AttestationReport> {
    const k = this.key(keyRef);
    return { keyRef, backend: k.info.backend, statement: "SOFTWARE key in process memory (DevCustody). Not an HSM/MPC attestation; development and demo only." };
  }
}

/** Sum of leg amounts, whole units (for limits). */
function total(intent: LedgerIntent): number {
  let t = 0n;
  for (const l of intent.legs) t += toMinor(l.amount, l.scale) / 10n ** BigInt(l.scale);
  return Number(t);
}

/** Constant-time comparison of two hex digests. */
function sameHex(a: string, b: string): boolean {
  const x = Buffer.from(String(a), "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
