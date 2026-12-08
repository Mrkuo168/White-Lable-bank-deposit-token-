import type { App } from "../app.js";

/**
 * Prometheus exposition (text format 0.0.4) without a client library.
 * Every metric the app exports is declared here; the Grafana dashboard and
 * alert rules under deploy/observability are checked against this list in
 * tests, so a renamed metric cannot silently break a panel or an alert.
 */
export const METRICS = {
  twdtd_audit_events_total: { type: "counter", help: "Audit trail entries appended, by action and result" },
  twdtd_http_requests_total: { type: "counter", help: "HTTP responses by status class" },
  twdtd_http_rejected_total: { type: "counter", help: "Requests rejected by a security control, by reason" },
  twdtd_intake_paused: { type: "gauge", help: "1 when intake and approvals are paused (kill switch or invariant)" },
  twdtd_kill_switch_manual: { type: "gauge", help: "1 when an operator pulled the kill switch" },
  twdtd_invariant_ok: { type: "gauge", help: "1 when total token supply equals tokenized deposit liability" },
  twdtd_invariant_diff_twd: { type: "gauge", help: "Supply minus liability (TWD); must be 0" },
  twdtd_supply_twd: { type: "gauge", help: "Token supply per chain (TWD)" },
  twdtd_deposit_liability_twd: { type: "gauge", help: "Tokenized deposit liability in core banking (TWD)" },
  twdtd_audit_chain_ok: { type: "gauge", help: "1 when the audit hash chain verifies end to end" },
  twdtd_audit_entries: { type: "gauge", help: "Audit trail length" },
  twdtd_requests: { type: "gauge", help: "Maker/checker requests by status" },
  twdtd_velocity_twd: { type: "gauge", help: "Rolling mint/burn value in the anomaly window (TWD)" },
  twdtd_velocity_limit_twd: { type: "gauge", help: "Velocity limit for the anomaly window (TWD)" },
  twdtd_sessions_active: { type: "gauge", help: "Live staff sessions by role" },
  twdtd_jit_sessions_active: { type: "gauge", help: "Live privileged JIT sessions" },
  twdtd_chain_up: { type: "gauge", help: "1 when the chain adapter reports healthy" },
  twdtd_chain_height: { type: "gauge", help: "Ledger height / offset reported by the adapter" },
  twdtd_batch_last_status: { type: "gauge", help: "Last run of a batch job: 1 success, 0 failed, -1 never run" },
  twdtd_batch_last_success_timestamp_seconds: { type: "gauge", help: "Unix time of the last successful run of a batch job" },
} as const;

export type MetricName = keyof typeof METRICS;
type Labels = Record<string, string>;

const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
const key = (labels: Labels) =>
  Object.keys(labels).sort().map((k) => `${k}="${esc(labels[k])}"`).join(",");

export class SecurityMetrics {
  private readonly counters = new Map<MetricName, Map<string, number>>();

  inc(name: MetricName, labels: Labels = {}, by = 1): void {
    let m = this.counters.get(name);
    if (!m) this.counters.set(name, (m = new Map()));
    const k = key(labels);
    m.set(k, (m.get(k) ?? 0) + by);
  }

  count(name: MetricName, labels: Labels = {}): number {
    return this.counters.get(name)?.get(key(labels)) ?? 0;
  }

  /** Counts every audit entry; call once per app. */
  attach(app: Pick<App, "audit">): void {
    app.audit.onAppend((e) => this.inc("twdtd_audit_events_total", { action: e.action, result: e.result }));
  }

  async render(app: App): Promise<string> {
    const g = new Map<MetricName, Array<[Labels, number]>>();
    const set = (name: MetricName, value: number, labels: Labels = {}) => {
      if (!g.has(name)) g.set(name, []);
      g.get(name)!.push([labels, value]);
    };
    const rec = await app.ops.reconcile();
    set("twdtd_intake_paused", app.ops.intakePaused ? 1 : 0);
    set("twdtd_kill_switch_manual", app.ops.pause?.manual ? 1 : 0);
    set("twdtd_invariant_ok", rec.ok ? 1 : 0);
    set("twdtd_invariant_diff_twd", rec.diff);
    for (const [chain, v] of Object.entries(rec.supply)) set("twdtd_supply_twd", v, { chain });
    set("twdtd_deposit_liability_twd", rec.liability);
    const v = app.audit.verify();
    set("twdtd_audit_chain_ok", v.ok ? 1 : 0);
    set("twdtd_audit_entries", app.audit.size());
    const byStatus: Record<string, number> = {};
    for (const r of app.ops.list()) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    for (const s of ["PENDING_APPROVAL", "REJECTED", "CANCELLED", "FUNDED", "SUBMITTED", "SETTLED", "FAILED"]) set("twdtd_requests", byStatus[s] ?? 0, { status: s });
    const vel = app.ops.velocityNow();
    set("twdtd_velocity_twd", vel.mint, { kind: "mint" });
    set("twdtd_velocity_twd", vel.burn, { kind: "burn" });
    set("twdtd_velocity_limit_twd", vel.max);
    const ss = app.auth.sessionStats();
    for (const role of ["maker", "checker", "audit", "admin"]) set("twdtd_sessions_active", ss.byRole[role] ?? 0, { role });
    set("twdtd_jit_sessions_active", ss.jit.length);
    for (const c of app.router.chains()) {
      const st = await app.router.route(c).adapter.status().catch(() => undefined);
      set("twdtd_chain_up", st?.healthy ? 1 : 0, { chain: c });
      set("twdtd_chain_height", Number(st?.height ?? 0), { chain: c });
    }

    for (const j of app.batch?.jobs() ?? []) {
      set("twdtd_batch_last_status", j.lastRun ? (j.lastRun.status === "SUCCESS" ? 1 : j.lastRun.status === "RUNNING" ? 1 : 0) : -1, { job: j.name });
      set("twdtd_batch_last_success_timestamp_seconds", j.lastSuccess?.endedAt ? Math.floor(Date.parse(j.lastSuccess.endedAt) / 1000) : 0, { job: j.name });
    }

    const out: string[] = [];
    for (const name of Object.keys(METRICS) as MetricName[]) {
      const series: Array<[string, number]> = [];
      const c = this.counters.get(name);
      if (c) for (const [k, val] of c) series.push([k, val]);
      for (const [labels, val] of g.get(name) ?? []) series.push([key(labels), val]);
      if (!series.length) continue;
      out.push(`# HELP ${name} ${METRICS[name].help}`, `# TYPE ${name} ${METRICS[name].type}`);
      for (const [k, val] of series) out.push(`${name}${k ? `{${k}}` : ""} ${Number.isFinite(val) ? val : 0}`);
    }
    return out.join("\n") + "\n";
  }
}
