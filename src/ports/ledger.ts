import type { AssetId, LedgerIntent, PartyRef } from "./intent.js";

/**
 * LedgerPort — L1 基礎設施 (SA/SD v4 slide 11).
 *
 * The only way L3 touches a ledger. One interface for Canton, EVM (Besu /
 * FISC / Ethereum L2), Solana and the simulator. L1 never holds a private
 * key: `prepare` returns an unsigned payload whose `signerKeyRefs` name the
 * keys the custody pillar must use; `submit` takes the signatures.
 */

export type LedgerFamily = "CANTON" | "EVM" | "SOLANA" | "SIM";
export type SignAlgo = "ED25519" | "SECP256K1" | "P256";

export const CAPABILITIES = [
  "TOKEN_BASIC",
  "ALLOWLIST_ONCHAIN",
  "FREEZE_CLAWBACK",
  "ATOMIC_MULTI_LEG",
  "PRIVACY_SUBTX",
  "CONFIDENTIAL_AMOUNT",
  "CONTRACT_ESCROW",
  "CONTRACT_SWAP",
  "CONTRACT_MANDATE",
  "CONTRACT_COLLATERAL",
  "POLICY_WRAPPER",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface LedgerDescriptor {
  ledgerId: string;
  family: LedgerFamily;
  network: string;
  capabilities: Capability[];
  finality: { model: "IMMEDIATE" | "PROBABILISTIC" | "SEQUENCER_THEN_L1"; typicalSec: number };
  signAlgos: SignAlgo[];
}

/** The five powers of the token contract (PwC five-way separation, slide 15/23). */
export type ContractRole = "MINTER" | "BURNER" | "FREEZER" | "PAUSER" | "UPGRADER";

export interface AssetSpec {
  asset: AssetId;
  /** ContractSpec implementing the asset (e.g. TOKEN@1.0.0). */
  specId: string;
  version: string;
  scale: number;
  /** Holders must be on the on-chain allowlist (IDENTITY guardrail). */
  allowlisted: boolean;
  /** Key holding each role. L1 stores keyRefs and public keys only, never private keys. */
  roles: Partial<Record<ContractRole, KeyBinding>>;
  /** Hard cap enforced on-chain; undefined = none. Decimal string. */
  supplyCap?: string;
  metadata?: Record<string, string>;
}

export interface NativeAssetRef {
  asset: AssetId;
  ledgerId: string;
  nativeId: string;
}

export interface NativeAccountRef {
  party: PartyRef;
  asset?: AssetId;
  nativeId: string;
}

/** A key as L1 sees it: reference + public key (base64 SPKI DER). */
export interface KeyBinding {
  keyRef: string;
  publicKey: string;
  algo: SignAlgo;
}

export interface AccountSpec {
  party: PartyRef;
  /** Key allowed to move this account's holdings (custodial wallet). */
  controller: KeyBinding;
  /** System accounts (bank books, contract escrow) are exempt from the allowlist. */
  system?: boolean;
}

export interface UnsignedPayload {
  payloadId: string;
  intentId: string;
  ledgerId: string;
  family: LedgerFamily;
  /** Chain-native transaction bytes, base64. */
  chainPayload: string;
  /** Digests to sign, hex, one per signerKeyRef. */
  digests: string[];
  algo: SignAlgo;
  signerKeyRefs: string[];
  notBefore: string;
  expiresAt: string;
  decodedIntent: LedgerIntent;
}

export interface Signature {
  keyRef: string;
  algo: SignAlgo;
  /** base64 */
  signature: string;
}

export interface SubmitReceipt {
  intentId: string;
  ledgerRef: string;
  duplicate: boolean;
}

export type FinalityState = "SUBMITTED" | "INCLUDED" | "FINAL" | "REJECTED" | "EXPIRED";

export interface FinalityEvent {
  intentId: string;
  state: FinalityState;
  ledgerRef?: string;
  /** Normalised reason code on REJECTED / EXPIRED (P8: L3 never parses chain errors). */
  reason?: RejectReason;
  detail?: string;
  at: string;
}

export type RejectReason =
  | "NOT_ALLOWLISTED"
  | "INSUFFICIENT_BALANCE"
  | "PAUSED"
  | "FROZEN"
  | "BAD_SIGNATURE"
  | "ROLE_MISSING"
  | "SUPPLY_CAP"
  | "UNKNOWN_ASSET"
  | "UNKNOWN_ACCOUNT"
  | "CAPABILITY_MISSING"
  | "INVALID_INTENT"
  | "EXPIRED"
  | "LEDGER_ERROR";

export interface LedgerMove {
  asset: AssetId;
  from?: PartyRef;
  to?: PartyRef;
  amount: string;
}

export interface LedgerEvent {
  cursor: string;
  ledgerRef: string;
  intentId: string;
  type: LedgerIntent["type"];
  moves: LedgerMove[];
  contract?: LedgerIntent["contract"];
  memo?: string;
  at: string;
}

export interface AdapterHealth {
  ok: boolean;
  height: string;
  detail?: string;
}

export interface LedgerPort {
  describe(): LedgerDescriptor;
  bindAsset(spec: AssetSpec): Promise<NativeAssetRef>;
  openAccount(spec: AccountSpec, asset?: AssetId): Promise<NativeAccountRef>;
  prepare(intent: LedgerIntent): Promise<UnsignedPayload>;
  submit(payload: UnsignedPayload, signatures: Signature[]): Promise<SubmitReceipt>;
  track(intentId: string): AsyncIterable<FinalityEvent>;
  balanceOf(party: PartyRef, asset: AssetId): Promise<string>;
  supplyOf(asset: AssetId): Promise<string>;
  isExecuted(intentId: string): Promise<boolean>;
  events(cursor?: string): AsyncIterable<LedgerEvent>;
  health(): Promise<AdapterHealth>;
}

/** Thrown by `prepare` when the intent cannot be encoded (capability, unknown asset…). */
export class LedgerRefusal extends Error {
  constructor(readonly reason: RejectReason, message: string) {
    super(message);
  }
}
