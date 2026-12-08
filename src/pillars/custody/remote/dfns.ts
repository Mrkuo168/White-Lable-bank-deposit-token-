import { createPrivateKey, KeyObject, sign as nodeSign } from "node:crypto";
import type { KeySpec } from "../../../ports/custody.js";
import type { LedgerFamily, SignAlgo } from "../../../ports/ledger.js";
import { ed25519Spki, evmAddressOf, secp256k1Spki, secpSig65, strip0x } from "./keys.js";
import { callJson, FetchLike, ProviderKey, ProviderRefusal, ProviderSignContext, ProviderSignature, RemoteSigner, sleep } from "./types.js";

/**
 * Dfns adapter (Keys API). One class, two placements:
 *
 *   backend "HSM"  keys generated in the bank's HSM through the Dfns HSM
 *                  driver (Thales Luna, Securosys Primus, IBM EP11, AWS
 *                  CloudHSM). Which HSM store a key lands in is a tenant /
 *                  deployment setting; pass any extra create-key fields the
 *                  tenant needs in `keyCreateExtras`.
 *   backend "MPC"  Dfns threshold (MPC) keys.
 *
 * Auth: service-account token (Authorization: Bearer) plus a User Action
 * Signature on every state-changing call (POST /auth/action/init →
 * sign clientData with the service account's credential key → POST
 * /auth/action → X-DFNS-USERACTION header, single use).
 *
 * Signing: POST /keys/{keyId}/signatures, kind "Hash" (secp256k1, 32-byte
 * EVM tx hash) or kind "Message" (Ed25519 over the digest bytes: SimLedger
 * and the Canton prepared-transaction hash, D-3). A Dfns policy may hold the
 * request for approval (status Pending); we poll until Signed or refused.
 *
 * Request / response field names follow docs.dfns.co (Dec 2026). Verify them
 * on the tenant's sandbox before go-live; the fake in test/ports covers the
 * shapes used here.
 */
export interface DfnsConfig {
  /** "HSM" or "MPC"; the signer name is dfns-hsm / dfns-mpc unless `name` is set. */
  backend: "HSM" | "MPC";
  name?: string;
  baseUrl?: string;
  /** Service account token (Authorization: Bearer). */
  authToken: string;
  /** Credential id of the service account's signing key. */
  credentialId: string;
  /** Service account credential private key (PEM or KeyObject; Ed25519 or EC P-256 / secp256k1). */
  credentialKey: string | KeyObject;
  appOrigin?: string;
  /** Extra fields for POST /keys, e.g. the HSM store selector of the tenant. */
  keyCreateExtras?: Record<string, unknown>;
  fetch?: FetchLike;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

interface DfnsKey {
  id: string;
  scheme: "ECDSA" | "EdDSA" | string;
  curve: string;
  publicKey: string;
  status?: string;
  [k: string]: unknown;
}

interface DfnsSignatureRequest {
  id: string;
  keyId: string;
  status: "Pending" | "Executing" | "Signed" | "Confirmed" | "Failed" | "Rejected" | string;
  signature?: { r: string; s: string; recid?: number; encoded?: string };
  reason?: string;
}

export class DfnsSigner implements RemoteSigner {
  readonly name: string;
  readonly backend: "HSM" | "MPC";
  private readonly base: string;
  private readonly f: FetchLike;
  private readonly credKey: KeyObject;

  constructor(private readonly cfg: DfnsConfig) {
    this.backend = cfg.backend;
    this.name = cfg.name ?? (cfg.backend === "HSM" ? "dfns-hsm" : "dfns-mpc");
    this.base = trimSlash(cfg.baseUrl ?? "https://api.dfns.io");
    this.f = cfg.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.credKey = typeof cfg.credentialKey === "string" ? createPrivateKey(cfg.credentialKey) : cfg.credentialKey;
  }

  supportsAlgo(algo: SignAlgo): boolean {
    return algo === "ED25519" || algo === "SECP256K1";
  }

  supportsFamily(family: LedgerFamily): boolean {
    return family === "SIM" || family === "CANTON" || family === "EVM";
  }

  async createKey(spec: KeySpec): Promise<ProviderKey> {
    const body = {
      scheme: spec.algo === "ED25519" ? "EdDSA" : "ECDSA",
      curve: spec.algo === "ED25519" ? "ed25519" : "secp256k1",
      name: spec.keyRef.slice(0, 100),
      ...(this.cfg.keyCreateExtras ?? {}),
    };
    const k = await this.mutate<DfnsKey>("POST", "/keys", body);
    return this.toProviderKey(spec.algo, k);
  }

  async bindKey(spec: KeySpec, providerKeyId: string): Promise<ProviderKey> {
    const k = await this.get<DfnsKey>(`/keys/${encodeURIComponent(providerKeyId)}`);
    return this.toProviderKey(spec.algo, k);
  }

