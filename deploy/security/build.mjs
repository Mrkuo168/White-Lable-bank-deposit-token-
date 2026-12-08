// Security monitoring as code for TWD-TD.
// One source of truth for the Prometheus alert rules and the Grafana dashboard:
//   node deploy/security/build.mjs          write generated files
//   node deploy/security/build.mjs --check  fail if a generated file is stale (CI)
// Generated: prometheus/twdtd-security.rules.yml, k8s/prometheusrule.yaml,
//            grafana/twdtd-security-dashboard.json
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const NS = 'namespace=~"twdtd.*"';
const SLO_ERROR_BUDGET = 0.00001; // 99.999 %

// ---------------------------------------------------------------------------
// Prometheus: recording rules (SLO) and alerts. severity: critical = P1 page,
// high = P2 page in business hours / ticket, warning = P3 ticket.
// ---------------------------------------------------------------------------
const sli = (w) => ({
  record: `twdtd:sli_error:ratio_rate${w}`,
  expr: `sum(rate(traefik_service_requests_total{exported_service=~"twdtd-.*",code=~"5.."}[${w}])) / clamp_min(sum(rate(traefik_service_requests_total{exported_service=~"twdtd-.*"}[${w}])), 1e-9)`,
});

const alert = (name, expr, forDur, severity, summary, description, extra = {}) => ({
  alert: name,
  expr,
  ...(forDur ? { for: forDur } : {}),
  labels: { severity, system: "twdtd", ...extra },
  annotations: { summary, description, runbook_url: `https://git.bank.internal/twdtd/runbooks/-/blob/main/${name}.md` },
});

