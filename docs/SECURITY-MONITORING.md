# 資安監控與攻擊防護（TWD-TD）

本文件說明兩件事：

1. **加強對駭客與資安攻擊的防護**：應用程式內新增的控制，以及 RKE2、Falco、WAF 層的設定。
2. **觀察網路與系統安全的 Dashboard**：示範版的「資安監控」分頁，以及正式環境用 Prometheus／Grafana／Loki＋Wazuh（或行內 SIEM）呈現相同畫面的做法。

用例編號 UC-01～UC-08、分區 Z0–Z6、Kill switch 三級，與《TWD-TD 系統架構設計說明（SA/SD）》簡報一致。

---

## 1. 攻擊防護：本次新增的控制

| 層 | 控制 | 擋什麼 | 位置 |
|---|---|---|---|
| 交易 | **速率上限**：60 分鐘內鑄造（或贖回銷毀）總額 ≤ NT$20 億，申請時與覆核時各檢查一次 | 帳號遭盜用後大量鑄造、內部人員濫發 | `src/security/anomaly.ts` |
| 交易 | **重複參考**：30 分鐘內相同類型、鏈、收付錢包、金額、用途的申請直接拒絕 | 重放、重複入帳 | 同上 |
| 交易 | **經辦連續申請**：同一經辦 10 分鐘內 ≤ 10 筆 | 自動化腳本操作被盜 session | 同上 |
| 交易 | 觸發任一規則：申請拒絕＋寫入 `ANOMALY_DETECTED`（ALERT）稽核事件 → Prometheus 告警／Wazuh 規則 100508 | 讓 SOC 在數秒內看到 | `src/domain/operations.ts` |
| 交易 | **Kill switch 第 1 級**：JIT 管理員填寫原因即可暫停受理與覆核（不再簽章、不再送鏈）；恢復前系統重新對帳，不變量不符不得恢復 | 金鑰外洩、異常鑄造進行中 | `POST /api/security/kill-switch` |
| 應用 | 所有寫入 API 每來源 IP 每分鐘 ≤ 120 次（登入另有 30 次與帳號鎖定） | 腳本濫用、撞庫 | `src/server.ts` |
| 應用 | 安全控制攔截計數（CSRF、限流、鎖定、越權、自核、OTP 失敗…）匯出為指標 | 攻擊可觀測 | `twdtd_http_rejected_total` |
| 應用 | 稽核事件逐筆以 JSON 輸出到 stdout（`"type":"twdtd.audit"`），送 Loki 與 Wazuh，成為主機外副本 | 竄改稽核軌跡後無對照 | `AUDIT_STDOUT=true`（預設） |
| 應用 | `/metrics` 只在獨立埠 9464 提供、需 Bearer token、Ingress 不路由、NetworkPolicy 只允許 Prometheus | 指標外洩 | `METRICS_TOKEN`、`METRICS_PORT` |
| 邊界 | Traefik middleware：每來源 20 rps（burst 60）、同時連線 50、請求本文 ≤ 64 KiB | 應用層 DoS | `deploy/rke2/base/middleware.yaml` |
| 執行期 | Falco 自訂規則：容器內 shell（Signer／Relayer 等，UC-05）、console 非 node 程序、未核准對外連線、讀取 HSM 用戶端設定、讀取 SA token、寫入 /app | 入侵後的執行與橫向移動 | `deploy/security/falco/twdtd_rules.yaml` |

原有控制（不變）：AD/IC 卡＋OTP＋PAM、職能分離、JIT ≤ 2 小時、覆核 step-up OTP、嚴格 CSP、SameSite=Strict＋自訂標頭＋Origin 檢查、PSA restricted、預設全拒 NetworkPolicy、唯讀根檔案系統、雜湊鏈稽核、不變量自動暫停。

### Kill switch 三級

| 級 | 動作 | 由誰執行 | 本 repo |
|---|---|---|---|
| 1 | 暫停受理與覆核 | JIT 系統管理員（畫面按鈕） | ✓ 已實作 |
| 2 | 暫停 Relayer（停止送鏈；Besu 合約 `pause()`） | 維運依應變手冊 | 手冊步驟 |
| 3 | Daml 凍結（Canton 契約層凍結） | 維運＋發行方雙人 | 手冊步驟 |

---

## 2. 示範版 Dashboard（「資安監控」分頁）

- 權限：`SECURITY_VIEW`（內稽內控稽核員、JIT 系統管理員）；Kill switch 需 `KILL_SWITCH`（僅 JIT 系統管理員）。
- API：`GET /api/security/overview`，畫面每 15 秒更新，768px 可用。
- 每個區塊標示 **即時**（本服務真實資料）或 **模擬**（示範資料，正式環境改由 Prometheus／SIEM 提供）。

