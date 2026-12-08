/**
 * Risk and decision hooks used by the scenarios ("AI" steps in the PoC flows).
 *
 * These are deterministic RULE-BASED STAND-INS, not models: they make the
 * scenarios testable and show where a bank's AI / fraud / AML / credit engines
 * plug in. Production replaces `RuleBasedRiskEngine` with adapters to those
 * systems; the scenario code only depends on the `RiskEngine` interface.
 */
export interface Decision {
  ok: boolean;
  score: number; // 0 (no risk) .. 100 (block)
  reasons: string[];
  engine: string;
}

export interface RiskEngine {
  readonly name: string;
  /** Identity documents / liveness (scenario 01). */
  identityReview(doc: { name: string; idNo: string; selfieMatch?: number; docTampered?: boolean }): Decision;
  /** Contract / title / shipping document review (02, 03, 16). */
  documentReview(docs: Array<{ kind: string; ok: boolean; note?: string }>): Decision;
  /** Card-not-present style fraud score before a retail payment (05). */
  paymentFraud(p: { amount: number; payer: string; payee: string; newPayee?: boolean; hour?: number }): Decision;
  /** Sanctions and AML screening (07, 14, 16). */
  sanctions(p: { name: string; country: string }): Decision;
  /** Agent behaviour vs. mandate (06, 09, 13, 14). */
  agentDrift(p: { mandatePurpose: string[]; purpose: string; amount: number; perTxCap: number }): Decision;
  /** Credit scoring (04, 17). Returns limit and annual rate in basis points. */
  credit(p: { income?: number; collateralValue?: number; receivable?: number; history?: number }): Decision & { limit: number; rateBps: number };
}

const RULES = "rule-based-v1";

/** Demo sanctions list (fictitious). */
const SANCTIONED = new Set(["ACME SHADOW TRADING", "NORTHWIND EMBARGOED LTD"]);
const HIGH_RISK_COUNTRIES = new Set(["KP", "IR"]);

export class RuleBasedRiskEngine implements RiskEngine {
  readonly name = RULES;

  identityReview(doc: { name: string; idNo: string; selfieMatch?: number; docTampered?: boolean }): Decision {
    const reasons: string[] = [];
    if (!/^[A-Z][12]\d{8}$/.test(doc.idNo)) reasons.push("身分證字號格式不符");
    if (doc.docTampered) reasons.push("證件影像疑似竄改");
    if ((doc.selfieMatch ?? 1) < 0.85) reasons.push("活體比對分數過低（疑似深偽或冒用）");
    return { ok: reasons.length === 0, score: reasons.length ? 90 : 5, reasons, engine: RULES };
  }

  documentReview(docs: Array<{ kind: string; ok: boolean; note?: string }>): Decision {
    const bad = docs.filter((d) => !d.ok);
    return { ok: docs.length > 0 && bad.length === 0, score: bad.length ? 80 : 10, reasons: bad.map((d) => `${d.kind}：${d.note ?? "不符"}`), engine: RULES };
  }

  paymentFraud(p: { amount: number; payer: string; payee: string; newPayee?: boolean; hour?: number }): Decision {
    let score = 5;
    const reasons: string[] = [];
    if (p.newPayee) (score += 25), reasons.push("首次收款對象");
    if (p.amount > 100_000) (score += 30), reasons.push("金額高於零售常態");
    if (p.hour !== undefined && (p.hour < 6 || p.hour >= 23)) (score += 20), reasons.push("深夜交易");
    return { ok: score < 60, score, reasons, engine: RULES };
  }

  sanctions(p: { name: string; country: string }): Decision {
    const reasons: string[] = [];
    if (SANCTIONED.has(p.name.trim().toUpperCase())) reasons.push("命中制裁名單");
    if (HIGH_RISK_COUNTRIES.has(p.country.toUpperCase())) reasons.push("高風險國家");
    return { ok: reasons.length === 0, score: reasons.length ? 100 : 0, reasons, engine: RULES };
  }

  agentDrift(p: { mandatePurpose: string[]; purpose: string; amount: number; perTxCap: number }): Decision {
    const reasons: string[] = [];
    if (!p.mandatePurpose.includes(p.purpose)) reasons.push(`用途 ${p.purpose} 不在授權範圍`);
    if (p.amount > p.perTxCap) reasons.push("超過單筆授權上限");
    return { ok: reasons.length === 0, score: reasons.length ? 85 : 10, reasons, engine: RULES };
  }

  credit(p: { income?: number; collateralValue?: number; receivable?: number; history?: number }): Decision & { limit: number; rateBps: number } {
    const base = Math.max((p.income ?? 0) * 8, Math.floor((p.collateralValue ?? 0) * 0.7), Math.floor((p.receivable ?? 0) * 0.9));
    const history = p.history ?? 1;
    const rateBps = history >= 1 ? 250 : 420;
    const ok = base > 0;
    return { ok, score: ok ? 20 : 90, reasons: ok ? [] : ["無足夠還款來源或擔保"], engine: RULES, limit: base, rateBps };
  }
}
