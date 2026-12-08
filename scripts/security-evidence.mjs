#!/usr/bin/env node
// Builds the pre-release security evidence report (bank requirement R-25)
// from the machine-readable outputs the CI jobs keep as artifacts.
//
//   node scripts/security-evidence.mjs <evidence-dir> > SECURITY-EVIDENCE.md
//
// Env: NEEDS_JSON (GitHub `toJSON(needs)`), GITHUB_SHA, GITHUB_REF_NAME,
// GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID.
// Every number in the report is read from a tool output; a missing file is
// reported as "no data", never as a pass.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const dir = process.argv[2] ?? "evidence";
const needs = JSON.parse(process.env.NEEDS_JSON || "{}");

function find(name) {
  const hits = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (f === name) hits.push(p);
    }
  };
  walk(dir);
  return hits[0];
}
function load(name) {
  const p = find(name);
  if (!p) return undefined;
  try {
    return { path: p, data: JSON.parse(readFileSync(p, "utf8")), sha256: createHash("sha256").update(readFileSync(p)).digest("hex") };
  } catch {
    return undefined;
  }
}
const sevCount = (list, key) => list.reduce((m, x) => ((m[x[key]] = (m[x[key]] ?? 0) + 1), m), {});
const fmt = (m) => (Object.keys(m).length ? Object.entries(m).map(([k, v]) => `${k} ${v}`).join("、") : "0");
const gate = (job) => {
  const r = needs[job]?.result;
  return r === "success" ? "✅ 通過" : r === "failure" ? "❌ 未通過" : r ? `⚠️ ${r}` : "—";
};

const files = [];
const keep = (x) => (x && files.push(x), x);

// ---- per-tool summaries ------------------------------------------------------
const vitest = keep(load("vitest.json"));
const npmAudit = keep(load("npm-audit.json"));
const semgrep = keep(load("semgrep.json"));
const slither = keep(load("slither.json"));
const trivy = keep(load("trivy.json"));
const sbom = keep(load("sbom.cdx.json"));
const checkov = keep(load("checkov.json"));
const perf = keep(load("perf.json"));
keep(load("openapi.json"));
keep(load("semgrep.sarif"));

const rows = [];
const add = (area, tool, job, result, detail) => rows.push({ area, tool, job, result, detail });

add("單元／整合測試", "Vitest", "node", gate("node"),
  vitest ? `${vitest.data.numPassedTests}/${vitest.data.numTotalTests} 通過，失敗 ${vitest.data.numFailedTests}` : "no data");

add("相依套件弱點（SCA）", "npm audit", "node", gate("node"),
  npmAudit ? `critical ${npmAudit.data.metadata?.vulnerabilities?.critical ?? "?"}、high ${npmAudit.data.metadata?.vulnerabilities?.high ?? "?"}、moderate ${npmAudit.data.metadata?.vulnerabilities?.moderate ?? "?"}、low ${npmAudit.data.metadata?.vulnerabilities?.low ?? "?"}；相依套件 ${npmAudit.data.metadata?.dependencies?.total ?? "?"} 個` : "no data");

if (semgrep) {
  const res = semgrep.data.results ?? [];
  add("原始碼靜態掃描（SAST）", "Semgrep（p/default、nodejsscan、typescript、secrets、owasp-top-ten、jwt）", "sast", gate("sast"),
    `發現 ${res.length} 項（${fmt(sevCount(res.map((r) => ({ s: r.extra?.severity })), "s"))}）；掃描檔案 ${semgrep.data.paths?.scanned?.length ?? "?"} 個；錯誤 ${(semgrep.data.errors ?? []).length}`);
} else add("原始碼靜態掃描（SAST）", "Semgrep", "sast", gate("sast"), "no data");

if (slither) {
  const det = slither.data.results?.detectors ?? [];
  add("智能合約靜態分析", "Slither（--fail-medium）", "solidity", gate("solidity"), `發現 ${det.length} 項（${fmt(sevCount(det, "impact"))}）`);
} else add("智能合約靜態分析", "Slither", "solidity", gate("solidity"), "no data");