export const RULE_GROUPS = [
  {
    name: "twdtd-slo.recording",
    interval: "30s",
    rules: [sli("5m"), sli("30m"), sli("1h"), sli("6h"), { record: "twdtd:sli_error:ratio_avg30d", expr: "avg_over_time(twdtd:sli_error:ratio_rate5m[30d])" }],
  },
  {
    name: "twdtd-ledger-integrity",
    rules: [
      alert("TwdtdInvariantBroken", "twdtd_invariant_ok == 0", "", "critical", "代幣流通量 ≠ 存款負債", "Besu + Canton 流通量與核心系統存款負債不符（差額 {{ $value }}），系統已自動暫停受理。立即啟動 P1 事件處理。", { mitre: "T1565", use_case: "UC-02" }),
      alert("TwdtdAuditChainBroken", "twdtd_audit_chain_ok == 0", "", "critical", "稽核雜湊鏈驗證失敗", "稽核軌跡遭竄改或遺失；保全證據、比對 WORM 備份與 SIEM 副本。", { mitre: "T1565.001" }),
      alert("TwdtdKillSwitchEngaged", "twdtd_kill_switch_manual == 1", "", "critical", "緊急暫停（Kill switch）已啟動", "管理員已暫停受理與覆核，確認事件指揮官與恢復條件。"),
      alert("TwdtdIntakePaused", "twdtd_intake_paused == 1", "1m", "high", "系統暫停受理", "受理與覆核已暫停（kill switch 或不變量）。"),
      alert("TwdtdMintVelocityHigh", "twdtd_velocity_twd > ignoring(kind) group_left 0.8 * twdtd_velocity_limit_twd", "", "high", "鑄造／銷毀速率接近上限", "{{ $labels.kind }} 滾動總額已達上限 80% 以上，確認是否為異常大量鑄造。", { use_case: "UC-06" }),
      alert("TwdtdAnomalyDetected", 'increase(twdtd_audit_events_total{action="ANOMALY_DETECTED"}[10m]) > 0', "", "high", "鑄造／銷毀異常規則觸發", "速率、重複參考或經辦連續申請規則被觸發，申請已拒絕；檢查是否為帳號遭盜用。", { use_case: "UC-06" }),
      alert("TwdtdChainDown", "twdtd_chain_up == 0", "2m", "critical", "帳本節點不健康", "{{ $labels.chain }} adapter 回報異常。"),
      alert("TwdtdBatchJobFailed", "twdtd_batch_last_status == 0", "", "high", "批次作業失敗", "{{ $labels.job }} 最近一次執行失敗（已重試）。查看 /api/batch 執行紀錄與稽核 BATCH_RUN，修正後於主控台或排程系統重跑（作業具冪等性）。"),
      alert("TwdtdBatchJobMissed", '(time() - twdtd_batch_last_success_timestamp_seconds{job=~"eod-reconcile|audit-anchor"}) > 26 * 3600 and twdtd_batch_last_success_timestamp_seconds > 0', "15m", "high", "日終批次逾時未成功", "{{ $labels.job }} 超過 26 小時沒有成功執行，日終對帳或稽核錨定可能漏跑。"),
      alert("TwdtdCantonNodeDown", 'up{job=~"canton-.*"} == 0', "2m", "critical", "Canton 節點無法抓取指標", "{{ $labels.job }} {{ $labels.instance }} 失聯。"),
    ],
  },
  {
    name: "twdtd-identity",
    rules: [
      alert("TwdtdLoginFailureSpike", 'sum(increase(twdtd_audit_events_total{action=~"LOGIN_FIRST_FACTOR|LOGIN_OTP",result="REFUSED"}[5m])) >= 5', "", "high", "登入失敗暴增", "5 分鐘內第一因子／OTP 失敗 5 次以上，疑似密碼噴灑或暴力破解（單一帳號／來源 IP 由 Wazuh 規則 100502 關聯）。", { mitre: "T1110", use_case: "UC-04" }),
      alert("TwdtdPamRefusals", 'sum(increase(twdtd_audit_events_total{action="LOGIN_PAM",result="REFUSED"}[30m])) > 5', "", "warning", "PAM 拒絕登入偏多", "未授權、停用或職能分離衝突的帳號持續嘗試登入。", { mitre: "T1078" }),
      alert("TwdtdPrivilegeEscalationAttempt", 'sum(increase(twdtd_audit_events_total{action="ACCESS_DENIED"}[10m])) > 3', "", "high", "越權嘗試", "已登入人員呼叫無權限的 API，疑似帳號遭盜用或內部濫用。", { mitre: "T1068" }),
      alert("TwdtdJitSessionLong", "twdtd_jit_sessions_active > 0", "2h", "warning", "JIT 特權工作階段過長", "特權工作階段持續超過 2 小時，確認變更單與錄影。"),
      alert("TwdtdWebAttackControls", 'sum(increase(twdtd_http_rejected_total{reason=~"csrf|rate_limit|lockout|too_large|bad_json"}[5m])) > 50', "", "warning", "應用層防護大量攔截", "CSRF、速率限制、帳號鎖定或異常請求暴增。", { mitre: "T1190" }),
    ],
  },
  {
    name: "twdtd-keys",
    rules: [
      alert("TwdtdSigningWithoutRecord", 'sum(increase(twdtd_signer_sign_total{key_role="operations",result="ok"}[10m])) - sum(increase(twdtd_audit_events_total{action="CSI_SIGNED"}[10m])) > 0', "", "critical", "HSM 簽章次數多於 FUNDED 紀錄", "Signer 完成的簽章多於應用程式寫入的 CSI_SIGNED（FUNDED）紀錄，可能有繞過覆核的簽章請求；考慮啟動 Kill switch 第 2 級（暫停 Relayer）。", { mitre: "T1565", use_case: "UC-01" }),
      alert("TwdtdSignerErrors", 'sum(rate(twdtd_signer_sign_total{result="error"}[5m])) / clamp_min(sum(rate(twdtd_signer_sign_total[5m])), 1e-9) > 0.01', "5m", "critical", "HSM 簽章失敗率 > 1%", "PKCS#11 Signer 簽章失敗，檢查 HSM 分割區、session 與憑證。"),
      alert("TwdtdSignerLatency", "histogram_quantile(0.99, sum by (le) (rate(twdtd_signer_sign_duration_seconds_bucket[5m]))) > 0.5", "10m", "warning", "HSM 簽章 p99 > 500ms", "HSM 回應變慢，可能影響結算 SLO。"),
      alert("TwdtdAdminKeyUsed", 'increase(twdtd_signer_sign_total{key_role="admin"}[5m]) > 0', "", "critical", "管理金鑰被使用", "管理金鑰僅能於雙人控管變更時使用，立即核對變更單。", { mitre: "T1552.004", use_case: "UC-03" }),
    ],
  },
  {
    name: "twdtd-platform",
    rules: [
      alert("TwdtdConsoleDown", 'up{job="twdtd-console"} == 0', "1m", "critical", "TWD-TD Console 無法抓取", "Prometheus 無法抓取 console /metrics。"),
      alert("TwdtdNodeNotReady", 'kube_node_status_condition{condition="Ready",status="true"} == 0', "5m", "high", "RKE2 節點 NotReady", "{{ $labels.node }} 非 Ready。"),
      alert("TwdtdPodCrashLooping", `max by (namespace, pod) (kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff",${NS}}) == 1`, "5m", "high", "Pod CrashLoopBackOff", "{{ $labels.namespace }}/{{ $labels.pod }} 反覆重啟。"),
      alert("TwdtdCriticalVulnerability", `sum by (namespace, image_repository, image_tag) (trivy_image_vulnerabilities{severity="Critical",${NS}}) > 0`, "", "high", "映像檔有 Critical 弱點", "{{ $labels.image_repository }}:{{ $labels.image_tag }} 有 {{ $value }} 個 Critical 弱點（Trivy Operator）。", { use_case: "UC-07" }),
      alert("TwdtdCertificateExpiring", "(x509_cert_not_after - time()) / 86400 < 21", "1h", "warning", "憑證 21 天內到期", "{{ $labels.subject_CN }} 剩 {{ $value | humanize }} 天。"),
      alert("TwdtdNetworkPolicyDenies", "sum(rate(calico_denied_packets[5m])) > 10", "10m", "warning", "NetworkPolicy 拒絕封包偏多", "東西向流量遭 NetworkPolicy 拒絕，可能是橫向移動或設定錯誤。", { mitre: "T1021" }),
    ],
  },
  {
    name: "twdtd-slo.alerts",
    rules: [
      // Multi-window burn rate (Google SRE workbook): page on 2% of the 30-day budget in 1h, ticket on 5% in 6h.
      alert("TwdtdErrorBudgetBurnFast", `twdtd:sli_error:ratio_rate1h > (14.4 * ${SLO_ERROR_BUDGET}) and twdtd:sli_error:ratio_rate5m > (14.4 * ${SLO_ERROR_BUDGET})`, "2m", "critical", "99.999% 錯誤預算快速燃燒", "1 小時燃燒率 > 14.4 倍，照此速度 2 天內耗盡 30 天預算（25.9 秒）。"),
      alert("TwdtdErrorBudgetBurnSlow", `twdtd:sli_error:ratio_rate6h > (6 * ${SLO_ERROR_BUDGET}) and twdtd:sli_error:ratio_rate30m > (6 * ${SLO_ERROR_BUDGET})`, "15m", "high", "99.999% 錯誤預算持續燃燒", "6 小時燃燒率 > 6 倍。"),
    ],
  },
];

