import { createHash, createPrivateKey, KeyObject, randomBytes, sign as nodeSign } from "node:crypto";
import { computeAddress, getAddress, hashMessage, Transaction } from "ethers";
import type { KeySpec } from "../../../ports/custody.js";
import type { LedgerFamily, SignAlgo } from "../../../ports/ledger.js";
import { trimSlash } from "./dfns.js";
import { secp256k1Spki, recoverSecp, strip0x } from "./keys.js";
import { callJson, FetchLike, ProviderKey, ProviderRefusal, ProviderSignContext, ProviderSignature, RemoteSigner, sleep } from "./types.js";

/**
 * Utila adapter (API v2) — MPC wallets for operational EVM keys (T2 2-of-3,
 * T3). Utila signs structured requests, not raw hashes, so:
 *
 *   sign  decode our unsigned EVM transaction → POST
 *         /v2/vaults/{vault}/transactions:initiate with details.evmTransaction,
 *         publish=false and overrideParams pinning nonce / gas / fees →
 *         Utila policy + MPC quorum → poll until SIGNED → take the 65-byte
 *         signature. ProviderCustody then verifies it over OUR digest, so if
 *         Utila changed any field (nonce, gas…) the signature is refused.
 *   key   one Utila wallet = one keyRef. Utila exposes an address, not a
 *         public key, so at create / bind time we ask the wallet to
 *         personal-sign a random challenge and recover the public key
 *         (proof of possession) and check it against the wallet address.
 *
 * Auth: service account JWT, RS256, sub = service-account email,
 * aud = https://api.utila.io/, exp ≤ 1 h (docs.utila.io/reference/authentication).
 *
 * Utila does not sign Ed25519 digests or Canton payloads; route Canton and
 * Ed25519 MPC keys to Dfns (DEFAULT_ROUTES does).
 *
 * Field names follow docs.utila.io (Dec 2026); `overrideParams` member names
 * are not in the public reference and must be confirmed on the sandbox —
 * the post-sign verification makes a wrong guess fail closed, never sign
 * something else.
 */
export interface UtilaConfig {
  name?: string;
  baseUrl?: string;
  vaultId: string;
  serviceAccountEmail: string;
  /** RSA private key PEM of the service account. */
  privateKey: string | KeyObject;
  /** chainId (decimal string) → Utila network resource, e.g. "11155111" → "networks/ethereum-sepolia". */
  networks: Record<string, string>;
  /** Networks a new wallet is created on (default: all values of `networks`). */
  walletNetworks?: string[];
  fetch?: FetchLike;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

const OK = new Set(["SIGNED", "AWAITING_PUBLISH", "PUBLISHED", "MINED", "CONFIRMED"]);
const REFUSED = new Set(["FAILED", "DECLINED", "DECLINED_BY_AML_POLICY", "CANCELED", "EXPIRED", "DROPPED", "REPLACED", "MINED_FAILED"]);

interface UtilaWallet {
  name: string;
  displayName?: string;
  evmDetails?: { address?: string };
}

interface UtilaTx {
  name: string;
  state: string;
  details?: { evmTransaction?: { signature?: string }; evmMessage?: { signature?: string } };
  evmTransaction?: { signature?: string };
  evmMessage?: { signature?: string };
}

export class UtilaSigner implements RemoteSigner {
  readonly name: string;
  readonly backend = "MPC" as const;
  private readonly base: string;
  private readonly f: FetchLike;
  private readonly key: KeyObject;

  constructor(private readonly cfg: UtilaConfig) {
    this.name = cfg.name ?? "utila-mpc";
    this.base = trimSlash(cfg.baseUrl ?? "https://api.utila.io");
    this.f = cfg.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.key = typeof cfg.privateKey === "string" ? createPrivateKey(cfg.privateKey) : cfg.privateKey;
  }

  supportsAlgo(algo: SignAlgo): boolean {
    return algo === "SECP256K1";
  }

  supportsFamily(family: LedgerFamily): boolean {
    return family === "EVM";
  }

  async createKey(spec: KeySpec): Promise<ProviderKey> {
    this.need(spec.algo);
    const res = await this.call<{ wallet: UtilaWallet }>("POST", `/v2/vaults/${encodeURIComponent(this.cfg.vaultId)}/wallets`, {
      displayName: displayName(spec.keyRef),
      networks: this.cfg.walletNetworks ?? Object.values(this.cfg.networks),
    });
    return this.proveWallet(res.wallet);
  }

  async bindKey(spec: KeySpec, walletName: string): Promise<ProviderKey> {
    this.need(spec.algo);
    const res = await this.call<UtilaWallet | { wallet: UtilaWallet }>("GET", `/v2/${this.resource(walletName)}`);
    return this.proveWallet("wallet" in res ? res.wallet : res);
  }

