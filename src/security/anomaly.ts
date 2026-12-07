import type { Check, OpsRequest, RequestInput } from "../domain/operations.js";

/**
 * Mint/burn anomaly rules, evaluated as hard pre-checks at request time and
 * again at approval time. They complement the per-request limit and the
 * global invariant (supply = deposit liability):
 *  - velocity: rolling sum of mint (or burn) value across both chains
 *  - duplicate reference: the same request (route, amount, memo) already live
 *  - maker burst: one maker submitting many requests in a short window
 */
export interface AnomalyConfig {
  windowMinutes: number;
  /** Max TWD minted (or burned) in the rolling window, all chains together. */
  velocityMax: number;
  duplicateWindowMinutes: number;
  makerBurstMax: number;
  makerBurstWindowMinutes: number;
}

export const DEFAULT_ANOMALY: AnomalyConfig = {
  windowMinutes: 60,
  velocityMax: 2_000_000_000,
  duplicateWindowMinutes: 30,
  makerBurstMax: 10,
  makerBurstWindowMinutes: 10,
};

const LIVE: ReadonlySet<OpsRequest["status"]> = new Set(["PENDING_APPROVAL", "FUNDED", "SUBMITTED", "SETTLED"]);

export const ANOMALY_CHECK_IDS = ["velocity", "duplicate", "burst"] as const;

const fmt = (n: number) => "NT$" + n.toLocaleString("en-US");

/** Rolling mint/burn value in the window (live requests only). */
export function velocity(requests: Iterable<OpsRequest>, kind: "MINT" | "REDEEM", now: number, cfg: AnomalyConfig, excludeId?: string): number {
  const since = now - cfg.windowMinutes * 60_000;
  let sum = 0;
  for (const r of requests) {
    if (r.id === excludeId || r.type !== kind || !LIVE.has(r.status)) continue;
    if (Date.parse(r.createdAt) >= since) sum += r.amount;
  }
  return sum;
}

export function anomalyChecks(
  input: RequestInput,
  makerEmp: string | undefined,
  requests: OpsRequest[],
  now: number,
  cfg: AnomalyConfig = DEFAULT_ANOMALY,
  excludeId?: string
): Check[] {
  const checks: Check[] = [];
  const amount = Number.isSafeInteger(input.amount) && input.amount > 0 ? input.amount : 0;

  if (input.type === "MINT" || input.type === "REDEEM") {
    const v = velocity(requests, input.type, now, cfg, excludeId) + amount;
    const label = input.type === "MINT" ? "鑄造" : "贖回（銷毀）";
    checks.push({
      id: "velocity",
      label: `${cfg.windowMinutes} 分鐘內${label}總額不超過 ${fmt(cfg.velocityMax)}`,
      ok: v <= cfg.velocityMax,
      detail: `含本筆 ${fmt(v)}`,
    });
  }

  const dupSince = now - cfg.duplicateWindowMinutes * 60_000;
  const memo = (input.memo ?? "").trim();
  const dup = requests.find(
    (r) =>
      r.id !== excludeId && LIVE.has(r.status) && Date.parse(r.createdAt) >= dupSince &&
      r.type === input.type && r.chain === input.chain && (r.fromWallet ?? "") === (input.fromWallet ?? "") &&
      (r.toWallet ?? "") === (input.toWallet ?? "") && r.amount === input.amount && r.memo.trim() === memo
  );
  checks.push({
    id: "duplicate",
    label: `${cfg.duplicateWindowMinutes} 分鐘內無相同路徑、金額與用途的申請（防重複參考）`,
    ok: !dup,
    detail: dup ? `與 ${dup.id} 相同` : undefined,
  });

  if (makerEmp) {
    const burstSince = now - cfg.makerBurstWindowMinutes * 60_000;
    const n = requests.filter((r) => r.makerEmp === makerEmp && r.id !== excludeId && Date.parse(r.createdAt) >= burstSince).length;
    checks.push({
      id: "burst",
      label: `同一經辦 ${cfg.makerBurstWindowMinutes} 分鐘內申請不超過 ${cfg.makerBurstMax} 筆`,
      ok: n < cfg.makerBurstMax,
      detail: `已申請 ${n} 筆`,
    });
  }
  return checks;
}
