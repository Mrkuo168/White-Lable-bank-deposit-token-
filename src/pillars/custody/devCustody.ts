import { generateKeyPairSync, KeyObject, sign as edSign } from "node:crypto";
import { AttestationReport, CeremonyEvidence, CustodyPort, CustodyRefusal, KeyInfo, KeySpec, SignRequest, SignResult } from "../../ports/custody.js";
import { GatedCustody, GateOptions } from "./gates.js";

export { DEFAULT_POLICIES, type KeyPolicy, type SignReceipt } from "./gates.js";

/**
 * DevCustody — 支柱 K, software implementation of CustodyPort for
 * development and the demo. Production uses ProviderCustody (HSM via Dfns,
 * MPC via Utila) with the same three gates (see gates.ts).
 *
 * Keys are Ed25519 in process memory. attest() says so; never use for real value.
 */

interface Key {
  info: KeyInfo;
  priv: KeyObject;
}

export class DevCustody extends GatedCustody implements CustodyPort {
  private readonly keys = new Map<string, Key>();

  constructor(opts: GateOptions = {}) {
    super(opts);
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

  protected keyInfoOf(keyRef: string): KeyInfo {
    return this.key(keyRef).info;
  }

  private key(keyRef: string): Key {
    const k = this.keys.get(keyRef);
    if (!k) throw new CustodyRefusal(3, "UNKNOWN_KEY", `unknown key ${keyRef}`);
    return k;
  }

  async sign(req: SignRequest): Promise<SignResult> {
    const pass = this.runGates(req);
    const sig = edSign(null, Buffer.from(this.digestFor(req), "hex"), this.key(req.keyRef).priv).toString("base64");
    const receipt = this.recordReceipt(req, pass, { provider: "dev-software" });
    return { signatures: [{ keyRef: req.keyRef, algo: "ED25519", signature: sig }], receiptId: receipt.receiptId, gateResults: pass.gateResults, signedAt: receipt.signedAt };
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
