import { AttestationReport, CeremonyEvidence, CustodyPort, CustodyRefusal, KeyInfo, KeySpec, KeyTier, SignRequest, SignResult } from "../../ports/custody.js";
import type { SignAlgo } from "../../ports/ledger.js";
import { GatedCustody, GateOptions } from "./gates.js";
import { verifyDigest } from "./remote/keys.js";
import { ProviderKey, ProviderRefusal, RemoteSigner } from "./remote/types.js";

/**
 * ProviderCustody — 支柱 K production CustodyPort (SA/SD v4 slides 14–17,
 * R3). Same three gates as DevCustody, run by the bank; key material lives
 * with external providers:
 *
 *   HSM  root / issuance keys (T0, T0e, T1m, T1r, TC) — Dfns with its HSM
 *        driver in front of the bank's HSMs (Thales Luna, Securosys, IBM
 *        EP11, AWS CloudHSM), or Dfns MPC where no HSM is attached
 *   MPC  operational keys (T2 2-of-3, T3) — Utila MPC wallets for EVM
 *        (secp256k1); Dfns MPC for Ed25519 / Canton
 *
 * Flow per sign(): gates 1–3 → route to the key's provider → provider
 * policy / quorum → signature → verify locally against the registered public
 * key over the payload digest → receipt. A provider that signs anything else
 * (different nonce, different digest, different key) is refused (P8).
 */

export interface Route {
  tiers: KeyTier[];
  backend: "HSM" | "MPC";
  /** RemoteSigner.name, tried in order; the first that supports the key's algo is used. */
  signers: string[];
}

/** SA/SD v4 slide 15: root + issuance on HSM, operations on MPC. */
export const DEFAULT_ROUTES: Route[] = [
  { tiers: ["T0", "T0e", "T1m", "T1r", "TC"], backend: "HSM", signers: ["dfns-hsm"] },
  { tiers: ["T2", "T3"], backend: "MPC", signers: ["utila-mpc", "dfns-mpc"] },
];

interface BoundKey {
  info: KeyInfo;
  signer: RemoteSigner;
  pk: ProviderKey;
}

export interface ProviderCustodyOptions extends GateOptions {
  signers: RemoteSigner[];
  routes?: Route[];
  /**
   * Pre-provisioned keys: keyRef → provider key id. Production keys are
   * generated in a provider ceremony (quorum in the Dfns / Utila console) and
   * bound here; createKey only generates when no binding is given.
   */
  bindings?: Record<string, string>;
}

export class ProviderCustody extends GatedCustody implements CustodyPort {
  private readonly keys = new Map<string, BoundKey>();
  private readonly signers = new Map<string, RemoteSigner>();
  private readonly routes: Route[];
  private readonly bindings: Record<string, string>;

  constructor(opts: ProviderCustodyOptions) {
    super(opts);
    for (const s of opts.signers) this.signers.set(s.name, s);
    this.routes = opts.routes ?? DEFAULT_ROUTES;
    this.bindings = opts.bindings ?? {};
  }

  /** Which provider a key of this tier / backend / algo goes to. */
  route(tier: KeyTier, backend: KeySpec["backend"], algo: SignAlgo): RemoteSigner {
    if (backend === "SOFTWARE") throw new CustodyRefusal(3, "SOFTWARE_KEY", "ProviderCustody does not hold software keys; use DevCustody for demo");
    const r = this.routes.find((x) => x.tiers.includes(tier));
    if (!r) throw new CustodyRefusal(3, "NO_ROUTE", `no provider route for ${tier}`);
    if (r.backend !== backend) throw new CustodyRefusal(3, "WRONG_BACKEND", `${tier} must be on ${r.backend}, asked ${backend}`);
    for (const n of r.signers) {
      const s = this.signers.get(n);
      if (s && s.backend === backend && s.supportsAlgo(algo)) return s;
    }
    throw new CustodyRefusal(3, "NO_PROVIDER", `no configured ${backend} provider for ${tier}/${algo} (tried ${r.signers.join(", ")})`);
  }

