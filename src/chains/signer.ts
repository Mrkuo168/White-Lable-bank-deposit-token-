import { SigningKey, computeAddress, Wallet } from "ethers";

/**
 * Signs CSI digests on behalf of the bank. Production: an HSM / AWS KMS
 * secp256k1 key whose private key never leaves the hardware (see
 * docs/ARCHITECTURE.md, "金鑰與簽章"). The same key authorizes both ledgers:
 * Besu verifies it on-chain via KeyRegistry; on Canton it is kept as the
 * off-ledger authorization next to the node-hosted party's actAs.
 */
export interface InstructionSigner {
  readonly kind: "local-dev-key" | "kms" | "hsm";
  address(): string;
  signDigest(digest: string): Promise<string>;
}

/** Development signer: a secp256k1 key held in process memory. Never use in production. */
export class LocalKeySigner implements InstructionSigner {
  readonly kind = "local-dev-key" as const;
  private readonly key: SigningKey;

  constructor(privateKey?: string) {
    this.key = new SigningKey(privateKey || Wallet.createRandom().privateKey);
  }

  address(): string {
    return computeAddress(this.key.publicKey);
  }

  async signDigest(digest: string): Promise<string> {
    return this.key.sign(digest).serialized;
  }
}