// ---------------------------------------------------------------------------
// Grafana dashboard (schemaVersion 39). Datasources are template variables so the
// same JSON works with rancher-monitoring, kube-prometheus-stack or Grafana Cloud.
// ---------------------------------------------------------------------------
const PROM = { type: "prometheus", uid: "${prometheus}" };
const LOKI = { type: "loki", uid: "${loki}" };
let nextId = 1;
let y = 0;
const panels = [];
const row = (title) => {
  panels.push({ id: nextId++, type: "row", title, collapsed: false, gridPos: { h: 1, w: 24, x: 0, y }, panels: [] });
  y += 1;
};
let x = 0;
let rowH = 0;
const place = (w, h) => {
  if (x + w > 24) {
    x = 0;
    y += rowH;
    rowH = 0;
  }
  const g = { h, w, x, y };
  x += w;
  rowH = Math.max(rowH, h);
  return g;
};
const flush = () => {
  y += rowH;
  x = 0;
  rowH = 0;
};
const targets = (list, ds = PROM) => list.map(([expr, legend], i) => ({ datasource: ds, expr, legendFormat: legend ?? "", refId: String.fromCharCode(65 + i) }));

const stat = (title, expr, { w = 4, h = 4, unit = "none", steps = [["green", null]], mappings = [], desc = "", ds = PROM } = {}) =>
  panels.push({
    id: nextId++, type: "stat", title, description: desc, datasource: ds, gridPos: place(w, h),
    targets: targets([[expr]], ds),
    fieldConfig: { defaults: { unit, mappings, thresholds: { mode: "absolute", steps: steps.map(([color, value]) => ({ color, value })) } }, overrides: [] },
    options: { colorMode: "background", graphMode: "none", reduceOptions: { calcs: ["lastNotNull"], fields: "", values: false }, textMode: "value_and_name" },
  });