| 區塊 | 內容 | 資料 |
|---|---|---|
| 整體態勢 | 0–100 分與扣分原因（不變量、稽核鏈、Kill switch、帳本節點、異常、職能分離、登入失敗、憑證、未結 P1/P2） | 即時＋模擬 |
| Kill switch | 狀態、原因、操作者；管理員可暫停／恢復 | 即時 |
| 事件處理 | 稽核告警（即時）＋SOC 工單（模擬），P1–P4 | 混合 |
| 網路與邊界 | WAF 攔截趨勢與規則排行、Ingress 量與基準、DDoS、東西向 NetworkPolicy 拒絕、Z1–Z6／ZG 分區允許／拒絕 | 模擬 |
| 工作負載 | 三站點節點／Pod、Falco 事件、Trivy 弱點、憑證到期 | 模擬 |
| 身分與存取 | 第一因子／OTP 失敗、PAM 拒絕（無群組／停用／查無）、職能分離違規、線上 session、JIT 明細、最近拒絕事件 | 即時 |
| 金鑰與簽章 | HSM 簽章量、失敗、p99、管理金鑰使用 | 模擬（本服務金鑰種類為即時） |
| 交易行為・帳本與資料 | 流通量＝存款負債、稽核雜湊鏈驗證、60 分鐘鑄造／銷毀量 vs 上限、異常規則與最近異常、帳本 adapter、Canton 雙站節點 | 即時（Canton 節點模擬） |
| SLO | 30 天可用性、錯誤預算 25.9 秒、燃燒率 1h／6h、結算 p99 | 模擬 |

截圖：`docs/screenshots/16-security-dashboard.png`（完整）、`16a-security-top.png`、`17-security-kill-switch.png`、`08b-maker-refused-duplicate.png`。

---

## 3. 正式環境：相同畫面由 Prometheus／Grafana／Loki＋Wazuh 提供

```
          F5 Advanced WAF (Z1) ──syslog JSON──┐
                                              ▼
 Traefik ─metrics─┐                     Grafana Alloy ──► Loki ──┐
 console :9464 ───┤ (ServiceMonitor)    (pod 日誌、WAF)           │
 kube-state / node┤                                              ├─► Grafana「TWD-TD 資安監控」
 Trivy Operator ──┼──► Prometheus ──► Alertmanager ──► 值班／SOC  │
 x509 exporter ───┤        ▲ PrometheusRule（25 條告警＋5 條 SLO 記錄規則）     │
 Calico Felix ────┤        │                                     │
 Signer/HSM ──────┘        │                                     │
 Falco ─► Falcosidekick ───┴─(Alertmanager／Loki)────────────────┘
                     └──syslog──► Wazuh manager（twdtd_rules.xml）◄── Fluent Bit（console 稽核 JSON）
```

`deploy/security/` 內容：

| 檔案 | 用途 |
|---|---|
| `build.mjs` | **單一來源**：產生告警規則與 Grafana 儀表板 JSON；`node deploy/security/build.mjs --check` 在 CI 檢查是否過期 |
| `prometheus/twdtd-security.rules.yml` | 純 Prometheus 規則（`promtool check rules` 於 CI 驗證） |
| `k8s/prometheusrule.yaml` | 同一組規則的 PrometheusRule CRD（rancher-monitoring） |
| `grafana/twdtd-security-dashboard.json` | 儀表板（uid `twdtd-security`），資料來源為變數，`kustomization.yaml` 產生 `cattle-dashboards` 內 ConfigMap 由 Grafana sidecar 自動載入 |
| `k8s/servicemonitor.yaml`、`k8s/networkpolicy-metrics.yaml` | 抓取 console 指標（埠 9464＋Bearer token），只允許監控命名空間 |
| `falco/twdtd_rules.yaml`、`falco/falcosidekick-values.yaml` | Falco 自訂規則與輸出（Loki、Alertmanager、Wazuh） |
| `wazuh/twdtd_rules.xml`、`wazuh/fluent-bit-twdtd.conf` | Wazuh 規則 100500–100512 與轉送設定 |
| `alloy/config.alloy` | Grafana Alloy：twdtd／falco 日誌與 WAF syslog → Loki |

套用：

