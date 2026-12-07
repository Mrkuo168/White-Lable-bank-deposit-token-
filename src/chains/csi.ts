import { keccak256, solidityPacked, TypedDataEncoder, getAddress, toUtf8Bytes, recoverAddress } from "ethers";
import { CanonicalSettlementInstruction, Intent } from "./types.js";

export const DOMAIN_NAME = "SettlementInstruction";
export const DOMAIN_VERSION = "1";

/** Default EVM chain id of the private Besu network. */
export const BESU_CHAIN_ID = 70924;
/**
 * EIP-712 chainId for CSIs that settle on Canton ("cant" in ASCII). Keeps the
 * two ledgers in separate signing domains, so a Canton-signed instruction can
 * never be replayed on Besu.
 */
export const CANTON_CHAIN_ID = 0x63616e74;

export const CSI_TYPES = {
  CanonicalSettlementInstruction: [
    { name: "instructionId", type: "bytes32" },
    { name: "messageDigest", type: "bytes32" },
    { name: "asset", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "fromParty", type: "address" },
    { name: "toParty", type: "address" },
    { name: "valueTime", type: "uint64" },
    { name: "createdAt", type: "uint64" },
    { name: "expiry", type: "uint64" },
    { name: "intent", type: "uint8" },
    { name: "chainId", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

export type CsiFields = Omit<CanonicalSettlementInstruction, "instructionId">;

/** instructionId = keccak256 of the packed CSI fields (same as the AWS sample). */
export function deriveInstructionId(p: CsiFields): string {
  return keccak256(
    solidityPacked(
      ["string", "bytes32", "address", "uint256", "address", "address", "uint64", "uint8", "uint256", "uint64", "uint64", "bytes32"],
      ["CSI_V1", p.messageDigest, p.asset, p.amount, p.fromParty, p.toParty, p.valueTime, p.intent, p.chainId, p.createdAt, p.expiry, p.nonce]
    )
  );
}

export function buildCsi(p: CsiFields): CanonicalSettlementInstruction {
  return { instructionId: deriveInstructionId(p), ...p };
}

export function csiDigest(csi: CanonicalSettlementInstruction, verifyingContract: string): string {
  return TypedDataEncoder.hash(
    { name: DOMAIN_NAME, version: DOMAIN_VERSION, chainId: csi.chainId, verifyingContract },
    CSI_TYPES,
    { ...csi }
  );
}

/** Recovers the signer of a CSI, as KeyRegistry / SettlementConsumer does on Besu. */
export function recoverCsiSigner(csi: CanonicalSettlementInstruction, verifyingContract: string, signature: string): string {
  return recoverAddress(csiDigest(csi, verifyingContract), signature);
}

export function intentLabel(intent: Intent): string {
  return ["MINT_ONLY", "BURN_AND_MINT", "BURN_ONLY"][intent];
}

// --- Canton identifiers in the EIP-712 address space -----------------------
// Canton ids are not EVM addresses, but the CSI has address-typed fields. To
// sign one envelope for both ledgers, Canton values are mapped with a
// domain-separated keccak256; the native ids travel alongside the CSI.

function toAddress(hash: string): string {
  return getAddress("0x" + hash.slice(-40));
}

export function cantonPartyAddress(partyId: string): string {
  return toAddress(keccak256(toUtf8Bytes("CANTON_PARTY_V1:" + partyId)));
}

export function cantonInstrumentAddress(issuerParty: string, symbol: string): string {
  return toAddress(keccak256(toUtf8Bytes(`CANTON_INSTRUMENT_V1:${issuerParty}:${symbol}`)));
}

export function cantonVerifyingContract(issuerParty: string): string {
  return toAddress(keccak256(toUtf8Bytes("CANTON_VERIFIER_V1:" + issuerParty)));
}

/** Canton party ids look like `hint::1220<hex fingerprint>`. */
export function isCantonPartyId(value: string): boolean {
  return /^[A-Za-z0-9_\-.]{1,185}::[0-9a-fA-F]{8,}$/.test(value);
}

export const ZERO_ADDRESS = "0x" + "00".repeat(20);