add("Daml 合約測試", "Daml Script", "daml", gate("daml"), "見 CI 紀錄");

if (trivy) {
  const v = (trivy.data.Results ?? []).flatMap((r) => r.Vulnerabilities ?? []);
  add("容器映像弱點", "Trivy（閘門：CRITICAL/HIGH、已有修補）", "container", gate("container"), `全部嚴重度：${fmt(sevCount(v, "Severity"))}；映像 ${trivy.data.ArtifactName ?? ""}`);
} else add("容器映像弱點", "Trivy", "container", gate("container"), "no data");

add("軟體物料清單（SBOM）", "Trivy CycloneDX", "container", sbom ? "📄 產出" : "—", sbom ? `元件 ${(sbom.data.components ?? []).length} 個` : "no data");
add("機敏資訊外洩", "gitleaks（完整 git 歷史）", "secrets", gate("secrets"), "有發現即失敗");

if (checkov) {
  const list = Array.isArray(checkov.data) ? checkov.data : [checkov.data];
  const sum = list.reduce((a, x) => ({ passed: a.passed + (x.summary?.passed ?? 0), failed: a.failed + (x.summary?.failed ?? 0), skipped: a.skipped + (x.summary?.skipped ?? 0) }), { passed: 0, failed: 0, skipped: 0 });
  add("基礎設施即程式碼（IaC）", "Terraform 1.5.7 validate + Checkov", "terraform", gate("terraform"), `通過 ${sum.passed}、失敗 ${sum.failed}、已說明豁免 ${sum.skipped}`);
} else add("基礎設施即程式碼（IaC）", "Terraform + Checkov", "terraform", gate("terraform"), "no data");

add("Kubernetes 部署硬化", "kustomize + 規則檢查（PSA restricted、NetworkPolicy、非 root）", "k8s", gate("k8s"), "見 CI 紀錄");
add("資安監控規則", "promtool、Falco、Wazuh 規則驗證", "security-monitoring", gate("security-monitoring"), "見 CI 紀錄");
add("效能煙霧測試", "perf/loadtest.mjs（20 VU）", "perf-smoke", gate("perf-smoke"),
  perf ? `${perf.data.rps} req/s、p95 ${perf.data.p95} ms、錯誤率 ${(perf.data.errorRate * 100).toFixed(2)}%、業務 TPS ${perf.data.businessTps}` : "no data");

// ---- output -------------------------------------------------------------------
const run = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}` : "（本機）";
const allPass = Object.values(needs).length > 0 && Object.values(needs).every((n) => n.result === "success");
const out = [];
out.push("# 上線前資安檢測證據（R-25）", "");
out.push(`- Commit：\`${process.env.GITHUB_SHA ?? "local"}\`（${process.env.GITHUB_REF_NAME ?? ""}）`);
out.push(`- CI 執行：${run}`);
out.push(`- 產生時間：${new Date().toISOString()}`);
out.push(`- 整體：${allPass ? "✅ 所有閘門通過" : "❌ 有閘門未通過或未執行，不得上線"}`, "");
out.push("| 檢測面向 | 工具 | 閘門結果 | 摘要 |", "|---|---|---|---|");
for (const r of rows) out.push(`| ${r.area} | ${r.tool} | ${r.result} | ${r.detail} |`);
out.push("", "## 原始報告檔（SHA-256）", "", "| 檔案 | SHA-256 |", "|---|---|");
for (const f of files) out.push(`| ${f.path.slice(dir.length + 1)} | \`${f.sha256}\` |`);
out.push("", "## 說明", "",
  "- 本報告由 CI 自動產生，為開源工具之自動化檢測結果，可作為內部自評與第三方檢測之輸入。",
  "- 本報告**不取代**銀行要求之商用 SAST（Checkmarx／Fortify）或第三方滲透測試報告；該等報告於 UAT 階段由銀行指定機構出具（見 docs/SECURITY-EVIDENCE.md）。",
  "- 原始報告（JSON／SARIF／CycloneDX）保存於 CI artifact `security-evidence-pack`（90 天），上線版本應另存至稽核保存區。");
process.stdout.write(out.join("\n") + "\n");