```bash
# 1) console Secret 加上 METRICS_TOKEN（Prometheus 也用它）
kubectl -n twdtd create secret generic twdtd-console --dry-run=client -o yaml \
  --from-literal=OTP_SEED=... --from-literal=METRICS_TOKEN="$(openssl rand -hex 24)" | kubectl apply -f -
# 2) 應用與監控
kubectl apply -k deploy/rke2/overlays/live
kubectl apply -k deploy/security
# 3) Falco
helm upgrade --install falco falcosecurity/falco -n falco --create-namespace \
  -f deploy/security/falco/falcosidekick-values.yaml \
  --set-file 'customRules.twdtd_rules\.yaml=deploy/security/falco/twdtd_rules.yaml'
# 4) Wazuh manager：複製 wazuh/twdtd_rules.xml 到 /var/ossec/etc/rules/，重新啟動
```

修改告警或儀表板時，只改 `build.mjs`，再執行 `node deploy/security/build.mjs`；測試會確認儀表板與告警引用的 `twdtd_*` 指標都真的由程式輸出。

### 告警與用例對照

| 用例 | 告警（Prometheus） | Wazuh／Falco | 等級 |
|---|---|---|---|
| UC-01 簽章請求與 FUNDED 紀錄不符 | `TwdtdSigningWithoutRecord` | — | P1 |
| UC-02 對帳差額 > 0 | `TwdtdInvariantBroken`（系統同時自動暫停） | 100509 | P1 |
| UC-03 JIT 後 30 分內動用 HSM 管理／Canton Admin API | `TwdtdAdminKeyUsed`、`TwdtdJitSessionLong` | 100507（JIT 開始），SIEM 關聯 HSM 稽核 | P2 |
| UC-04 5 分鐘內 ≥ 5 次登入失敗 | `TwdtdLoginFailureSpike` | 100502（同一 IP 5 次／5 分） | P2 |
| UC-05 Signer／Relayer 出現 shell 或異常連線 | — | Falco `TWDTD shell in workload container`、`TWDTD outbound to unapproved destination` | P1 |
| UC-06 異常鑄造／移轉模式 | `TwdtdAnomalyDetected`、`TwdtdMintVelocityHigh` | 100508 | P2 |
| UC-07 未簽章映像檔或 Critical CVE | `TwdtdCriticalVulnerability`（Trivy Operator） | 映像簽章由 admission policy（Kyverno／cosign）拒絕 | P2 |
| UC-08 備份儲存大量刪除／加密 | 由行內儲存與 SIEM 既有規則負責（本 repo 未涵蓋） | — | P1 |

其他：`TwdtdAuditChainBroken`、`TwdtdKillSwitchEngaged`、`TwdtdChainDown`、`TwdtdCantonNodeDown`、`TwdtdPrivilegeEscalationAttempt`、`TwdtdPamRefusals`、`TwdtdWebAttackControls`、`TwdtdSignerErrors／Latency`、`TwdtdNodeNotReady`、`TwdtdPodCrashLooping`、`TwdtdCertificateExpiring`、`TwdtdNetworkPolicyDenies`、`TwdtdConsoleDown`。

### SLO 99.999%

- 30 天錯誤預算 = 30 × 86,400 × 0.00001 ≈ **25.9 秒**。
- SLI：Traefik `traefik_service_requests_total` 中 twdtd 服務的非 5xx 比例（記錄規則 `twdtd:sli_error:ratio_rate{5m,30m,1h,6h}`、`ratio_avg30d`）。
- 多視窗燃燒率告警：1h 與 5m 皆 > 14.4 倍 → P1；6h 與 30m 皆 > 6 倍 → P2。
- 要達到 99.999%，維護必須零停機（滾動更新、雙站切換演練），且 console 需先完成 PostgreSQL 持久化才能多副本（目前為單一副本，見 `docs/ONPREM-RKE2.md`）。

### 待正式環境確認的假設

| 項目 | 說明 |
|---|---|
| Signer 指標 | `twdtd_signer_sign_total{result,key_role}`、`twdtd_signer_sign_duration_seconds` 由 PKCS#11 Signer 服務輸出（Signer 不在本 repo） |
| WAF 日誌 | F5 遠端日誌設定為 JSON，欄位 `action`、`rule_id`、`src_ip` |
| CNI 指標 | RKE2 Canal 的 Felix 需開啟 Prometheus 指標才有 `calico_denied_packets` |
| 憑證 | 需部署 x509-certificate-exporter |
| 監控命名空間 | 以 rancher-monitoring（`cattle-monitoring-system`、`cattle-dashboards`）為準；kube-prometheus-stack 需調整 label 與命名空間 |
| 白名單 | Falco 對外連線白名單與 egress NetworkPolicy 的 CIDR 需換成實際 PAM、核心、帳本位址 |
