import type { LedgerIntent } from "./intent.js";

/**
 * CompliancePort — 支柱 C 合規與身分 (SA/SD v4 slides 5, 7, 21).
 *
 * GL1 programmable compliance, off-chain half: identity (personal data stays
 * here; only an eligibility credential goes on-chain), KYC tier, sanctions,
 * transaction monitoring, AI fraud. Every decision carries a versioned rule
 * pack and a `decisionHash`, which travels with the intent to the key pillar
 * and the audit trail (compliance proof).
 */

export type Tier = "BASIC" | "STANDARD" | "ENHANCED" | "INSTITUTION";

export interface Credential {
  id: string;
  subject: string;
  wallet: string;
  tier: Tier;
  perTxLimit: number;
  issuedAt: string;
  expiresAt: string;
  revoked: boolean;
  flags: string[];
}

export interface Decision {
  ok: boolean;
  score: number;
  reasons: string[];
  engine: string;
  rulePack: string;
  decisionHash: string;
}

export interface CreditDecision extends Decision {
  limit: number;
  rateBps: number;
}

export interface IntentScreen extends Decision {
  /** HTTP-style code for the first refusal reason (e.g. NOT_ALLOWLISTED). */
  code?: string;
}

export interface CompliancePort {
  readonly rulePack: string;
  // identity & credentials
  issueCredential(input: { subject: string; wallet: string; tier: Tier; validDays?: number; flags?: string[] }): Promise<Credential>;
  revokeCredential(wallet: string): Promise<void>;
  credential(wallet: string): Promise<Credential | undefined>;
  /** Why `wallet` may not move `amount` (undefined = may). */
  refusal(wallet: string, amount: number, flag?: string): Promise<string | undefined>;
  // screening of every intent before it is signed
  screen(intent: LedgerIntent, ctx: { receivers: Array<{ party: string; system: boolean; amount: number }> }): Promise<IntentScreen>;
  // decision hooks used by applications
  identityReview(doc: { name: string; idNo: string; selfieMatch?: number; docTampered?: boolean }): Promise<Decision>;
  documentReview(docs: Array<{ kind: string; ok: boolean; note?: string }>): Promise<Decision>;
  paymentFraud(p: { amount: number; payer: string; payee: string; newPayee?: boolean; hour?: number }): Promise<Decision>;
  sanctions(p: { name: string; country: string }): Promise<Decision>;
  agentDrift(p: { mandatePurpose: string[]; purpose: string; amount: number; perTxCap: number }): Promise<Decision>;
  credit(p: { income?: number; collateralValue?: number; receivable?: number; history?: number }): Promise<CreditDecision>;
}
