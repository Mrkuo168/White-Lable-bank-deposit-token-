import { keccak256, toUtf8Bytes } from "ethers";
import { buildCsi, csiDigest, ZERO_ADDRESS } from "./csi.js";
import { ChainProfile } from "./profile.js";
import { InstructionSigner } from "./signer.js";
import { Intent, SignedInstruction } from "./types.js";
import { canonicalJson, randomHex } from "../util.js";

export interface NewInstruction {
  profile: ChainProfile;
  intent: Intent;
  /** Native holder ids (Besu address / Canton party). Omit `from` for mints. */
  from?: string;
  to?: string;
  amountRaw: bigint;
  /** Business payload hashed into messageDigest (request id, approvals...). */
  reference: Record<string, unknown>;
  ttlSeconds?: number;
  now?: number;
}

/**
 * Builds the Canonical Settlement Instruction (CSI v2: CSI + chain field) and
 * signs its EIP-712 digest. One envelope, one signing path for both ledgers.
 */
export async function buildSignedInstruction(input: NewInstruction, signer: InstructionSigner): Promise<SignedInstruction> {
  const { profile } = input;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const csi = buildCsi({
    messageDigest: keccak256(toUtf8Bytes(canonicalJson(input.reference))),
    asset: profile.csiAsset,
    amount: input.amountRaw,
    fromParty: input.from ? profile.toCsiParty(input.from) : ZERO_ADDRESS,
    toParty: input.to ? profile.toCsiParty(input.to) : ZERO_ADDRESS,
    valueTime: now,
    createdAt: now,
    expiry: now + (input.ttlSeconds ?? 3600),
    intent: input.intent,
    chainId: profile.chainId,
    nonce: randomHex(32),
  });
  const signature = await signer.signDigest(csiDigest(csi, profile.verifyingContract));
  return {
    chain: profile.chain,
    csi,
    verifyingContract: profile.verifyingContract,
    native: { asset: profile.nativeAsset, from: input.from, to: input.to },
    signature,
    signer: signer.address(),
  };
}