const ts = (title, list, { w = 12, h = 8, unit = "short", ds = PROM, desc = "", stack = false } = {}) =>
  panels.push({
    id: nextId++, type: "timeseries", title, description: desc, datasource: ds, gridPos: place(w, h),
    targets: targets(list, ds),
    fieldConfig: { defaults: { unit, custom: { drawStyle: "line", lineWidth: 2, fillOpacity: stack ? 30 : 8, stacking: { mode: stack ? "normal" : "none" } } }, overrides: [] },
    options: { legend: { displayMode: "list", placement: "bottom" }, tooltip: { mode: "multi" } },
  });
const table = (title, expr, { w = 12, h = 8, desc = "" } = {}) =>
  panels.push({
    id: nextId++, type: "table", title, description: desc, datasource: PROM, gridPos: place(w, h),
    targets: [{ datasource: PROM, expr, format: "table", instant: true, refId: "A" }],
    options: { showHeader: true }, transformations: [{ id: "organize", options: { excludeByName: { Time: true } } }],
  });
const logs = (title, expr, { w = 24, h = 9 } = {}) =>
  panels.push({ id: nextId++, type: "logs", title, datasource: LOKI, gridPos: place(w, h), targets: [{ datasource: LOKI, expr, refId: "A" }], options: { showTime: true, wrapLogMessage: true, sortOrder: "Descending", enableLogDetails: true } });

const OK_MAP = [{ type: "value", options: { 0: { text: "異常", color: "red" }, 1: { text: "正常", color: "green" } } }];
const PAUSE_MAP = [{ type: "value", options: { 0: { text: "受理中", color: "green" }, 1: { text: "已暫停", color: "red" } } }];

row("總覽｜Overview");
stat("全域不變量（流通量＝存款負債）", "min(twdtd_invariant_ok)", { mappings: OK_MAP, steps: [["red", null], ["green", 1]] });
stat("稽核雜湊鏈", "min(twdtd_audit_chain_ok)", { mappings: OK_MAP, steps: [["red", null], ["green", 1]] });
stat("受理狀態／Kill switch", "max(twdtd_intake_paused)", { mappings: PAUSE_MAP, steps: [["green", null], ["red", 1]] });
stat("30 天可用性（SLO 99.999%）", "1 - twdtd:sli_error:ratio_avg30d", { unit: "percentunit", steps: [["red", null], ["orange", 0.9999], ["green", 0.99999]] });
stat("錯誤預算剩餘", `clamp_min(1 - twdtd:sli_error:ratio_avg30d / ${SLO_ERROR_BUDGET}, 0)`, { unit: "percentunit", steps: [["red", null], ["orange", 0.25], ["green", 0.5]] });
panels.push({ id: nextId++, type: "alertlist", title: "觸發中告警", gridPos: place(4, 4), options: { alertListOptions: { showOptions: "current" }, maxItems: 10, sortOrder: 3, stateFilter: { firing: true, pending: true }, alertInstanceLabelFilter: '{system="twdtd"}' } });
flush();

row("批次作業｜日終對帳・稽核錨定・House Keeping");
stat("批次最近一次狀態", "min(twdtd_batch_last_status)", { w: 8, mappings: OK_MAP, steps: [["red", null], ["green", 1]] });
ts("各作業距上次成功（小時）", [["(time() - twdtd_batch_last_success_timestamp_seconds) / 3600", "{{job}}"]], { w: 16 });

row("身分與存取｜登入失敗・PAM・JIT・職能分離（UC-04）");
ts("登入失敗（第一因子／OTP）", [['sum by (action) (increase(twdtd_audit_events_total{action=~"LOGIN_FIRST_FACTOR|LOGIN_OTP",result="REFUSED"}[5m]))', "{{action}}"]], { w: 8 });
ts("PAM 拒絕與越權", [['sum(increase(twdtd_audit_events_total{action="LOGIN_PAM",result="REFUSED"}[5m]))', "PAM 拒絕"], ['sum(increase(twdtd_audit_events_total{action="ACCESS_DENIED"}[5m]))', "越權嘗試"], ['sum(increase(twdtd_audit_events_total{action="APPROVE",result="REFUSED"}[5m]))', "覆核拒絕（含自核）"]], { w: 8 });
ts("線上工作階段", [["sum by (role) (twdtd_sessions_active)", "{{role}}"], ["twdtd_jit_sessions_active", "JIT 特權"]], { w: 8 });
logs("職能分離與 PAM 拒絕明細", '{namespace="twdtd"} | json | type="twdtd.audit" | action=~"LOGIN_PAM|ACCESS_DENIED|APPROVE" | result="REFUSED"', { h: 7 });
flush();

