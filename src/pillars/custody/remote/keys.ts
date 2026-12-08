import { createPublicKey, verify } from "node:crypto";
import { computeAddress, Signature as EthSig, SigningKey } from "ethers";
import type { SignAlgo } from "../../../ports/ledger.js";

/** SPKI DER prefixes for raw public keys. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
const SECP256K1_SPKI = Buffer.from("3056301006072a8648ce3d020106052b8104000a034200", "hex");

export const strip0x = (h: string) => (h.startsWith("0x") || h.startsWith("0X") ? h.slice(2) : h);

/** Raw Ed25519 public key (32 bytes hex) → base64 SPKI DER. */
export function ed25519Spki(rawHex: string): string {
  const raw = Buffer.from(strip0x(rawHex), "hex");
  if (raw.length !== 32) throw new Error(`Ed25519 public key must be 32 bytes, got ${raw.length}`);
  return Buffer.concat([ED25519_SPKI, raw]).toString("base64");
}

/** secp256k1 public key (33-byte compressed or 65-byte uncompressed, hex) → base64 SPKI DER. */
export function secp256k1Spki(pubHex: string): string {
  const uncompressed = Buffer.from(strip0x(SigningKey.computePublicKey("0x" + strip0x(pubHex), false)), "hex");
  return Buffer.concat([SECP256K1_SPKI, uncompressed]).toString("base64");
}

/** base64 SPKI DER (secp256k1) → 0x04… uncompressed point. */
export function secp256k1Point(spkiB64: string): string {
  const der = Buffer.from(spkiB64, "base64");
  if (der.length !== SECP256K1_SPKI.length + 65 || !der.subarray(0, SECP256K1_SPKI.length).equals(SECP256K1_SPKI)) throw new Error("not a secp256k1 SPKI key");
  return "0x" + der.subarray(SECP256K1_SPKI.length).toString("hex");
}

export function evmAddressOf(spkiB64: string): string {
  return computeAddress(secp256k1Point(spkiB64));
}

/** r, s (hex) + recovery id / v → 65 bytes r‖s‖v with v ∈ {27, 28}. */
export function secpSig65(r: string, s: string, recidOrV: number): Buffer {
  const v = recidOrV >= 27 ? recidOrV : 27 + recidOrV;
  if (v !== 27 && v !== 28) throw new Error(`bad recovery id ${recidOrV}`);
  return Buffer.concat([Buffer.from(strip0x(r).padStart(64, "0"), "hex"), Buffer.from(strip0x(s).padStart(64, "0"), "hex"), Buffer.from([v])]);
}

/** Recovers the uncompressed secp256k1 public key from a 65-byte signature over a 32-byte digest. */
export function recoverSecp(digestHex: string, sig65: Buffer): string {
  if (sig65.length !== 65) throw new Error("secp256k1 signature must be 65 bytes");
  const sig = EthSig.from({ r: "0x" + sig65.subarray(0, 32).toString("hex"), s: "0x" + sig65.subarray(32, 64).toString("hex"), v: sig65[64] });
  return SigningKey.recoverPublicKey("0x" + strip0x(digestHex), sig);
}

/**
 * True when `signature` is a valid signature by the key `spkiB64` over the
 * digest. ED25519 signs the digest bytes (as SimLedger and Canton's prepared
 * transaction hash expect); SECP256K1 signs the 32-byte digest itself
 * (EVM transaction hash), low-s enforced by ethers.
 */
export function verifyDigest(algo: SignAlgo, spkiB64: string, digestHex: string, signature: Buffer): boolean {
  try {
    if (algo === "ED25519") {
      const key = createPublicKey({ key: Buffer.from(spkiB64, "base64"), format: "der", type: "spki" });
      return signature.length === 64 && verify(null, Buffer.from(strip0x(digestHex), "hex"), key, signature);
    }
    if (algo === "SECP256K1") return recoverSecp(digestHex, signature).toLowerCase() === secp256k1Point(spkiB64).toLowerCase();
    return false;
  } catch {
    return false;
  }
}
