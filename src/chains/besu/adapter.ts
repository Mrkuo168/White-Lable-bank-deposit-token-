import { Contract, JsonRpcProvider, Signer } from "ethers";
import { AdapterStatus, CHAIN, ChainAdapter, SignedInstruction, SubmitResult } from "../types.js";

const SETTLEMENT_ABI = [
  "function settle(((bytes32 instructionId,bytes32 messageDigest,address asset,uint256 amount," +
    "address fromParty,address toParty,uint64 valueTime,uint64 createdAt," +
    "uint64 expiry,uint8 intent,uint256 chainId,bytes32 nonce) instruction, bytes signature) report) external",
  "function executed(bytes32) view returns (bool)",
];

const TOKEN_ABI = ["function totalSupply() view returns (uint256)", "function balanceOf(address) view returns (uint256)"];

export interface BesuLiveConfig {
  rpcUrl: string;
  settlementContract: string;
  tokenAddress: string;
  /**
   * Relayer transaction signer. Production: a KMS-backed ethers Signer
   * (address whitelisted on the permissioned network). Dev: an ethers Wallet.
   */
  relayer?: (provider: JsonRpcProvider) => Signer;
}

/** Hyperledger Besu path: SettlementConsumer.settle(report) on a private IBFT network. */
export class BesuLiveAdapter implements ChainAdapter {
  readonly chain = CHAIN.BESU;
  readonly mode = "live" as const;
  private readonly provider: JsonRpcProvider;
  private readonly reader: Contract;
  private readonly token: Contract;
  private writer?: Contract;

  constructor(private readonly cfg: BesuLiveConfig) {
    this.provider = new JsonRpcProvider(cfg.rpcUrl);
    this.reader = new Contract(cfg.settlementContract, SETTLEMENT_ABI, this.provider);
    this.token = new Contract(cfg.tokenAddress, TOKEN_ABI, this.provider);
  }

  private getWriter(): Contract {
    if (!this.writer) {
      if (!this.cfg.relayer) throw new Error("Besu relayer signer is not configured (BESU_RELAYER_KEY)");
      this.writer = new Contract(this.cfg.settlementContract, SETTLEMENT_ABI, this.cfg.relayer(this.provider));
    }
    return this.writer;
  }

  async submit(i: SignedInstruction): Promise<SubmitResult> {
    if (await this.isExecuted(i.csi.instructionId)) return { chainRef: "already-executed", alreadyExecuted: true };
    const tx = await this.getWriter().settle(
      { instruction: { ...i.csi }, signature: i.signature },
      { type: 0, gasPrice: 0, gasLimit: 2_000_000 }
    );
    const receipt = await tx.wait();
    return { chainRef: receipt.hash };
  }

  async isExecuted(instructionId: string): Promise<boolean> {
    return this.reader.executed(instructionId);
  }

  async totalSupply(): Promise<bigint> {
    return this.token.totalSupply();
  }

  async balanceOf(holder: string): Promise<bigint> {
    return this.token.balanceOf(holder);
  }

  async status(): Promise<AdapterStatus> {
    try {
      const n = await this.provider.getBlockNumber();
      return { chain: this.chain, mode: this.mode, network: `Besu RPC ${this.cfg.rpcUrl}`, height: String(n), healthy: true };
    } catch (e) {
      return { chain: this.chain, mode: this.mode, network: `Besu RPC ${this.cfg.rpcUrl}`, height: "-", healthy: false, detail: String(e) };
    }
  }
}
