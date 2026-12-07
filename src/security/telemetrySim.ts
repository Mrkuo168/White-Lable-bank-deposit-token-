/**
 * Simulated infrastructure telemetry for the security dashboard (demo only).
 *
 * In production these numbers come from Prometheus (Traefik, node-exporter,
 * kube-state-metrics, Trivy Operator, Falco, HSM/Signer exporters, Canton
 * metrics) and the SIEM; see deploy/observability and docs/SECURITY-MONITORING.md.
 * Values are deterministic per 5-minute bucket so the page is stable between
 * refreshes but still moves over time.
 */

const BUCKET_MS = 5 * 60_000;
const POINTS = 24; // two hours

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Value for bucket b of a named series: base + daily-ish wave + noise, with optional spikes. */
function point(name: string, b: number, base: number, amp: number, spikeEvery = 0, spike = 0): number {
  let h = 2166136261;
  for (const ch of name) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  const r = rng(h ^ b)();
  const wave = Math.sin((b % 288) / 288 * Math.PI * 2) * amp * 0.5;
  const s = spikeEvery && b % spikeEvery === 0 ? spike : 0;
  return Math.max(0, Math.round(base + wave + (r - 0.5) * amp + s));
}

function series(name: string, now: number, base: number, amp: number, spikeEvery = 0, spike = 0) {
  const last = Math.floor(now / BUCKET_MS);
  const buckets = Array.from({ length: POINTS }, (_, i) => last - (POINTS - 1 - i));
  return {
    t: buckets.map((b) => new Date(b * BUCKET_MS).toISOString()),
    v: buckets.map((b) => point(name, b, base, amp, spikeEvery, spike)),
  };
}

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
const ago = (now: number, min: number) => new Date(now - min * 60_000).toISOString();

