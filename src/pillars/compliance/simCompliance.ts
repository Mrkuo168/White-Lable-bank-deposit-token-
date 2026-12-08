import { createHash } from "node:crypto";
import type { LedgerIntent } from "../../ports/intent.js";
import type { CompliancePort, Credential, CreditDecision, Decision, IntentScreen, Tier } from "../../ports/compliance.js";
import { canonicalJson, HttpError } from "../../util.js";

/**
 * 支柱 C 合規與身分 — rule-based stand-in behind CompliancePort.
 *
 * GL1 programmable compliance, off-chain half (SA/SD v4 slide 21): the
 * credential registry keeps the subject and tier (personal data never goes
 * on-chain; L3 writes only an allowlist entry through the IDENTITY contract),
 * and every decision is stamped with a versioned rule pack and a
 * decisionHash = SHA-256(canonicalJSON({rulePack, input, outcome})).
 *
 * These are deterministic RULES, not models: they make the scenarios
 * testable and show where AI fraud / AML / credit engines plug in.
 */

export const RULE_PACK = "twdtd-rules@1.1.0";

export const TIER_LIMIT: Record<Tier, number> = {
  BASIC: 50_000,
  STANDARD: 2_000_000,
  ENHANCED: 50_000_000,
  INSTITUTION: 5_000_000_000,
};

/** Demo sanctions list (fictitious). */
const SANCTIONED = new Set(["ACME SHADOW TRADING", "NORTHWIND EMBARGOED LTD"]);
const HIGH_RISK_COUNTRIES = new Set(["KP", "IR"]);

export interface DecisionRecord {
  kind: string;
  decisionHash: string;
  ok: boolean;
  at: string;
}

export class SimCompliance implements CompliancePort {
  readonly rulePack = RULE_PACK;
  readonly engine = "rule-based";
  private readonly byWallet = new Map<string, Credential>();
  private seq = 0;
  /** Decision log (compliance proofs), newest last. */
  readonly decisions: DecisionRecord[] = [];

  constructor(private readonly clock: () => Date = () => new Date()) {}

  private stamp<T extends Omit<Decision, "rulePack" | "decisionHash" | "engine">>(kind: string, input: unknown, d: T): T & Decision {
    const decisionHash = createHash("sha256").update(canonicalJson({ rulePack: RULE_PACK, kind, input, ok: d.ok, reasons: d.reasons })).digest("hex");
    this.decisions.push({ kind, decisionHash, ok: d.ok, at: this.clock().toISOString() });
    return { ...d, engine: this.engine, rulePack: RULE_PACK, decisionHash };
  }

  // --- identity & credentials -----------------------------------------------------

