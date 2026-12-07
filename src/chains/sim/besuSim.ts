import { getAddress } from "ethers";
import { deriveInstructionId, recoverCsiSigner } from "../csi.js";
import { ChainProfile } from "../profile.js";
import { AdapterStatus, CHAIN, ChainAdapter, INTENT, SignedInstruction, SubmitResult } from "../types.js";
import { randomHex } from "../../util.js";

/** Role bits as in KeyRegistry.sol: bit n = may sign intent n. */
export const ROLE_ALL = (1 << INTENT.MINT_ONLY) | (1 << INTENT.BURN_AND_MINT) | (1 << INTENT.BURN_ONLY);

export class SettlementRevert extends Error {
  constructor(reason: string) {
    super(`execution reverted: ${reason}`);
    this.name = "SettlementRevert";
  }
}

/**
 * In-memory stand-in for the permissioned Besu network: SettlementConsumer +
 * KeyRegistry + Token.sol semantics (signature recovery, per-intent signer
 * roles, expiry, replay protection via executed(instructionId), ERC-20 balances).
 * Lets the demo run with no node; BesuLiveAdapter talks to a real network.
 */
export class SimBesuAdapter implements ChainAdapter {
  readonly chain = CHAIN.BESU;
  readonly mode = "sim" as const;
  private readonly executed = new Map<string, string>();
  private readonly balances = new Map<string, bigint>();
  private supply = 0n;
  private block = 1_000;

  constructor(
    private readonly profile: ChainProfile,
    private readonly signerRoles: Map<string, number>,
    private readonly now: () => number = () => Math.floor(Date.now() / 1000)
  ) {}

  async submit(i: SignedInstruction): Promise<SubmitResult> {
    const { csi } = i;
    const prior = this.executed.get(csi.instructionId);
    if (prior) return { chainRef: prior, alreadyExecuted: true };

    if (csi.chainId !== this.profile.chainId) throw new SettlementRevert("wrong chainId");
    if (getAddress(i.verifyingContract) !== this.profile.verifyingContract) throw new SettlementRevert("wrong verifyingContract");
    if (getAddress(csi.asset) !== this.profile.csiAsset) throw new SettlementRevert("unknown asset");
    if (deriveInstructionId(csi) !== csi.instructionId) throw new SettlementRevert("instructionId mismatch");
    if (csi.expiry < this.now()) throw new SettlementRevert("instruction expired");
    const signer = recoverCsiSigner(csi, i.verifyingContract, i.signature);
    const roles = this.signerRoles.get(signer) ?? 0;
    if ((roles & (1 << csi.intent)) === 0) throw new SettlementRevert("signer not authorized for intent");
    if (csi.amount <= 0n) throw new SettlementRevert("zero amount");

    const from = csi.fromParty.toLowerCase();
    const to = csi.toParty.toLowerCase();
    switch (csi.intent) {
      case INTENT.MINT_ONLY:
        this.credit(to, csi.amount);
        this.supply += csi.amount;
        break;
      case INTENT.BURN_AND_MINT:
        this.debit(from, csi.amount);
        this.credit(to, csi.amount);
        break;
      case INTENT.BURN_ONLY:
        this.debit(from, csi.amount);
        this.supply -= csi.amount;
        break;
      default:
        throw new SettlementRevert("unknown intent");
    }
    const txHash = randomHex(32);
    this.block += 1;
    this.executed.set(csi.instructionId, txHash);
    return { chainRef: txHash };
  }

  private credit(holder: string, amount: bigint) {
    this.balances.set(holder, (this.balances.get(holder) ?? 0n) + amount);
  }

  private debit(holder: string, amount: bigint) {
    const bal = this.balances.get(holder) ?? 0n;
    if (bal < amount) throw new SettlementRevert("ERC20: burn amount exceeds balance");
    this.balances.set(holder, bal - amount);
  }

  async isExecuted(instructionId: string): Promise<boolean> {
    return this.executed.has(instructionId);
  }

  async totalSupply(): Promise<bigint> {
    return this.supply;
  }

  async balanceOf(holder: string): Promise<bigint> {
    return this.balances.get(holder.toLowerCase()) ?? 0n;
  }

  async status(): Promise<AdapterStatus> {
    return { chain: this.chain, mode: this.mode, network: "模擬 Besu（IBFT 2.0，chainId " + this.profile.chainId + "）", height: String(this.block), healthy: true };
  }
}