  async sign(key: ProviderKey, spec: KeySpec, ctx: ProviderSignContext): Promise<ProviderSignature> {
    this.need(spec.algo);
    if (ctx.payload.family !== "EVM") throw new ProviderRefusal(this.name, "FAMILY", `Utila signs EVM transactions only, not ${ctx.payload.family}`);
    const tx = Transaction.from("0x" + Buffer.from(ctx.payload.chainPayload, "base64").toString("hex"));
    if (strip0x(tx.unsignedHash).toLowerCase() !== strip0x(ctx.digest).toLowerCase()) throw new ProviderRefusal(this.name, "DIGEST", "digest is not the hash of the unsigned transaction");
    const network = this.cfg.networks[tx.chainId.toString()];
    if (!network) throw new ProviderRefusal(this.name, "NETWORK", `no Utila network configured for chainId ${tx.chainId}`);
    const overrideParams: Record<string, string> = { nonce: tx.nonce.toString(), gasLimit: tx.gasLimit.toString() };
    if (tx.type === 2) {
      overrideParams.maxFeePerGas = (tx.maxFeePerGas ?? 0n).toString();
      overrideParams.maxPriorityFeePerGas = (tx.maxPriorityFeePerGas ?? 0n).toString();
    } else overrideParams.gasPrice = (tx.gasPrice ?? 0n).toString();
    const body = {
      details: {
        evmTransaction: {
          network,
          fromAddress: key.providerKeyId,
          toAddress: tx.to ?? "",
          value: tx.value.toString(),
          data: tx.data,
          publish: false,
          overrideParams,
        },
      },
      requestId: uuidFrom(`${ctx.requestId}|${ctx.keyRef}|${ctx.digest}`),
      externalId: ctx.intentId,
      note: `TWD-TD intent ${ctx.intentId} hash ${ctx.intentHash.slice(0, 16)}`,
      expireTime: ctx.payload.expiresAt,
    };
    const t = await this.run(body);
    const sigHex = t.details?.evmTransaction?.signature ?? t.evmTransaction?.signature;
    if (!sigHex) throw new ProviderRefusal(this.name, "NO_SIGNATURE", `${t.name} is ${t.state} but carries no signature`);
    return { signature: sig65(sigHex), providerRef: t.name };
  }

  async attest(key: ProviderKey): Promise<string> {
    return `Utila MPC wallet ${key.providerKeyId} (${key.address}), vault ${this.cfg.vaultId}. Public key proven by personal-sign challenge at binding; signing quorum is the Utila vault policy.`;
  }

  // --- internals ------------------------------------------------------------

  private need(algo: SignAlgo): void {
    if (algo !== "SECP256K1") throw new ProviderRefusal(this.name, "ALGO", `Utila wallets are secp256k1 (asked ${algo})`);
  }

  private resource(name: string): string {
    return name.split("/").map(encodeURIComponent).join("/");
  }

  /** Proof of possession: the wallet signs a random challenge; recover its public key. */
  private async proveWallet(w: UtilaWallet): Promise<ProviderKey> {
    const address = w.evmDetails?.address;
    if (!address) throw new ProviderRefusal(this.name, "NO_EVM_ADDRESS", `wallet ${w.name} has no EVM address`);
    const challenge = `TWD-TD key binding ${w.name} ${randomBytes(16).toString("hex")}`;
    const t = await this.run({
      details: { evmPersonalSign: { fromAddress: w.name, message: challenge } },
      requestId: uuidFrom(`bind|${challenge}`),
      note: "TWD-TD key binding (proof of possession)",
    });
    const sigHex = t.details?.evmMessage?.signature ?? t.evmMessage?.signature;
    if (!sigHex) throw new ProviderRefusal(this.name, "NO_SIGNATURE", `binding challenge for ${w.name} not signed`);
    const pub = recoverSecp(strip0x(hashMessage(challenge)), sig65(sigHex));
    const publicKey = secp256k1Spki(pub);
    if (getAddress(computeAddress(pub)) !== getAddress(address)) throw new ProviderRefusal(this.name, "POP_MISMATCH", `challenge signature is not from ${address}`);
    return { providerKeyId: w.name, publicKey, address: getAddress(address), detail: { wallet: w.name, vault: this.cfg.vaultId } };
  }

  private async run(body: object): Promise<UtilaTx> {
    const init = await this.call<{ transaction: UtilaTx }>("POST", `/v2/vaults/${encodeURIComponent(this.cfg.vaultId)}/transactions:initiate`, body);
    let t = init.transaction;
    const deadline = Date.now() + (this.cfg.timeoutMs ?? 300_000);
    while (!OK.has(t.state)) {
      if (REFUSED.has(t.state)) throw new ProviderRefusal(this.name, t.state, `${t.name} ${t.state}`);
      if (Date.now() > deadline) throw new ProviderRefusal(this.name, "TIMEOUT", `${t.name} still ${t.state} (Utila approval quorum?)`);
      await sleep(this.cfg.pollIntervalMs ?? 2000);
      t = (await this.call<{ transaction: UtilaTx }>("GET", `/v2/${this.resource(t.name)}`)).transaction;
    }
    return t;
  }

  private jwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const head = enc({ alg: "RS256", typ: "JWT" });
    const claims = enc({ sub: this.cfg.serviceAccountEmail, aud: "https://api.utila.io/", iat: now, exp: now + 300 });
    const sig = nodeSign("sha256", Buffer.from(`${head}.${claims}`), this.key).toString("base64url");
    return `${head}.${claims}.${sig}`;
  }

  private call<T>(method: string, path: string, body?: object): Promise<T> {
    return callJson<T>(this.f, this.name, this.base + path, method, { authorization: `Bearer ${this.jwt()}`, "content-type": "application/json" }, body ? JSON.stringify(body) : undefined);
  }
}

/** Deterministic UUID (v8 layout) so a retried sign() reuses Utila's idempotency window. */
export function uuidFrom(s: string): string {
  const b = createHash("sha256").update(s).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Utila display names allow [a-zA-Z0-9.,:\-'# _$], < 100 chars. */
function displayName(keyRef: string): string {
  const ok = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,:-'# _$";
  let out = "";
  for (const c of keyRef) out += ok.includes(c) ? c : "_";
  return out.slice(0, 99);
}

function sig65(hex: string): Buffer {
  const b = Buffer.from(strip0x(hex), "hex");
  if (b.length !== 65) throw new ProviderRefusal("utila-mpc", "SIGNATURE_FORMAT", `expected 65-byte signature, got ${b.length}`);
  if (b[64] < 27) b[64] += 27;
  return b;
}