  async createKey(spec: KeySpec): Promise<KeyInfo> {
    const existing = this.keys.get(spec.keyRef);
    if (existing && !existing.info.revoked) return existing.info;
    const signer = this.route(spec.tier, spec.backend, spec.algo);
    const bound = this.bindings[spec.keyRef];
    const pk = bound ? await signer.bindKey(spec, bound) : await signer.createKey(spec);
    const info: KeyInfo = { ...spec, publicKey: pk.publicKey, createdAt: this.clock().toISOString(), revoked: false };
    this.keys.set(spec.keyRef, { info, signer, pk });
    return info;
  }

  async publicKey(keyRef: string): Promise<string> {
    return this.key(keyRef).info.publicKey;
  }

  keyInfo(keyRef: string): KeyInfo {
    return this.key(keyRef).info;
  }

  /** Provider placement of a key (for operations screens and audit). */
  placement(keyRef: string): { provider: string; providerKeyId: string; address?: string } {
    const k = this.key(keyRef);
    return { provider: k.signer.name, providerKeyId: k.pk.providerKeyId, address: k.pk.address };
  }

  protected keyInfoOf(keyRef: string): KeyInfo {
    return this.key(keyRef).info;
  }

  private key(keyRef: string): BoundKey {
    const k = this.keys.get(keyRef);
    if (!k) throw new CustodyRefusal(3, "UNKNOWN_KEY", `unknown key ${keyRef}`);
    return k;
  }

  async sign(req: SignRequest): Promise<SignResult> {
    const pass = this.runGates(req);
    const k = this.key(req.keyRef);
    if (!k.signer.supportsFamily(req.payload.family)) throw new CustodyRefusal(2, "PROVIDER_FAMILY", `${k.signer.name} cannot sign ${req.payload.family} payloads`);
    const digest = this.digestFor(req);
    let out;
    try {
      out = await k.signer.sign(k.pk, k.info, { requestId: req.requestId, intentId: req.intent.intentId, intentHash: pass.intentHash, keyRef: req.keyRef, digest, payload: req.payload });
    } catch (e) {
      if (e instanceof ProviderRefusal) throw new CustodyRefusal(3, `PROVIDER_${e.code}`, `${e.provider}: ${e.message}`);
      throw e;
    }
    // Post-sign check: the provider must have signed exactly this digest with exactly this key.
    if (!verifyDigest(k.info.algo, k.info.publicKey, digest, out.signature)) {
      throw new CustodyRefusal(2, "PROVIDER_SIGNATURE_MISMATCH", `${k.signer.name} returned a signature that does not verify for ${req.keyRef} over the approved payload digest`);
    }
    const receipt = this.recordReceipt(req, pass, { provider: k.signer.name, providerRef: out.providerRef });
    return { signatures: [{ keyRef: req.keyRef, algo: k.info.algo, signature: out.signature.toString("base64") }], receiptId: receipt.receiptId, gateResults: pass.gateResults, signedAt: receipt.signedAt };
  }

  /**
   * Rotation: the new key is generated (or bound, when `bindings` names a new
   * provider key id after the ceremony) and the old one is revoked locally.
   * Disabling / archiving it in the provider is a console ceremony step.
   */
  async rotate(keyRef: string, ceremony: CeremonyEvidence): Promise<KeyInfo> {
    const old = this.key(keyRef);
    if (ceremony.participants.length < 2) throw new CustodyRefusal(3, "CEREMONY", "rotation needs at least two ceremony participants");
    if (this.bindings[keyRef] === old.pk.providerKeyId) delete this.bindings[keyRef];
    old.info.revoked = true;
    this.keys.delete(keyRef);
    return this.createKey({ keyRef, tier: old.info.tier, algo: old.info.algo, backend: old.info.backend, policyId: old.info.policyId });
  }

  /** Bind the key id produced by a provider rotation ceremony before calling rotate(). */
  setBinding(keyRef: string, providerKeyId: string): void {
    this.bindings[keyRef] = providerKeyId;
  }

  async revoke(keyRef: string, _reason: string): Promise<void> {
    this.key(keyRef).info.revoked = true;
  }

  async attest(keyRef: string): Promise<AttestationReport> {
    const k = this.key(keyRef);
    return { keyRef, backend: k.info.backend, statement: await k.signer.attest(k.pk) };
  }
}
