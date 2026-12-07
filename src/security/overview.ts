import type { App } from "../app.js";
import type { AuditEntry } from "../audit/auditLog.js";
import { simTelemetry } from "./telemetrySim.js";

const DAY_MS = 86_400_000;

type Sev = "P1" | "P2" | "P3" | "P4";
const ALERT_SEV: Record<string, Sev> = {
  KILL_SWITCH_ON: "P1",
  INVARIANT_CHECK: "P1",
  AUDIT_VERIFY: "P1",
  ANOMALY_DETECTED: "P2",
};
const ALERT_TITLE: Record<string, string> = {
  KILL_SWITCH_ON: "人工啟動緊急暫停（Kill switch）",
  INVARIANT_CHECK: "全域不變量不符，系統自動暫停受理",
  AUDIT_VERIFY: "稽核雜湊鏈驗證失敗",
  ANOMALY_DETECTED: "鑄造／銷毀異常規則觸發",
};

/**
 * Security dashboard payload. Sections marked live come from this process
 * (audit trail, sessions, ledger adapters, invariant, anomaly rules, kill
 * switch); sections marked simulated stand in for Prometheus/SIEM data.
 */
export async function securityOverview(app: App, now: number = Date.now()) {
  const since = new Date(now - DAY_MS).toISOString();
  const day = app.audit.list({ from: since });
  const count = (pred: (e: AuditEntry) => boolean) => day.filter(pred).length;

  // --- identity (live) ---------------------------------------------------------
  const pamCode = (e: AuditEntry) => (e.detail ?? "").split("：")[0];
  const pamRefused = day.filter((e) => e.action === "LOGIN_PAM" && e.result === "REFUSED");
  const ss = app.auth.sessionStats();
  const identity = {
    firstFactorFail: count((e) => e.action === "LOGIN_FIRST_FACTOR" && e.result === "REFUSED"),
    otpFail: count((e) => e.action === "LOGIN_OTP" && e.result === "REFUSED"),
    stepUpFail: count((e) => e.action === "APPROVE" && e.result === "REFUSED" && (e.detail ?? "").includes("第二因子")),
    loginsOk: count((e) => e.action === "SESSION_START" && e.result === "SUCCESS"),
    pam: {
      NO_GROUP: pamRefused.filter((e) => pamCode(e) === "NO_GROUP").length,
      PAM_DISABLED: pamRefused.filter((e) => pamCode(e) === "PAM_DISABLED").length,
      PAM_NOT_FOUND: pamRefused.filter((e) => pamCode(e) === "PAM_NOT_FOUND").length,
    },
    sod: pamRefused.filter((e) => pamCode(e) === "SOD_CONFLICT").length + count((e) => e.action === "APPROVE" && e.result === "REFUSED" && (e.detail ?? "").includes("職能分離")),
    accessDenied: count((e) => e.action === "ACCESS_DENIED"),
    jitStarted: count((e) => e.action === "SESSION_START" && e.role === "admin"),
    sessions: ss.byRole,
    jitActive: ss.jit,
    recent: day
      .filter((e) => (e.action.startsWith("LOGIN_") || e.action === "ACCESS_DENIED" || (e.action === "APPROVE" && e.result === "REFUSED")) && e.result === "REFUSED")
      .slice(-8)
      .reverse()
      .map((e) => ({ ts: e.ts, actor: e.actor, action: e.action, detail: e.detail, ip: e.ip })),
  };

  // --- ledger (live) -----------------------------------------------------------
  const rec = await app.ops.reconcile();
  const chain = app.audit.verify();
  const chains = await Promise.all(app.router.chains().map((c) => app.router.route(c).adapter.status()));
  const anomalies = day
    .filter((e) => e.action === "ANOMALY_DETECTED" || (e.action === "INVARIANT_CHECK" && e.result === "ALERT"))
    .slice(-10)
    .reverse()
    .map((e) => ({ ts: e.ts, action: e.action, actor: e.actor, chain: e.chain, amount: e.amount, detail: e.detail }));

  const sim = simTelemetry(now);

  // --- incidents: live alerts first, then simulated SOC tickets ----------------
  const live = day
    .filter((e) => e.result === "ALERT" && ALERT_SEV[e.action])
    .slice(-10)
    .reverse()
    .map((e) => ({ id: `AUD-${e.seq}`, sev: ALERT_SEV[e.action], title: ALERT_TITLE[e.action], status: e.action === "KILL_SWITCH_ON" && !app.ops.intakePaused ? "已恢復" : "處理中", owner: "SOC 值班", opened: e.ts, source: "稽核軌跡", note: e.detail, live: true }));
  const incidents = [...live, ...sim.incidents.map((i) => ({ ...i, live: false }))];

  // --- posture ---------------------------------------------------------------
  const reasons: string[] = [];
  let score = 100;
  const hit = (cond: boolean, pts: number, why: string) => {
    if (cond) {
      score -= pts;
      reasons.push(why);
    }
  };
  hit(!rec.ok, 40, "全域不變量不符");
  hit(!chain.ok, 40, "稽核雜湊鏈斷裂");
  hit(!!app.ops.pause?.manual, 20, "緊急暫停中");
  hit(chains.some((c) => !c.healthy), 20, "帳本節點異常");
  hit(anomalies.length > 0, 10, `24 小時內 ${anomalies.length} 次鑄造／銷毀異常`);
  hit(identity.sod > 0, 5, `職能分離違規嘗試 ${identity.sod} 次`);
  hit(identity.firstFactorFail + identity.otpFail >= 10, 5, "登入失敗偏高");
  hit(sim.system.certs.some((c) => c.daysLeft <= 14), 3, "憑證 14 天內到期");
  hit(sim.incidents.some((i) => i.status !== "已結案" && (i.sev === "P1" || i.sev === "P2")), 10, "有未結 P1/P2 事件");
  score = Math.max(0, score);
  const level = score >= 90 ? "正常" : score >= 75 ? "注意" : score >= 50 ? "警戒" : "危急";

  return {
    generatedAt: new Date(now).toISOString(),
    posture: { score, level, reasons },
    killSwitch: { paused: app.ops.intakePaused, manual: !!app.ops.pause?.manual, reason: app.ops.pauseReason, by: app.ops.pause?.by, at: app.ops.pause?.at },
    identity,
    ledger: {
      chains,
      reconciliation: rec,
      auditChain: { ok: chain.ok, checked: chain.checked, brokenAt: chain.brokenAt, head: chain.head },
      velocity: app.ops.velocityNow(),
      anomalyRules: app.ops.anomaly,
      anomalies,
      cantonNodes: sim.cantonNodes,
    },
    network: sim.network,
    system: sim.system,
    keys: { ...sim.keys, signer: { kind: app.signer.kind, address: app.signer.address() } },
    slo: sim.slo,
    incidents,
    sources: {
      live: ["identity", "ledger.chains", "ledger.reconciliation", "ledger.auditChain", "ledger.velocity", "ledger.anomalies", "killSwitch"],
      simulated: ["network", "system", "keys.hsm", "ledger.cantonNodes", "slo", "incidents (INC-SIM-*)"],
    },
  };
}
