import type { LedgerIntent } from "./intent.js";
import type { SignAlgo, Signature, UnsignedPayload } from "./ledger.js";

/**
 * CustodyPort — 支柱 K 金鑰與簽章 (SA/SD v4 slides 14–17).
 *
 * Only the L3 intent orchestrator calls it. `sign` passes three gates or
 * refuses: (1) approval evidence (FIDO2 device signatures over intentHash,
 * N-of-M per key policy), (2) transaction notarisation (decode the
 * chain payload with the pillar's own decoder and compare with the approved
 * intent — what you see is what you sign), (3) key policy (tier, intent type,
 * limits, expiry).
 */

/** PwC three wallets + five powers (slide 15). */
export type KeyTier = "T0" | "T0e" | "T1m" | "T1r" | "TC" | "T2" | "T3";

export interface KeySpec {
  keyRef: string;
  tier: KeyTier;
  algo: SignAlgo;
  backend: "HSM" | "MPC" | "SOFTWARE";
  policyId: string;
}

export interface KeyInfo extends KeySpec {
  /** base64 SPKI DER */
  publicKey: string;
  createdAt: string;
  revoked: boolean;
}

/** WebAuthn-style assertion over the intent hash, from an approver's device (L4). */
export interface ApprovalEvidence {
  approverId: string;
  role: "MAKER" | "CHECKER" | "COMPLIANCE" | "DUTY_OFFICER" | "CLIENT";
  deviceKeyId: string;
  intentHash: string;
  /** base64 signature over intentHash bytes */
  signature: string;
  signedAt: string;
}

export interface SignRequest {
  requestId: string;
  keyRef: string;
  payload: UnsignedPayload;
  intent: LedgerIntent;
  approvals: ApprovalEvidence[];
  ruleDecisionHash: string;
  expiresAt: string;
}

export interface GateResult {
  gate: 1 | 2 | 3;
  ok: boolean;
  detail: string;
}

export interface SignResult {
  signatures: Signature[];
  receiptId: string;
  gateResults: GateResult[];
  signedAt: string;
}

export interface CeremonyEvidence {
  ceremonyId: string;
  participants: string[];
}

export interface AttestationReport {
  keyRef: string;
  backend: KeySpec["backend"];
  /** For SOFTWARE keys this says so plainly: not an HSM attestation. */
  statement: string;
}

export interface CustodyPort {
  createKey(spec: KeySpec): Promise<KeyInfo>;
  publicKey(keyRef: string): Promise<string>;
  sign(req: SignRequest): Promise<SignResult>;
  rotate(keyRef: string, ceremony: CeremonyEvidence): Promise<KeyInfo>;
  revoke(keyRef: string, reason: string): Promise<void>;
  attest(keyRef: string): Promise<AttestationReport>;
}

/** Approvals come from L4 devices; L3 asks for them with the intent hash. */
export interface ApprovalProvider {
  collect(intent: LedgerIntent, hash: string, ctx: { maker?: string; checker?: string; keyRefs: string[] }): Promise<ApprovalEvidence[]>;
}

/** Raised by `sign` when a gate refuses. */
export class CustodyRefusal extends Error {
  constructor(readonly gate: 1 | 2 | 3, readonly code: string, message: string) {
    super(message);
  }
}
