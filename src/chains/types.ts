/**
 * Settlement ledgers. The control plane (maker/checker workflow, state machine,
 * audit, reconciliation) is chain-agnostic; every Canonical Settlement
 * Instruction (CSI) carries a `chain` field that the Chain Router uses to pick
 * the adapter. Adding a third ledger means adding one more adapter.
 */
export const CHAIN = {
  BESU: "BESU",
  CANTON: "CANTON",
} as const;

export type ChainKind = (typeof CHAIN)[keyof typeof CHAIN];

export const CHAINS: readonly ChainKind[] = [CHAIN.BESU, CHAIN.CANTON];

export function parseChain(value: unknown): ChainKind {
  const upper = String(value ?? "").toUpperCase();
  if (upper === CHAIN.BESU || upper === CHAIN.CANTON) return upper;
  throw new Error(`Unsupported chain: ${value}`);
}

/** CSI intents, identical to the on-chain SettlementConsumer / Daml mapping. */
export const INTENT = {
  MINT_ONLY: 0,
  BURN_AND_MINT: 1,
  BURN_ONLY: 2,
} as const;

export type Intent = (typeof INTENT)[keyof typeof INTENT];

/** EIP-712 struct signed by the bank's HSM/KMS key for both ledgers. */
export interface CanonicalSettlementInstruction {
  instructionId: string; // bytes32 hex
  messageDigest: string; // bytes32 hex
  asset: string; // address
  amount: bigint; // 18-decimal token units
  fromParty: string; // address
  toParty: string; // address
  valueTime: number;
  createdAt: number;
  expiry: number;
  intent: Intent;
  chainId: number;
  nonce: string; // bytes32 hex
}

/** A signed CSI plus the ledger-native ids it resolves to. */
export interface SignedInstruction {
  chain: ChainKind;
  csi: CanonicalSettlementInstruction;
  verifyingContract: string;
  /** Native references: Besu addresses, or Canton party ids / instrument symbol. */
  native: { asset: string; from?: string; to?: string };
  signature: string;
  signer: string;
}

export interface SubmitResult {
  /** Ledger proof of submission: Besu tx hash, or Canton updateId. */
  chainRef: string;
  /** The ledger already shows this instruction as executed (idempotent retry). */
  alreadyExecuted?: boolean;
}

export interface AdapterStatus {
  chain: ChainKind;
  mode: "sim" | "live";
  network: string;
  height: string;
  healthy: boolean;
  detail?: string;
}

/**
 * One implementation per ledger. The workflow, watcher and reconciliation only
 * talk to this interface.
 */
export interface ChainAdapter {
  readonly chain: ChainKind;
  readonly mode: "sim" | "live";
  /** Submit a signed instruction. Must be idempotent on csi.instructionId. */
  submit(instruction: SignedInstruction): Promise<SubmitResult>;
  /** True once the ledger shows the instruction as settled. */
  isExecuted(instructionId: string): Promise<boolean>;
  /** Total supply in 18-decimal units. */
  totalSupply(): Promise<bigint>;
  /** Balance of a native holder (Besu address / Canton party), 18-decimal units. */
  balanceOf(holder: string): Promise<bigint>;
  status(): Promise<AdapterStatus>;
}