export function simTelemetry(now: number = Date.now()) {
  const b = Math.floor(now / BUCKET_MS);
  const r = rng(b);

  // --- network -----------------------------------------------------------------
  const waf = series("waf", now, 38, 30, 7, 140);
  const rps = series("rps", now, 210, 90, 11, 260);
  const baseline = { t: rps.t, v: rps.t.map((_, i) => point("rps-base", b - POINTS + i, 220, 20)) };
  const anomalies = rps.v.filter((v, i) => v > baseline.v[i] * 1.8).length;
  const npDeny = series("np-deny", now, 3, 4, 9, 25);
  const network = {
    waf: {
      blocked2h: sum(waf.v),
      blocked24h: sum(waf.v) * 11 + Math.round(r() * 400),
      series: waf,
      topRules: [
        { id: "942100", name: "SQL Injection（libinjection）", hits: point("r942", b, 160, 60) },
        { id: "913100", name: "弱點掃描工具 User-Agent", hits: point("r913", b, 120, 50) },
        { id: "941100", name: "XSS（libinjection）", hits: point("r941", b, 70, 40) },
        { id: "930120", name: "敏感檔案存取（LFI）", hits: point("r930", b, 40, 30) },
        { id: "932160", name: "遠端指令執行（Unix shell）", hits: point("r932", b, 18, 16) },
      ].sort((a, c) => c.hits - a.hits),
      ddos: { status: "正常", mitigated24h: 2 + Math.round(r() * 2), peakGbps: Math.round((1.2 + r() * 2.5) * 10) / 10, scrubbing: "上游 ISP 清洗中心待命" },
    },
    ingress: { series: rps, baseline, anomalies, tlsHandshakeFail: point("tls", b, 14, 10), geoBlocked: point("geo", b, 260, 90), rateLimited: point("rl", b, 35, 30) },
    eastWest: {
      series: npDeny,
      denies2h: sum(npDeny.v),
      topDenies: [
        { from: "twdtd/console", to: "twdtd-ledger/canton-sequencer", port: "TCP 5008", count: point("d1", b, 9, 8), note: "Console 不得直連 Sequencer" },
        { from: "monitoring/unknown-pod", to: "twdtd/console", port: "TCP 8080", count: point("d2", b, 5, 6), note: "未列名 Pod 嘗試存取" },
        { from: "twdtd/console", to: "0.0.0.0/0", port: "TCP 443", count: point("d3", b, 3, 4), note: "未核准對外連線" },
      ],
    },
    zones: [
      { zone: "Z1", name: "DMZ（F5＋WAF）", allow: point("z1a", b, 18_000, 4000), deny: point("z1d", b, 420, 160) },
      { zone: "Z2", name: "應用區（RKE2）", allow: point("z2a", b, 9_500, 2000), deny: point("z2d", b, 36, 20) },
      { zone: "Z3", name: "區塊鏈（Canton）", allow: point("z3a", b, 3_200, 600), deny: point("z3d", b, 6, 6) },
      { zone: "Z4", name: "資料（PostgreSQL／Kafka）", allow: point("z4a", b, 5_100, 900), deny: point("z4d", b, 2, 3) },
      { zone: "Z5", name: "金鑰（HSM／Vault）", allow: point("z5a", b, 1_400, 300), deny: point("z5d", b, 1, 2) },
      { zone: "Z6", name: "管理區（PAM 跳板）", allow: point("z6a", b, 600, 200), deny: point("z6d", b, 4, 4) },
      { zone: "ZG", name: "GCP 測試（HA VPN）", allow: point("zga", b, 800, 300), deny: point("zgd", b, 12, 10) },
    ],
  };

  // --- system ------------------------------------------------------------------
  const crash = point("crash", b, 0, 2);
  const system = {
    sites: [
      { site: "正式站（A）", nodes: { ready: 9, total: 9 }, pods: { running: 64, pending: 0, crashLoop: 0 }, cpu: point("cpuA", b, 38, 12), mem: point("memA", b, 52, 8) },
      { site: "備援站（B）", nodes: { ready: 9, total: 9 }, pods: { running: 41, pending: 0, crashLoop: 0 }, cpu: point("cpuB", b, 14, 6), mem: point("memB", b, 33, 6) },
      { site: "測試（GCP）", nodes: { ready: 5, total: 5 }, pods: { running: 37, pending: point("pend", b, 0, 2), crashLoop: crash }, cpu: point("cpuG", b, 22, 10), mem: point("memG", b, 41, 8) },
    ],
    falco: [
      { ts: ago(now, 7 + (b % 5)), priority: "Warning", rule: "Contact K8S API Server From Container", pod: "twdtd/console-7c9d", node: "a-wrk-03" },
      { ts: ago(now, 41), priority: "Notice", rule: "TWDTD outbound to unapproved destination", pod: "twdtd/console-7c9d", node: "a-wrk-03" },
      { ts: ago(now, 186), priority: "Critical", rule: "Terminal shell in container", pod: "twdtd-ledger/canton-participant-0", node: "a-wrk-05" },
      { ts: ago(now, 410), priority: "Warning", rule: "Read sensitive file untrusted", pod: "twdtd/signer-5f2b", node: "a-wrk-02" },
    ],
    trivy: {
      images: [
        { image: "twdtd/console:0.1.0", critical: 0, high: 0, medium: 2 },
        { image: "twdtd/signer:0.1.0", critical: 0, high: 1, medium: 3 },
        { image: "canton/participant:3.4", critical: 0, high: 2, medium: 9 },
        { image: "postgres:17", critical: 0, high: 0, medium: 4 },
        { image: "traefik:v3.6", critical: 0, high: 0, medium: 1 },
      ],
    },
    certs: [
      { name: "PKCS#11 Signer mTLS（Z2→Z5）", daysLeft: 12 },
      { name: "Canton Ledger API TLS", daysLeft: 41 },
      { name: "Canton Sequencer Public API TLS", daysLeft: 41 },
      { name: "Ingress twdtd.bank.internal", daysLeft: 74 },
      { name: "Vault 用戶端憑證", daysLeft: 120 },
      { name: "AD LDAPS（DC CA）", daysLeft: 290 },
    ],
  };

  // --- keys (HSM over PKCS#11) ---------------------------------------------------
  const sign = series("sign", now, 18, 14, 13, 30);
  const signErr = series("sign-err", now, 0, 1);
  const keys = {
    hsm: [
      { id: "HSM-A1", site: "正式站", role: "主要", status: "正常", signPerMin: point("hA1", b, 14, 8), errors24h: point("eA1", b, 0, 2), p99ms: point("lA1", b, 38, 10) },
      { id: "HSM-A2", site: "正式站", role: "HA 備援", status: "正常", signPerMin: point("hA2", b, 4, 4), errors24h: 0, p99ms: point("lA2", b, 41, 10) },
      { id: "HSM-B1", site: "備援站", role: "同步待命", status: "正常", signPerMin: 0, errors24h: 0, p99ms: point("lB1", b, 44, 8) },
      { id: "HSM-B2", site: "備援站", role: "同步待命", status: "正常", signPerMin: 0, errors24h: 0, p99ms: point("lB2", b, 45, 8) },
    ],
    series: sign,
    errors: signErr,
    adminKey: { uses30d: 0, lastUse: ago(now, 60 * 24 * 19), lastTicket: "CHG-2026-1118（雙人控管＋錄影）", policy: "管理金鑰離線保存；使用須雙人到場與變更單" },
  };

  // --- ledger topology (Canton, Phase 1) ---------------------------------------
  const cantonNodes = [
    { site: "正式站", node: "Participant", status: "正常", lagMs: point("pA", b, 120, 80) },
    { site: "正式站", node: "Sequencer", status: "正常", lagMs: point("sA", b, 60, 40) },
    { site: "正式站", node: "Mediator", status: "正常", lagMs: point("mA", b, 70, 40) },
    { site: "備援站", node: "Participant（暖備）", status: "待命", lagMs: point("pB", b, 900, 400) },
    { site: "備援站", node: "Sequencer（暖備）", status: "待命", lagMs: point("sB", b, 600, 300) },
  ];

  // --- SLO 99.999% -------------------------------------------------------------
  const windowDays = 30;
  const budgetSec = Math.round(windowDays * 86400 * 1e-5 * 10) / 10; // 25.9 s
  const usedSec = Math.round((6 + (b % 288) / 288 * 3) * 10) / 10;
  const slo = {
    target: 99.999,
    windowDays,
    budgetSec,
    usedSec,
    availability: Math.round((1 - usedSec / (windowDays * 86400)) * 1e7) / 1e5,
    burn1h: Math.round(point("burn1h", b, 40, 50) / 10) / 10,
    burn6h: Math.round(point("burn6h", b, 30, 20) / 10) / 10,
    settlementP99ms: point("p99", b, 1800, 600),
    settlementTargetMs: 5000,
  };

  const incidents = [
    { id: "INC-SIM-03", sev: "P3", title: "WAF 攔截 SQL Injection 掃描（同一 ASN 集中來源）", status: "處理中", owner: "SOC 值班", opened: ago(now, 52), source: "WAF" },
    { id: "INC-SIM-02", sev: "P4", title: "憑證 12 天後到期：PKCS#11 Signer mTLS", status: "待處理", owner: "維運", opened: ago(now, 300), source: "cert-exporter" },
    { id: "INC-SIM-01", sev: "P2", title: "Falco：Canton Participant 容器出現互動式 shell", status: "已結案", owner: "SOC 值班", opened: ago(now, 190), source: "Falco", note: "經查為 JIT 核准之維運作業（CHG-2026-1207-02），已比對錄影" },
  ];

  return { network, system, keys, cantonNodes, slo, incidents };
}

export type SimTelemetry = ReturnType<typeof simTelemetry>;