row("金鑰與簽章｜HSM（PKCS#11 Signer）（UC-01、UC-03）");
ts("簽章次數", [["sum by (result) (rate(twdtd_signer_sign_total[5m]))", "{{result}}"]], { w: 8, unit: "ops" });
ts("簽章延遲 p99", [["histogram_quantile(0.99, sum by (le, hsm) (rate(twdtd_signer_sign_duration_seconds_bucket[5m])))", "{{hsm}}"]], { w: 8, unit: "s" });
stat("管理金鑰使用（30 天）", 'sum(increase(twdtd_signer_sign_total{key_role="admin"}[30d])) or vector(0)', { w: 8, h: 8, steps: [["green", null], ["red", 1]] });
flush();

row("網路與邊界｜WAF・DDoS・Ingress・東西向（Z0–Z6）");
ts("Ingress 請求量（Traefik）", [['sum by (code) (rate(traefik_service_requests_total{exported_service=~"twdtd-.*"}[5m]))', "{{code}}"]], { unit: "reqps", stack: true });
ts("WAF 攔截（依規則，來自 WAF 日誌）", [['sum by (rule_id) (count_over_time({source="waf"} | json | action="blocked" [5m]))', "{{rule_id}}"]], { ds: LOKI, stack: true });
ts("存取拒絕與速率限制", [['sum by (code) (rate(traefik_service_requests_total{exported_service=~"twdtd-.*",code=~"401|403|429"}[5m]))', "{{code}}"], ['sum by (reason) (rate(twdtd_http_rejected_total[5m]))', "App：{{reason}}"]], { unit: "reqps" });
ts("東西向 NetworkPolicy 拒絕（Calico）", [["sum by (policy) (rate(calico_denied_packets[5m]))", "{{policy}}"]], { unit: "pps" });
flush();

row("工作負載｜節點・Pod・Falco・弱點・憑證（UC-05、UC-07）");
stat("NotReady 節點", 'count(kube_node_status_condition{condition="Ready",status="true"} == 0) or vector(0)', { steps: [["green", null], ["red", 1]] });
stat("CrashLoop Pod", `count(kube_pod_container_status_waiting_reason{reason="CrashLoopBackOff",${NS}} == 1) or vector(0)`, { steps: [["green", null], ["orange", 1]] });
stat("Critical 弱點（Trivy）", `sum(trivy_image_vulnerabilities{severity="Critical",${NS}}) or vector(0)`, { steps: [["green", null], ["red", 1]] });
stat("High 弱點（Trivy）", `sum(trivy_image_vulnerabilities{severity="High",${NS}}) or vector(0)`, { steps: [["green", null], ["orange", 1]] });
stat("最近到期憑證（天）", "min((x509_cert_not_after - time()) / 86400)", { unit: "d", steps: [["red", null], ["orange", 14], ["green", 30]] });
stat("Falco 告警（1h）", 'sum(count_over_time({namespace="falco"} | json | priority=~"Critical|Error|Warning" [1h]))', { ds: LOKI, steps: [["green", null], ["orange", 1], ["red", 5]] });
flush();
table("憑證到期清單", "sort((x509_cert_not_after - time()) / 86400)");
logs("Falco 執行期事件", '{namespace="falco"} | json | priority=~"Critical|Error|Warning|Notice"', { w: 12, h: 8 });
flush();

row("交易行為｜鑄造／銷毀速率・異常規則・申請狀態（UC-06）");
ts("鑄造／銷毀速率 vs 上限", [["twdtd_velocity_twd", "{{kind}}"], ["twdtd_velocity_limit_twd", "上限"]], { w: 8, unit: "currencyTWD" });
ts("異常規則觸發", [['sum(increase(twdtd_audit_events_total{action="ANOMALY_DETECTED"}[5m]))', "異常"], ['sum(increase(twdtd_audit_events_total{action="KILL_SWITCH_ON"}[5m]))', "Kill switch"]], { w: 8 });
ts("申請狀態", [["sum by (status) (twdtd_requests)", "{{status}}"]], { w: 8, stack: true });
flush();

