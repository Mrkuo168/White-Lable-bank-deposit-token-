import type { Capability, ContractRole, LedgerFamily } from "./ledger.js";

/**
 * ContractSpec — L2 資產與合約 (SA/SD v4 slide 23).
 *
 * One specification, several on-chain implementations. L3 only refers to a
 * spec id + version; which Daml package / Solidity contract / Solana program
 * implements it on a given ledger is a `ContractImpl` record.
 */

export type SpecId =
  | "TOKEN"
  | "IDENTITY"
  | "ESCROW"
  | "GOVERNANCE"
  | "POLICY_WRAPPER"
  | "SWAP"
  | "MANDATE"
  | "COLLATERAL"
  | "LOAN"
  | "RECEIVABLE"
  | "FISC_TEMPLATE";

/** PwC four contract groups (+ GL1 policy wrapper, + application contracts). */
export type ContractGroup = "TOKEN" | "IDENTITY" | "SETTLEMENT" | "GOVERNANCE" | "POLICY" | "APPLICATION";

export interface FnSpec {
  name: string;
  /** Role that must sign, or "ANY" (e.g. release once conditions are met). */
  role: ContractRole | "OPERATOR" | "PARTY" | "ANY";
  preconditions: string[];
}

export interface EventSpec {
  name: string;
  fields: string[];
}

export interface TestVector {
  name: string;
  /** Scenario id in apps/scenarios.ts that exercises this vector. */
  scenario?: string;
  given: string;
  expect: string;
}

export interface ContractSpec {
  specId: SpecId;
  group: ContractGroup;
  version: string;
  title: string;
  roles: ContractRole[];
  calls: FnSpec[];
  events: EventSpec[];
  invariants: string[];
  requiredCapabilities: Capability[];
  goldenTests: TestVector[];
}

export interface ContractImpl {
  specId: SpecId;
  version: string;
  ledgerFamily: LedgerFamily;
  /** Source file / package that implements the spec on that ledger. */
  artifact: string;
  /** sha256 of the artifact source, hex (filled by the registry). */
  artifactHash?: string;
  auditReportId?: string;
  deployedRef?: string;
  owner: "BANK" | "EXTERNAL";
  status: "REFERENCE" | "IMPLEMENTED" | "PLANNED" | "REGISTER_ONLY";
}

/** A finalised token movement as L3 reports it back (whole units). */
export interface TxRef {
  txId: string;
  type: "MINT" | "BURN" | "TRANSFER";
  asset: string;
  amount: number;
  from?: string;
  to?: string;
}

/** How a reference contract asks L3 to move tokens (dependency inversion: L2 → port only). */
export interface ContractExecutor {
  /** Moves tokens as one atomic CONTRACT_CALL intent; resolves to ledger refs. */
  call(
    spec: SpecId,
    call: string,
    args: Record<string, string>,
    legs: Array<{ asset: string; from: string; to: string; amount: number }>,
    memo: string,
    scenario?: string,
  ): Promise<TxRef[]>;
  /** Opens the on-ledger account that holds a contract's escrowed tokens. */
  openContractAccount(contractId: string): Promise<string>;
  balance(party: string, asset: string): number;
  now(): Date;
}
