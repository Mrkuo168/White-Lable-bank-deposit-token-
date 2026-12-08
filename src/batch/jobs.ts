import type { AuditLog } from "../audit/auditLog.js";
import type { OperationsService } from "../domain/operations.js";
import { formatTwd } from "../util.js";
import { ArchiveStore } from "./archive.js";
import { BatchRunner, JobDef } from "./runner.js";

/** A SUBMITTED instruction older than this needs a person (ledger or relayer problem). */
const STUCK_SUBMITTED_MIN = 30;
/** A request waiting for a checker longer than this is reported. */
const STALE_PENDING_HOURS = 24;

export interface JobDeps {
  ops: OperationsService;
  audit: AuditLog;
  archive: ArchiveStore;
  onlineDays: number;
  clock?: () => Date;
}

export function standardJobs(d: JobDeps): JobDef[] {
  const clock = d.clock ?? (() => new Date());
  return [
    {
      name: "eod-reconcile",
      label: "日終對帳（帳本流通量 = 核心存款負債）",
      at: "23:30",
      maxAttempts: 3,
      async run() {
        const rec = await d.ops.reconcile();
        const per = Object.entries(rec.supply).map(([c, v]) => `${c} ${formatTwd(v)}`).join("、");
        return rec.ok
          ? { ok: true, summary: `一致：流通量 ${formatTwd(rec.totalSupply)}（${per}）= 存款負債 ${formatTwd(rec.liability)}`, data: { ...rec } }
          : { ok: false, summary: `不一致：差額 ${formatTwd(rec.diff)}（流通量 ${formatTwd(rec.totalSupply)}，負債 ${formatTwd(rec.liability)}），已暫停受理`, data: { ...rec } };
      },
    },
    {
      name: "stale-requests",
      label: "滯留交易檢查（逾時未確認、逾時未覆核）",
      at: "08:30",
      maxAttempts: 1,
      async run() {
        const now = clock().getTime();
        const stuck = d.ops.list({ status: "SUBMITTED" }).filter((r) => now - Date.parse(r.history.at(-1)?.ts ?? r.createdAt) > STUCK_SUBMITTED_MIN * 60_000);
        const stale = d.ops.list({ status: "PENDING_APPROVAL" }).filter((r) => now - Date.parse(r.createdAt) > STALE_PENDING_HOURS * 3_600_000);
        const data = { stuckSubmitted: stuck.map((r) => r.id), stalePending: stale.map((r) => r.id) };
        if (stuck.length) return { ok: false, summary: `${stuck.length} 筆已送帳本逾 ${STUCK_SUBMITTED_MIN} 分鐘未確認：${data.stuckSubmitted.join("、")}`, data };
        return { ok: true, summary: `無逾時未確認交易；待覆核逾 ${STALE_PENDING_HOURS} 小時 ${stale.length} 筆`, data };
      },
    },
    {
      name: "audit-anchor",
      label: "稽核軌跡驗證、錨定與封存",
      at: "23:45",
      maxAttempts: 3,
      async run(ctx) {
        const v = d.audit.verify();
        if (!v.ok) return { ok: false, summary: `稽核雜湊鏈於第 ${v.brokenAt} 筆斷裂，未封存`, data: { ...v } };
        const entries = d.audit.list();
        const chainId = entries[0]?.hash.slice(0, 12) ?? "empty";
        const exported = d.archive.manifest().filter((e) => e.kind === "audit" && e.meta?.chainId === chainId);
        const from = Math.max(0, ...exported.map((e) => Number(e.meta?.toSeq ?? 0))) + 1;
        const segment = entries.filter((e) => e.seq >= from);
        let file = "（無新增）";
        if (segment.length) {
          const to = segment[segment.length - 1].seq;
          const m = d.archive.writeOnce(`audit/${chainId}/audit-${String(from).padStart(9, "0")}-${String(to).padStart(9, "0")}.jsonl`, "audit", segment, { chainId, fromSeq: from, toSeq: to, head: segment[segment.length - 1].hash });
          file = m.file;
        }
        const anchor = { businessDate: ctx.businessDate, chainId, seq: v.checked, head: v.head, at: clock().toISOString(), runId: ctx.runId };
        d.archive.writeOnce(`anchors/${ctx.businessDate}-${ctx.runId}.json`, "anchor", [anchor], { chainId, head: v.head });
        return { ok: true, summary: `雜湊鏈完整（${v.checked} 筆，head ${v.head.slice(0, 16)}…）；封存 ${segment.length} 筆至 ${file}`, data: anchor };
      },
    },
    {
      name: "housekeeping",
      label: "歷史資料移轉（House Keeping）",
      at: "02:00",
      maxAttempts: 3,
      async run(ctx) {
        const cutoff = new Date(clock().getTime() - d.onlineDays * 86_400_000).toISOString();
        const old = d.ops.terminalBefore(cutoff);
        if (!old.length) return { ok: true, summary: `無超過 ${d.onlineDays} 天之已結案申請`, data: { cutoff, archived: 0 } };
        // Archive first, then drop from the online store: a failed write loses nothing.
        const m = d.archive.writeOnce(`requests/${ctx.businessDate}-${ctx.runId}.jsonl`, "requests", old, { ids: old.map((r) => r.id), cutoff });
        const removed = await d.ops.forgetArchived(old.map((r) => r.id), m.file);
        return { ok: true, summary: `移轉 ${removed} 筆已結案申請（結案早於 ${cutoff.slice(0, 10)}）至 ${m.file}`, data: { cutoff, archived: removed, file: m.file, sha256: m.sha256 } };
      },
    },
  ];
}

export function createBatch(d: JobDeps & { timeZone: string }): BatchRunner {
  const runner = new BatchRunner(d.audit, d.timeZone, d.clock);
  for (const j of standardJobs(d)) runner.register(j);
  return runner;
}
