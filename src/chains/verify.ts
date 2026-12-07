import { getAddress } from "ethers";
import { deriveInstructionId, recoverCsiSigner } from "./csi.js";
import { ChainProfile } from "./profile.js";
import { SignedInstruction } from "./types.js";

/** Signer address -> intent bit mask, as KeyRegistry.roleMask on Besu. */
export type SignerRoles = Map<string, number>;

export class CsiRejected extends Error {
  constructor(reason: string) {
    super(`CSI rejected: ${reason}`);
    this.name = "CsiRejected";
  }
}

/**
 * Off-ledger CSI check for ledgers that cannot verify an EIP-712 signature
 * themselves (Canton). On Besu, SettlementConsumer does the same checks
 * on-chain. Without this, whoever can call the relayer (or edit a stored
 * instruction) could move tokens with the relayer's actAs rights alone.
 */
export function verifyCsi(
  i: SignedInstruction,
  profile: ChainProfile,
  signerRoles: SignerRoles,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): string {
  const { csi } = i;
  if (csi.chainId !== profile.chainId) throw new CsiRejected("signed for another chain");
  if (getAddress(i.verifyingContract) !== getAddress(profile.verifyingContract)) throw new CsiRejected("wrong verifyingContract");
  if (getAddress(csi.asset) !== getAddress(profile.csiAsset) || i.native.asset !== profile.nativeAsset) throw new CsiRejected("unknown asset");
  if (deriveInstructionId(csi) !== csi.instructionId) throw new CsiRejected("instructionId does not match its fields");
  if (csi.expiry < nowSeconds) throw new CsiRejected("instruction expired");
  // Same bounds as SettlementConsumer on Besu: at most 1 day of validity, 5 minutes of clock skew.
  if (csi.expiry <= csi.createdAt || csi.expiry - csi.createdAt > 86_400) throw new CsiRejected("validity window too long");
  if (csi.createdAt > nowSeconds + 300) throw new CsiRejected("created in the future");
  if (csi.amount <= 0n) throw new CsiRejected("amount must be positive");
  for (const [field, native] of [["fromParty", i.native.from], ["toParty", i.native.to]] as const) {
    if (native && getAddress(profile.toCsiParty(native)) !== getAddress(csi[field])) {
      throw new CsiRejected(`${field} does not match the signed CSI`);
    }
  }
  const signer = getAddress(recoverCsiSigner(csi, i.verifyingContract, i.signature));
  const roles = signerRoles.get(signer) ?? 0;
  if (!Number.isInteger(csi.intent) || csi.intent < 0 || csi.intent > 7 || (roles & (1 << csi.intent)) === 0) {
    throw new CsiRejected(`signer ${signer} is not authorized for intent ${csi.intent}`);
  }
  return signer;
}

/** Normalizes signer addresses so lookups match recoverAddress output. */
export function signerRoles(entries: Array<[string, number]>): SignerRoles {
  return new Map(entries.map(([addr, roles]) => [getAddress(addr), roles]));
}