  async sign(key: ProviderKey, spec: KeySpec, ctx: ProviderSignContext): Promise<ProviderSignature> {
    const d = "0x" + strip0x(ctx.digest);
    const body = spec.algo === "ED25519" ? { kind: "Message", message: d, externalId: ctx.requestId.slice(0, 50) } : { kind: "Hash", hash: d, externalId: ctx.requestId.slice(0, 50) };
    const path = `/keys/${encodeURIComponent(key.providerKeyId)}/signatures`;
    let sr = await this.mutate<DfnsSignatureRequest>("POST", path, body);
    const deadline = Date.now() + (this.cfg.timeoutMs ?? 120_000);
    while (sr.status === "Pending" || sr.status === "Executing") {
      if (Date.now() > deadline) throw new ProviderRefusal(this.name, "TIMEOUT", `signature ${sr.id} still ${sr.status} (Dfns policy approval?)`);
      await sleep(this.cfg.pollIntervalMs ?? 1000);
      sr = await this.get<DfnsSignatureRequest>(`${path}/${encodeURIComponent(sr.id)}`);
    }
    if ((sr.status !== "Signed" && sr.status !== "Confirmed") || !sr.signature) throw new ProviderRefusal(this.name, sr.status.toUpperCase(), `signature ${sr.id} ${sr.status}${sr.reason ? `: ${sr.reason}` : ""}`);
    const { r, s, recid } = sr.signature;
    const signature = spec.algo === "ED25519"
      ? Buffer.concat([Buffer.from(strip0x(r), "hex"), Buffer.from(strip0x(s), "hex")])
      : secpSig65(r, s, recid ?? -1);
    return { signature, providerRef: sr.id };
  }

  async attest(key: ProviderKey): Promise<string> {
    const k = await this.get<DfnsKey>(`/keys/${encodeURIComponent(key.providerKeyId)}`);
    const store = (k.store as { kind?: string } | undefined)?.kind ?? key.detail?.store ?? (this.backend === "HSM" ? "HSM (tenant HSM driver)" : "MPC");
    return `Dfns key ${k.id} (${k.scheme}/${k.curve}, status ${k.status ?? "?"}), placement ${this.backend}, store ${store}. Statement from Dfns key metadata; the HSM vendor attestation itself comes from the HSM ceremony record.`;
  }

  private toProviderKey(algo: SignAlgo, k: DfnsKey): ProviderKey {
    const wantCurve = algo === "ED25519" ? "ed25519" : "secp256k1";
    if (k.curve !== wantCurve) throw new ProviderRefusal(this.name, "CURVE", `Dfns key ${k.id} is ${k.curve}, expected ${wantCurve}`);
    const publicKey = algo === "ED25519" ? ed25519Spki(k.publicKey) : secp256k1Spki(k.publicKey);
    const store = (k.store as { kind?: string } | undefined)?.kind;
    return { providerKeyId: k.id, publicKey, address: algo === "SECP256K1" ? evmAddressOf(publicKey) : undefined, detail: { scheme: String(k.scheme), curve: k.curve, ...(store ? { store } : {}) } };
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { authorization: `Bearer ${this.cfg.authToken}`, "content-type": "application/json", ...extra };
  }

  private get<T>(path: string): Promise<T> {
    return callJson<T>(this.f, this.name, this.base + path, "GET", this.headers());
  }

  /** State-changing call with a fresh User Action Signature. */
  private async mutate<T>(method: string, path: string, body: unknown): Promise<T> {
    const payload = JSON.stringify(body);
    const init = await callJson<{ challenge: string; challengeIdentifier: string }>(this.f, this.name, this.base + "/auth/action/init", "POST", this.headers(), JSON.stringify({
      userActionPayload: payload,
      userActionHttpMethod: method,
      userActionHttpPath: path,
      userActionServerKind: "Api",
    }));
    const clientData = JSON.stringify({ type: "key.get", challenge: init.challenge, origin: this.cfg.appOrigin ?? "https://app.dfns.io", crossOrigin: false });
    const alg = this.credKey.asymmetricKeyType === "ed25519" ? null : "sha256";
    const sig = nodeSign(alg, Buffer.from(clientData), this.credKey);
    const ua = await callJson<{ userAction: string }>(this.f, this.name, this.base + "/auth/action", "POST", this.headers(), JSON.stringify({
      challengeIdentifier: init.challengeIdentifier,
      firstFactor: { kind: "Key", credentialAssertion: { credId: this.cfg.credentialId, clientData: b64url(Buffer.from(clientData)), signature: b64url(sig) } },
    }));
    return callJson<T>(this.f, this.name, this.base + path, method, this.headers({ "x-dfns-useraction": ua.userAction }), payload);
  }
}

export function trimSlash(u: string): string {
  let e = u.length;
  while (e > 0 && u[e - 1] === "/") e--;
  return u.slice(0, e);
}

export const b64url = (b: Buffer) => b.toString("base64url");
