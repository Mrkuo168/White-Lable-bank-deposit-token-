import { createHash } from "node:crypto";
import { LedgerIntent, toMinor } from "../../ports/intent.js";
import type { LedgerFamily, UnsignedPayload } from "../../ports/ledger.js";
import { canonicalJson } from "../../util.js";

/**
 * Gate 2 (transaction notarisation): the key pillar's OWN decoder for each
 * ledger family. It must not trust L1's `decodedIntent`; it re-derives what
 * the chain payload will do and compares it field by field with the intent
 * the approvers signed (SA/SD v4 slide 7, D-2).
 */
export interface PayloadDecoder {
  family: LedgerFamily;
  /** Returns mismatches (empty = payload does exactly what the intent says). */
  compare(payload: UnsignedPayload, intent: LedgerIntent): string[];
}

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export const simDecoder: PayloadDecoder = {
  family: "SIM",
  compare(p, intent) {
    const out: string[] = [];
    const bytes = Buffer.from(p.chainPayload, "base64");
    let tx: {
      ledgerId: string; intentId: string; type: string; expiresAt: string; signers: string[];
      contract?: unknown; ops: Array<{ op: string; asset?: string; from?: string; to?: string; minor?: string; account?: string }>;
    };
    try {
      tx = JSON.parse(bytes.toString("utf8"));
    } catch {
      return ["chainPayload is not a SIM transaction"];
    }
    const digest = sha256(bytes);
    if (p.digests.some((d) => d !== digest)) out.push("digest ≠ SHA-256(chainPayload)");
    if (tx.intentId !== intent.intentId) out.push("intentId differs");
    if (tx.type !== intent.type) out.push(`type ${tx.type} ≠ ${intent.type}`);
    if (tx.expiresAt !== intent.expiresAt) out.push("expiresAt differs");
    if (canonicalJson(tx.contract ?? null) !== canonicalJson(intent.contract ?? null)) out.push("contract call differs");
    if (canonicalJson([...tx.signers].sort()) !== canonicalJson([...p.signerKeyRefs].sort())) out.push("signer list differs");
    const tokenOps = tx.ops.filter((o) => ["MINT", "BURN", "XFER"].includes(o.op));
    if (intent.contract && ["IDENTITY", "GOVERNANCE"].includes(intent.contract.specId)) {
      if (tokenOps.length) out.push("governance call moves tokens");
      const acct = intent.contract.args.account;
      if (acct && !tx.ops.every((o) => o.account === acct)) out.push("governance call targets another account");
      return out;
    }
    if (tokenOps.length !== tx.ops.length) out.push("unexpected non-token ops");
    if (tokenOps.length !== intent.legs.length) out.push(`${tokenOps.length} ops ≠ ${intent.legs.length} legs`);
    intent.legs.forEach((l, i) => {
      const o = tokenOps[i];
      if (!o) return;
      const want = intent.type === "MINT" ? "MINT" : intent.type === "BURN" ? "BURN" : "XFER";
      if (o.op !== want) out.push(`leg ${i}: op ${o.op} ≠ ${want}`);
      if (o.asset !== (l.asset ?? intent.asset)) out.push(`leg ${i}: asset differs`);
      if (want !== "MINT" && o.from !== l.from) out.push(`leg ${i}: from differs`);
      if (want !== "BURN" && o.to !== l.to) out.push(`leg ${i}: to differs`);
      let minor: bigint | undefined;
      try {
        minor = toMinor(l.amount, l.scale);
      } catch {
        out.push(`leg ${i}: bad amount`);
      }
      if (minor !== undefined && o.minor !== minor.toString()) out.push(`leg ${i}: amount differs`);
    });
    return out;
  },
};

/**
 * Canton prepared transactions are protobuf (Ledger API v2 interactive
 * submission). Re-computing the prepared-transaction hash needs the hashing
 * scheme implementation, which this repo does not have yet (R3). Fail-closed
 * (P8): refuse unless the operator explicitly trusts the preparing
 * participant, and say so in the gate result.
 */
export function cantonDecoder(opts: { trustPreparingParticipant: boolean }): PayloadDecoder {
  return {
    family: "CANTON",
    compare(p, intent) {
      if (!opts.trustPreparingParticipant) return ["Canton prepared-transaction decoder not implemented (R3); refusing (fail-closed)"];
      const out: string[] = [];
      if (p.intentId !== intent.intentId) out.push("intentId differs");
      if (canonicalJson(p.decodedIntent) !== canonicalJson(intent)) out.push("decodedIntent differs from approved intent");
      return out;
    },
  };
}
