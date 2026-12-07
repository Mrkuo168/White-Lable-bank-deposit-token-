import { ChainProfile } from "../profile.js";
import { AdapterStatus, CHAIN, ChainAdapter, INTENT, SignedInstruction, SubmitResult } from "../types.js";
import { randomHex } from "../../util.js";
import { CsiRejected, SignerRoles, verifyCsi } from "../verify.js";

export class LedgerRejection extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "LedgerRejection";
  }
}

interface Holding {
  cid: string;
  owner: string;
  amount: bigint;
}

export interface SimCantonConfig {
  profile: ChainProfile;
  issuerParty: string;
  /** Parties the relayer's Ledger API user may actAs (node-hosted parties). */
  relayerActAs: Set<string>;
  /** Parties with an Account contract (onboarded custody wallets). */
  accounts: Set<string>;
  /** Parties with an active KycApproval. */
  kyc: Set<string>;
  supplyCap: bigint;
  /** Bank CSI keys and their intent roles, checked off-ledger as CantonLiveAdapter does. */
  signerRoles: SignerRoles;
  now?: () => number;
}

/**
 * In-memory stand-in for a Canton participant running the DepositToken DAR:
 * UTXO Holdings with largest-first coin selection and change, SupplyState with
 * supplyCap, one SettlementReceipt per instruction, commandId deduplication,
 * and actAs authorization of the relayer user. CantonLiveAdapter talks to a
 * real participant through the JSON Ledger API v2.
 */
export class SimCantonAdapter implements ChainAdapter {
  readonly chain = CHAIN.CANTON;
  readonly mode = "sim" as const;
  private holdings: Holding[] = [];
  private readonly receipts = new Map<string, string>();
  private supply = 0n;
  private offset = 0;

  constructor(private readonly cfg: SimCantonConfig) {}

  async submit(i: SignedInstruction): Promise<SubmitResult> {
    const { csi } = i;
    const prior = this.receipts.get(csi.instructionId);
    if (prior) return { chainRef: prior, alreadyExecuted: true };

    if (csi.chainId !== this.cfg.profile.chainId) throw new LedgerRejection("INVALID_ARGUMENT", "CSI signed for another chain");
    try {
      verifyCsi(i, this.cfg.profile, this.cfg.signerRoles, (this.cfg.now ?? (() => Math.floor(Date.now() / 1000)))());
    } catch (err) {
      if (err instanceof CsiRejected) throw new LedgerRejection("PERMISSION_DENIED", err.message);
      throw err;
    }
    const { from, to } = i.native;
    const amount = csi.amount;
    switch (csi.intent) {
      case INTENT.MINT_ONLY: {
        this.requireActAs([this.cfg.issuerParty]);
        this.requireAccount(to);
        if (this.supply + amount > this.cfg.supplyCap) throw new LedgerRejection("FAILED_PRECONDITION", "supplyCap exceeded");
        this.holdings.push({ cid: this.cid(), owner: to!, amount });
        this.supply += amount;
        break;
      }
      case INTENT.BURN_AND_MINT: {
        this.requireActAs([from!, to!]);
        this.requireAccount(from);
        this.requireAccount(to);
        if (!this.cfg.kyc.has(to!)) throw new LedgerRejection("FAILED_PRECONDITION", "recipient has no active KycApproval");
        this.spend(from!, amount);
        this.holdings.push({ cid: this.cid(), owner: to!, amount });
        break;
      }
      case INTENT.BURN_ONLY: {
        this.requireActAs([from!]);
        this.requireAccount(from);
        this.spend(from!, amount);
        this.supply -= amount;
        break;
      }
      default:
        throw new LedgerRejection("INVALID_ARGUMENT", "unknown intent");
    }
    this.offset += 1;
    const updateId = "1220" + randomHex(32).slice(2);
    this.receipts.set(csi.instructionId, updateId);
    return { chainRef: updateId };
  }

  private cid(): string {
    return "00" + randomHex(32).slice(2);
  }

  private requireActAs(parties: string[]) {
    for (const p of parties) {
      if (!p || !this.cfg.relayerActAs.has(p)) {
        throw new LedgerRejection("PERMISSION_DENIED", `relayer user may not actAs ${p}`);
      }
    }
  }

  private requireAccount(party: string | undefined) {
    if (!party || !this.cfg.accounts.has(party)) throw new LedgerRejection("NOT_FOUND", `Account for ${party} not found on ledger`);
  }

  /** Largest-first coin selection; archives inputs and creates change. */
  private spend(owner: string, amount: bigint) {
    const mine = this.holdings.filter((h) => h.owner === owner).sort((a, b) => (a.amount === b.amount ? 0 : a.amount > b.amount ? -1 : 1));
    const picked: Holding[] = [];
    let total = 0n;
    for (const h of mine) {
      if (total >= amount) break;
      picked.push(h);
      total += h.amount;
    }
    if (total < amount) throw new LedgerRejection("FAILED_PRECONDITION", `insufficient holdings for ${owner}`);
    const archived = new Set(picked.map((h) => h.cid));
    this.holdings = this.holdings.filter((h) => !archived.has(h.cid));
    if (total > amount) this.holdings.push({ cid: this.cid(), owner, amount: total - amount });
  }

  async isExecuted(instructionId: string): Promise<boolean> {
    return this.receipts.has(instructionId);
  }

  async totalSupply(): Promise<bigint> {
    return this.supply;
  }

  async balanceOf(holder: string): Promise<bigint> {
    return this.holdings.filter((h) => h.owner === holder).reduce((a, h) => a + h.amount, 0n);
  }

  /** Number of active Holding contracts (UTXOs) of a party. */
  holdingCount(holder: string): number {
    return this.holdings.filter((h) => h.owner === holder).length;
  }

  async status(): Promise<AdapterStatus> {
    return { chain: this.chain, mode: this.mode, network: "模擬 Canton（銀行間私有同步器 deposits）", height: String(this.offset), healthy: true };
  }
}
