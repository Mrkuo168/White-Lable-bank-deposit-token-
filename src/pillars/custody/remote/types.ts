import type { KeySpec } from "../../../ports/custody.js";
import type { LedgerFamily, SignAlgo, UnsignedPayload } from "../../../ports/ledger.js";

/**
 * RemoteSigner — what ProviderCustody needs from a key provider (Dfns for
 * HSM-backed and MPC keys, Utila for MPC wallets). A provider only holds key
 * material and runs its own policy engine; the bank's three gates (gates.ts)
 * have already passed before `sign` is called, and ProviderCustody verifies
 * every returned signature against the registered public key before it is
 * released to L3 (fail-closed, P8).
 */
export interface ProviderKey {
  /** Provider's own id: Dfns key id, Utila wallet resource name. */
  providerKeyId: string;
  /** base64 SPKI DER (the CustodyPort public-key format). */
  publicKey: string;
  /** EVM address, when the key is secp256k1. */
  address?: string;
  /** Provider facts kept for attestation (store kind, HSM vendor, wallet name…). */
  detail?: Record<string, string>;
}

export interface ProviderSignContext {
  requestId: string;
  intentId: string;
  intentHash: string;
  keyRef: string;
  /** Hex digest this key must sign, from the payload. */
  digest: string;
  payload: UnsignedPayload;
}

export interface ProviderSignature {
  /** ED25519: 64 bytes R‖S. SECP256K1: 65 bytes r‖s‖v with v ∈ {27, 28}. */
  signature: Buffer;
  /** Provider request / signature id (Dfns sig-…, Utila vaults/…/transactions/…). */
  providerRef: string;
}

export interface RemoteSigner {
  /** Stable name used in routes and receipts, e.g. "dfns-hsm", "utila-mpc". */
  readonly name: string;
  readonly backend: "HSM" | "MPC";
  supportsAlgo(algo: SignAlgo): boolean;
  supportsFamily(family: LedgerFamily): boolean;
  /** Generates a new key in the provider. */
  createKey(spec: KeySpec): Promise<ProviderKey>;
  /** Binds a key that was generated in a provider ceremony (console, quorum). */
  bindKey(spec: KeySpec, providerKeyId: string): Promise<ProviderKey>;
  sign(key: ProviderKey, spec: KeySpec, ctx: ProviderSignContext): Promise<ProviderSignature>;
  /** Plain statement of where the key lives, from the provider's own metadata. */
  attest(key: ProviderKey): Promise<string>;
}

/** The provider refused (its policy, quorum, AML, timeout). Mapped to gate 3 by ProviderCustody. */
export class ProviderRefusal extends Error {
  constructor(readonly provider: string, readonly code: string, message: string) {
    super(message);
  }
}

/** Minimal fetch type so tests can inject a fake provider. */
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{
  status: number;
  ok: boolean;
  text(): Promise<string>;
}>;

export async function callJson<T>(f: FetchLike, provider: string, url: string, method: string, headers: Record<string, string>, body?: string): Promise<T> {
  const res = await f(url, { method, headers, body });
  const text = await res.text();
  if (!res.ok) throw new ProviderRefusal(provider, `HTTP_${res.status}`, `${provider} ${method} ${new URL(url).pathname} → ${res.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