  async issueCredential(input: { subject: string; wallet: string; tier: Tier; validDays?: number; flags?: string[] }): Promise<Credential> {
    const existing = this.byWallet.get(input.wallet);
    if (existing && !existing.revoked && existing.subject !== input.subject) {
      throw new HttpError(409, "WALLET_BOUND", "錢包已綁定其他持有人的憑證，憑證不可轉讓");
    }
    const now = this.clock();
    const c: Credential = {
      id: `VC-${String(++this.seq).padStart(5, "0")}`,
      subject: input.subject,
      wallet: input.wallet,
      tier: input.tier,
      perTxLimit: TIER_LIMIT[input.tier],
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + (input.validDays ?? 365) * 86_400_000).toISOString(),
      revoked: false,
      flags: input.flags ?? [],
    };
    this.byWallet.set(input.wallet, c);
    return c;
  }

  async revokeCredential(wallet: string): Promise<void> {
    const c = this.byWallet.get(wallet);
    if (c) c.revoked = true;
  }

  async credential(wallet: string): Promise<Credential | undefined> {
    const c = this.byWallet.get(wallet);
    return c ? { ...c } : undefined;
  }

  /** Synchronous read for snapshots (simulator only). */
  credentialSync(wallet: string): Credential | undefined {
    return this.byWallet.get(wallet);
  }

  async refusal(wallet: string, amount: number, flag?: string): Promise<string | undefined> {
    return this.refusalSync(wallet, amount, flag);
  }

  private refusalSync(wallet: string, amount: number, flag?: string): string | undefined {
    const c = this.byWallet.get(wallet);
    if (!c) return "錢包未持有效憑證（不在白名單）";
    if (c.revoked) return "憑證已撤銷";
    if (Date.parse(c.expiresAt) < this.clock().getTime()) return "憑證已過期";
    if (amount > c.perTxLimit) return `超過憑證等級 ${c.tier} 單筆上限 ${c.perTxLimit.toLocaleString("en-US")}`;
    if (flag && !c.flags.includes(flag)) return `憑證缺少資格 ${flag}`;
    return undefined;
  }

  // --- intent screening (every intent, before signing) ----------------------------

  async screen(intent: LedgerIntent, ctx: { receivers: Array<{ party: string; system: boolean; amount: number }> }): Promise<IntentScreen> {
    const reasons: string[] = [];
    let code: string | undefined;
    for (const r of ctx.receivers) {
      if (r.system) continue;
      const why = this.refusalSync(r.party, r.amount);
      if (why) {
        reasons.push(`${r.party} 不得收受 ${intent.asset}：${why}`);
        code ??= "NOT_ALLOWLISTED";
      }
    }
    const d = this.stamp("SCREEN", { intentId: intent.intentId, type: intent.type, asset: intent.asset, legs: intent.legs, contract: intent.contract }, { ok: reasons.length === 0, score: reasons.length ? 100 : 0, reasons });
    return { ...d, code };
  }

  // --- decision hooks -------------------------------------------------------------

  async identityReview(doc: { name: string; idNo: string; selfieMatch?: number; docTampered?: boolean }): Promise<Decision> {
    const reasons: string[] = [];
    if (!/^[A-Z][12]\d{8}$/.test(doc.idNo)) reasons.push("身分證字號格式不符");
    if (doc.docTampered) reasons.push("證件影像疑似竄改");
    if ((doc.selfieMatch ?? 1) < 0.85) reasons.push("活體比對分數過低（疑似深偽或冒用）");
    return this.stamp("IDENTITY", { name: doc.name, selfieMatch: doc.selfieMatch, docTampered: doc.docTampered }, { ok: reasons.length === 0, score: reasons.length ? 90 : 5, reasons });
  }

  async documentReview(docs: Array<{ kind: string; ok: boolean; note?: string }>): Promise<Decision> {
    const bad = docs.filter((d) => !d.ok);
    return this.stamp("DOCUMENTS", docs, { ok: docs.length > 0 && bad.length === 0, score: bad.length ? 80 : 10, reasons: bad.map((d) => `${d.kind}：${d.note ?? "不符"}`) });
  }

  async paymentFraud(p: { amount: number; payer: string; payee: string; newPayee?: boolean; hour?: number }): Promise<Decision> {
    let score = 5;
    const reasons: string[] = [];
    if (p.newPayee) (score += 25), reasons.push("首次收款對象");
    if (p.amount > 100_000) (score += 30), reasons.push("金額高於零售常態");
    if (p.hour !== undefined && (p.hour < 6 || p.hour >= 23)) (score += 20), reasons.push("深夜交易");
    return this.stamp("FRAUD", p, { ok: score < 60, score, reasons });
  }

  async sanctions(p: { name: string; country: string }): Promise<Decision> {
    const reasons: string[] = [];
    if (SANCTIONED.has(p.name.trim().toUpperCase())) reasons.push("命中制裁名單");
    if (HIGH_RISK_COUNTRIES.has(p.country.toUpperCase())) reasons.push("高風險國家");
    return this.stamp("SANCTIONS", p, { ok: reasons.length === 0, score: reasons.length ? 100 : 0, reasons });
  }

  async agentDrift(p: { mandatePurpose: string[]; purpose: string; amount: number; perTxCap: number }): Promise<Decision> {
    const reasons: string[] = [];
    if (!p.mandatePurpose.includes(p.purpose)) reasons.push(`用途 ${p.purpose} 不在授權範圍`);
    if (p.amount > p.perTxCap) reasons.push("超過單筆授權上限");
    return this.stamp("AGENT", p, { ok: reasons.length === 0, score: reasons.length ? 85 : 10, reasons });
  }

  async credit(p: { income?: number; collateralValue?: number; receivable?: number; history?: number }): Promise<CreditDecision> {
    const base = Math.max((p.income ?? 0) * 8, Math.floor((p.collateralValue ?? 0) * 0.7), Math.floor((p.receivable ?? 0) * 0.9));
    const history = p.history ?? 1;
    const rateBps = history >= 1 ? 250 : 420;
    const ok = base > 0;
    const d = this.stamp("CREDIT", p, { ok, score: ok ? 20 : 90, reasons: ok ? [] : ["無足夠還款來源或擔保"] });
    return { ...d, limit: base, rateBps };
  }

  all(): Credential[] {
    return [...this.byWallet.values()];
  }
}
