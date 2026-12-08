import { AuditLog } from "../audit/auditLog.js";
import { HttpError, randomHex } from "../util.js";

/**
 * Batch jobs (bank requirement R-26): schedule, monitoring and failure handling.
 *
 * - Schedule: each job has a daily run time in the business time zone. The
 *   in-process scheduler (BATCH_SCHEDULER=internal) runs due jobs once per
 *   business date; with BATCH_SCHEDULER=external the bank's enterprise
 *   scheduler (e.g. Control-M) or a Kubernetes CronJob triggers them through
 *   POST /api/v1/batch/{job}/run instead.
 * - Idempotency: a job that already succeeded for a business date is skipped
 *   unless forced; a job never runs twice at the same time.
 * - Failure handling: bounded retries with backoff, then the run is FAILED,
 *   written to the audit trail as an ALERT and exported as a metric so
 *   Prometheus alerts the on-call team. Every run can be re-run safely.
 */

export type Trigger = "SCHEDULE" | "API" | "CONSOLE";
export type RunStatus = "RUNNING" | "SUCCESS" | "FAILED" | "SKIPPED";

export interface JobContext {
  runId: string;
  businessDate: string;
  trigger: Trigger;
  attempt: number;
}

export interface JobResult {
  ok: boolean;
  summary: string;
  data?: Record<string, unknown>;
}

export interface JobDef {
  name: string;
  label: string;
  /** Daily run time HH:MM in the business time zone. */
  at: string;
  maxAttempts: number;
  run(ctx: JobContext): Promise<JobResult>;
}

export interface JobRun {
  id: string;
  job: string;
  businessDate: string;
  trigger: Trigger;
  triggeredBy: string;
  status: RunStatus;
  attempts: number;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  summary?: string;
  error?: string;
  data?: Record<string, unknown>;
}

const NAME = /^[a-z0-9-]{1,40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export class BatchRunner {
  private readonly defs = new Map<string, JobDef>();
  private readonly history: JobRun[] = [];
  private readonly running = new Set<string>();

  constructor(
    private readonly audit: AuditLog,
    private readonly timeZone = "Asia/Taipei",
    private readonly clock: () => Date = () => new Date(),
    private readonly retryDelayMs = 2000
  ) {}

  register(def: JobDef): void {
    if (!NAME.test(def.name) || !/^\d{2}:\d{2}$/.test(def.at)) throw new Error(`bad job definition ${def.name}`);
    this.defs.set(def.name, def);
  }

  /** Business date (YYYY-MM-DD) and local time (HH:MM) in the business time zone. */
  local(now = this.clock()): { date: string; time: string } {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", { timeZone: this.timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
        .formatToParts(now)
        .map((p) => [p.type, p.value])
    );
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
  }

  jobs(): Array<Omit<JobDef, "run"> & { lastRun?: JobRun; lastSuccess?: JobRun }> {
    return [...this.defs.values()].map(({ run: _run, ...d }) => ({
      ...d,
      lastRun: [...this.history].reverse().find((r) => r.job === d.name && r.status !== "SKIPPED"),
      lastSuccess: [...this.history].reverse().find((r) => r.job === d.name && r.status === "SUCCESS"),
    }));
  }

  runs(filter: { job?: string; status?: RunStatus; limit?: number } = {}): JobRun[] {
    const out = this.history.filter((r) => (!filter.job || r.job === filter.job) && (!filter.status || r.status === filter.status));
    return out.slice(-(filter.limit ?? 200)).reverse();
  }

  async run(name: string, opts: { trigger: Trigger; by: string; businessDate?: string; force?: boolean }): Promise<JobRun> {
    const def = this.defs.get(name);
    if (!def) throw new HttpError(404, "NO_SUCH_JOB", "查無此批次作業");
    const businessDate = opts.businessDate ?? this.local().date;
    if (!DATE.test(businessDate)) throw new HttpError(400, "BAD_DATE", "營業日格式須為 YYYY-MM-DD");
    if (this.running.has(name)) throw new HttpError(409, "JOB_RUNNING", "此批次作業執行中");

    const base = { id: `RUN-${businessDate.replace(/-/g, "")}-${randomHex(4)}`, job: name, businessDate, trigger: opts.trigger, triggeredBy: opts.by };
    const done = this.history.find((r) => r.job === name && r.businessDate === businessDate && r.status === "SUCCESS");
    if (done && !opts.force) {
      const skipped: JobRun = { ...base, status: "SKIPPED", attempts: 0, startedAt: this.clock().toISOString(), endedAt: this.clock().toISOString(), summary: `營業日 ${businessDate} 已於 ${done.endedAt} 執行成功（${done.id}），略過` };
      this.history.push(skipped);
      return skipped;
    }

    const run: JobRun = { ...base, status: "RUNNING", attempts: 0, startedAt: this.clock().toISOString() };
    this.history.push(run);
    if (this.history.length > 5000) this.history.splice(0, this.history.length - 5000);
    this.running.add(name);
    const t0 = Date.now();
    try {
      for (let attempt = 1; attempt <= def.maxAttempts; attempt++) {
        run.attempts = attempt;
        try {
          const res = await def.run({ runId: run.id, businessDate, trigger: opts.trigger, attempt });
          run.summary = res.summary;
          run.data = res.data;
          if (res.ok) {
            run.status = "SUCCESS";
            run.error = undefined;
            break;
          }
          // A business exception (e.g. reconciliation difference) is not retried: it needs a person.
          run.status = "FAILED";
          run.error = res.summary;
          break;
        } catch (err) {
          run.status = "FAILED";
          run.error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
          if (attempt < def.maxAttempts) await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
        }
      }
    } finally {
      this.running.delete(name);
      run.endedAt = this.clock().toISOString();
      run.durationMs = Date.now() - t0;
    }
    this.audit.append({
      actor: opts.trigger === "SCHEDULE" ? "SYSTEM" : opts.by,
      actorName: opts.trigger === "SCHEDULE" ? "批次排程" : undefined,
      role: opts.trigger === "SCHEDULE" ? "system" : undefined,
      action: "BATCH_RUN",
      result: run.status === "SUCCESS" ? "SUCCESS" : "ALERT",
      target: `${name}@${businessDate}`,
      detail: `${def.label}（${run.id}，第 ${run.attempts} 次，${opts.trigger}）：${run.status === "SUCCESS" ? run.summary : "失敗：" + run.error}`,
    });
    return run;
  }

  /**
   * Scheduler tick (every minute): runs each job whose time has come and that
   * has not yet succeeded or exhausted its attempts for today's business date.
   */
  async tick(): Promise<JobRun[]> {
    const { date, time } = this.local();
    const out: JobRun[] = [];
    for (const def of this.defs.values()) {
      if (time < def.at || this.running.has(def.name)) continue;
      if (this.history.some((r) => r.job === def.name && r.businessDate === date && r.trigger === "SCHEDULE" && r.status !== "RUNNING")) continue;
      out.push(await this.run(def.name, { trigger: "SCHEDULE", by: "SYSTEM", businessDate: date }));
    }
    return out;
  }
}