row("帳本與資料｜不變量・Canton 節點・稽核雜湊鏈（UC-02）");
ts("各鏈流通量 vs 存款負債", [["sum by (chain) (twdtd_supply_twd)", "{{chain}}"], ["twdtd_deposit_liability_twd", "存款負債"]], { w: 8, unit: "currencyTWD" });
ts("不變量差額（必須為 0）", [["twdtd_invariant_diff_twd", "差額"]], { w: 8, unit: "currencyTWD" });
ts("帳本節點", [["twdtd_chain_up", "{{chain}} adapter"], ['up{job=~"canton-.*"}', "{{job}} {{instance}}"]], { w: 8 });
stat("稽核雜湊鏈", "min(twdtd_audit_chain_ok)", { w: 8, h: 4, mappings: OK_MAP, steps: [["red", null], ["green", 1]] });
stat("稽核筆數", "max(twdtd_audit_entries)", { w: 8, h: 4 });
flush();

row("事件處理｜稽核告警與 Kill switch（Loki）");
logs("ALERT／REFUSED 稽核事件", '{namespace="twdtd"} | json | type="twdtd.audit" | result=~"ALERT|REFUSED|FAILED"');
flush();

export const DASHBOARD = {
  uid: "twdtd-security",
  title: "TWD-TD 資安監控（網路・系統・身分・金鑰・帳本・SLO）",
  tags: ["twdtd", "security", "soc"],
  timezone: "Asia/Taipei",
  schemaVersion: 39,
  version: 1,
  editable: false,
  refresh: "30s",
  time: { from: "now-6h", to: "now" },
  templating: {
    list: [
      { name: "prometheus", label: "Prometheus", type: "datasource", query: "prometheus", current: {}, hide: 0 },
      { name: "loki", label: "Loki", type: "datasource", query: "loki", current: {}, hide: 0 },
    ],
  },
  annotations: { list: [{ name: "Kill switch", datasource: LOKI, enable: true, iconColor: "red", expr: '{namespace="twdtd"} | json | type="twdtd.audit" | action=~"KILL_SWITCH_ON|KILL_SWITCH_OFF"' }] },
  panels,
};

// ---------------------------------------------------------------------------
// minimal YAML emitter (maps, lists, strings, numbers); strings are double-quoted
// JSON strings, which YAML accepts verbatim.
// ---------------------------------------------------------------------------
function yaml(v, indent = 0) {
  const pad = " ".repeat(indent);
  if (Array.isArray(v)) {
    return v.map((item) => {
      const body = yaml(item, indent + 2).replace(/^\s+/, "");
      return `${pad}- ${body}`;
    }).join("\n");
  }
  if (v && typeof v === "object") {
    return Object.entries(v).map(([k, val]) => {
      if (val && typeof val === "object") return `${pad}${k}:\n${yaml(val, indent + 2)}`;
      return `${pad}${k}: ${scalar(val)}`;
    }).join("\n");
  }
  return pad + scalar(v);
}
const scalar = (v) => (typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v));

const HEADER = "# GENERATED by deploy/security/build.mjs — edit build.mjs, then run: node deploy/security/build.mjs\n";

export function build() {
  return {
    "prometheus/twdtd-security.rules.yml": HEADER + yaml({ groups: RULE_GROUPS }) + "\n",
    "k8s/prometheusrule.yaml":
      HEADER +
      yaml({
        apiVersion: "monitoring.coreos.com/v1",
        kind: "PrometheusRule",
        metadata: { name: "twdtd-security", labels: { "app.kubernetes.io/part-of": "twdtd", release: "rancher-monitoring" } },
        spec: { groups: RULE_GROUPS },
      }) + "\n",
    "grafana/twdtd-security-dashboard.json": JSON.stringify(DASHBOARD, null, 2) + "\n",
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const check = process.argv.includes("--check");
  let stale = 0;
  for (const [rel, content] of Object.entries(build())) {
    const path = join(HERE, rel);
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {
      /* missing */
    }
    if (current === content) continue;
    if (check) {
      console.error(`stale: ${rel}`);
      stale++;
    } else {
      writeFileSync(path, content);
      console.log(`wrote ${rel}`);
    }
  }
  if (stale) process.exit(1);
}
