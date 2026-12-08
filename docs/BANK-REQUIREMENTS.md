# 銀行技術需求實作說明（R-01、R-14、R-15、R-19、R-25、R-26、R-27、R-31、R-32）

本文件說明一家國內銀行技術需求中下列九項，在本平台的實作方式、設定與驗證方法。
編號沿用需求回覆書的 R-xx。

| 編號 | 需求 | 本次實作 | 程式 |
|---|---|---|---|
| R-01 | 雲端以 Terraform 1.5.7 建置 | GCP（asia-east1）Terraform 模組：私有區域 GKE、Cloud SQL PG16 HA、Cloud KMS/HSM（含 secp256k1）、RHEL 9 帳本 VM、PSC＋VPC-SC、HA VPN、封存桶、SIEM 匯出 | `infra/terraform/gcp/` |
| R-14 | API 完整認證及授權 | 系統間 API `/api/v1`：OAuth 2.0 Client Credentials（JWT）+ scope + 用戶端白名單 + mTLS 憑證綁定（RFC 8705） | `src/auth/apiClient.ts`、`src/server.ts`、`deploy/rke2/overlays/live/api-mtls.yaml` |
| R-15 | API 文件、交易查詢、通知回傳 | OpenAPI 3.1 文件（`/api/v1/openapi.json`）；Webhook 通知（Standard Webhooks 簽章、重送、DEAD 告警、手動重送 API） | `src/api/openapi.ts`、`src/notify/webhooks.ts`、`docs/openapi.json` |
| R-19 | 稽核軌跡含變更日期、時間、人員、變更前、變更後 | 稽核紀錄新增 `before`／`after`，納入雜湊鏈；參數異動 API；畫面與 CSV 欄位 | `src/audit/auditLog.ts`、`src/domain/operations.ts`、`web/app.js` |
| R-25 | 上線前資安檢測（Checkmarx／Fortify 或第三方報告） | CI 自動產生資安檢測證據包（各工具原始報告＋SHA-256＋摘要）；商用 SAST 與第三方滲透測試流程 | `scripts/security-evidence.mjs`、`docs/SECURITY-EVIDENCE.md` |
| R-26 | 批次作業排程、監控、異常處理 | 批次框架：排程、冪等、單一執行、重試、告警、稽核；4 個作業 | `src/batch/runner.ts`、`src/batch/jobs.ts` |
| R-27 | 備存與歷史資料管理（House Keeping） | 已結案資料移轉至一次寫入封存區（SHA-256 清單）、稽核軌跡分段封存與每日錨定 | `src/batch/archive.ts`、`src/batch/jobs.ts` |
| R-31 | Checkmarx／CodeScan 無中風險以上弱點 | CI 改為中風險以上即阻擋；本文件第 5 節為送檢流程 | `.github/workflows/ci.yml` |
| R-32 | 系統壓力測試 | 壓測腳本（Node、k6）、CI 冒煙壓測、基準數據 | `perf/loadtest.mjs`、`perf/k6/transfer-flow.js` |

## 1. R-14 系統間 API 認證與授權

### 設計

- **對象**：核心帳務、ERP、銀行 API Gateway、企業排程系統。行員介面仍用 AD + OTP + PAM，兩者完全分開：`/api/v1` 不讀取行員 Session Cookie，因此沒有 CSRF 面。
- **認證**：呼叫端向銀行授權伺服器以 Client Credentials 取得 access token（JWT），以 `Authorization: Bearer` 送出。本系統只驗證，不發 token。
- **驗證項目**：
  - 簽章：只接受 RS256、PS256、ES256；`none` 與 HS* 一律拒絕；公鑰來自 JWKS 檔，含私鑰的 JWKS 啟動即失敗。
  - 宣告：`iss`、`aud`、`exp`、`nbf` 檢查（容許時鐘誤差），並拒絕有效期超過上限的 token。
  - 用戶端：可設定用戶端白名單。
- **授權（scope）**：

  | scope | 端點 |
  |---|---|
  | `twdtd.requests.read` | `GET /api/v1/requests`（交易查詢，支援 status、from、to、limit）、`GET /api/v1/requests/{id}`（含已封存資料） |
  | `twdtd.ledger.read` | `GET /api/v1/reconciliation`（即時對帳） |
  | `twdtd.batch.run` | `POST /api/v1/batch/{job}/run`（排程系統觸發批次） |
  | `twdtd.webhooks.manage` | `GET /api/v1/webhooks`（通知紀錄）、`POST /api/v1/webhooks/deliveries/{id}/redeliver`（R-15） |

- **mTLS 憑證綁定**：API 使用獨立主機 `twdtd-api.bank.internal`。
  - Traefik 以 `RequireAndVerifyClientCert` 驗證用戶端憑證，再以 `passTLSClientCert` 轉送給應用程式。
  - 應用程式比對 token 的 `cnf["x5t#S256"]` 與憑證 SHA-256 指紋，因此 token 被竊取後，沒有私鑰也無法使用。
  - 行員主機的 Ingress 會移除外部送入的憑證標頭（`twdtd-strip-client-cert`），避免偽造。
- **稽核與限流**：每次 API 呼叫寫入稽核軌跡（`API_QUERY`，人員為 `api:<client_id>`，含 token `jti`）。認證失敗記為 `API_AUTH` REFUSED。每個用戶端每分鐘限 600 次。

### 設定

| 環境變數 | 說明 |
|---|---|
| `API_JWKS_FILE` | 授權伺服器公鑰（JWKS）。未設定時 `/api/v1` 一律回 404 |
| `API_JWT_ISSUER`、`API_JWT_AUDIENCE` | 必須相符的 `iss`、`aud` |
| `API_ALLOWED_CLIENTS` | 用戶端白名單（逗號分隔，可省略） |
| `API_REQUIRE_MTLS` | `true`：token 必須綁定用戶端憑證 |
| `API_CLIENT_CERT_HEADER` | Ingress 轉送憑證的標頭名稱（`x-forwarded-tls-client-cert`）；只在 Ingress 會覆寫此標頭時設定 |
| `API_CLOCK_SKEW_SEC`、`API_MAX_TOKEN_LIFETIME_SEC` | 預設 60 秒、3600 秒 |

`deploy/rke2/overlays/live` 已加入 API Ingress、TLSOption 與上述設定。部署前需由銀行建立三項資源（不放 Git）：
- Secret `twdtd-api-client-ca`：用戶端 CA。
- ConfigMap `twdtd-api-jwks`：授權伺服器公鑰。
- API 伺服器憑證 `twdtd-api-tls`。

## 2. R-19 稽核軌跡：變更前／變更後

- **欄位**：每筆紀錄已有序號、日期時間（ts）、人員代號與姓名、角色、動作、結果、對象、金額、帳本別、帳本交易編號、說明、來源 IP。資料異動另記錄：
  - `before`：變更前內容。`null` 表示新增。
  - `after`：變更後內容。
- **涵蓋範圍**：

  | 異動 | 記錄的欄位 |
  |---|---|
  | 申請建立、撤回、核准、退回 | 狀態；核准、退回另含覆核人與時間 |
  | 簽章、送鏈、結算、失敗 | 狀態、instructionId、chainRef |
  | Kill switch 啟動與恢復、不變量自動暫停 | 受理狀態與原因 |
  | 參數異動（單筆上限、單鏈發行上限） | 舊值與新值 |
  | 歷史資料移轉 | 線上筆數與封存檔 |

- **參數異動 API**：`POST /api/system/limits`，僅限 JIT 管理員（新權限 `SYSTEM_CONFIG`），必須填寫原因，並檢查上限不可高於發行上限。
- **防竄改**：`before`、`after` 屬於雜湊內容，事後修改任一值都會讓雜湊鏈驗證失敗（有測試）。
- **讀取方式**：
  - 主控台「稽核軌跡」頁新增「變更前 → 變更後」欄位。
  - CSV 匯出新增兩欄。
  - 每筆紀錄同步以 JSON 送 SIEM／Loki。
- **留存方式**：見第 4 節，稽核軌跡每日分段封存並錨定。

## 3. R-26 批次作業

| 作業 | 時間（Asia/Taipei） | 內容 | 失敗時 |
|---|---|---|---|
| `eod-reconcile` | 每日 23:30 | 日終對帳：Besu + Canton 流通量 = 核心存款負債 | 不一致不重試（需人工判斷），系統已自動暫停受理 |
| `stale-requests` | 每日 08:30 | 已送帳本逾 30 分鐘未確認、待覆核逾 24 小時 | 有逾時未確認交易即失敗告警 |
| `audit-anchor` | 每日 23:45 | 驗證雜湊鏈、分段封存、寫入每日錨定值 | 雜湊鏈斷裂即失敗，不封存 |
| `housekeeping` | 每日 02:00 | 歷史資料移轉（第 4 節） | 重試 3 次 |

- **排程**：
  - `BATCH_SCHEDULER=internal`（預設）：系統每分鐘檢查到期作業。
  - `BATCH_SCHEDULER=external`：由銀行企業排程系統（如 Control-M）或 Kubernetes CronJob 呼叫 `POST /api/v1/batch/{job}/run`，需 `twdtd.batch.run` scope。
  - 營業日依 `BUSINESS_TZ`（預設 Asia/Taipei）計算。
- **冪等與互斥**：
  - 同一作業同一營業日成功後，再次觸發會記為 SKIPPED，可用 `force` 重跑。
  - 同一作業不會同時執行兩次。
- **異常處理**：
  - 系統例外最多重試 3 次（退避遞增），業務例外（例如對帳不一致）不重試。
  - 每次執行都寫入稽核 `BATCH_RUN`，失敗為 ALERT。
- **監控**：
  - 指標：`twdtd_batch_last_status{job}`、`twdtd_batch_last_success_timestamp_seconds{job}`。
  - 告警：`TwdtdBatchJobFailed`、`TwdtdBatchJobMissed`（日終作業 26 小時未成功）。
  - Grafana 新增「批次作業」列。
- **人工操作**：
  - 主控台「系統設定」頁顯示各作業的排程、最近一次結果，JIT 管理員可「立即執行」（權限 `BATCH_RUN`）。
  - 稽核員可經 `GET /api/batch` 檢視執行紀錄。

## 4. R-27 House Keeping 與歷史資料管理

- **線上資料**：已結案（SETTLED／FAILED／REJECTED／CANCELLED）且最後異動早於 `HK_ONLINE_DAYS`（預設 395 天，約 13 個月）的申請，由 `housekeeping` 移轉到封存區。
  - 處理順序是先寫封存檔、再從線上移除，寫入失敗不會遺失資料。
  - 未結案資料一律留在線上。
- **封存區（`ARCHIVE_DIR`）**：
  - 每個檔案只寫一次（不覆寫），權限唯讀。
  - 每個檔案的 SHA-256 與筆數記入 `manifest.jsonl`。
  - 稽核員可呼叫 `GET /api/archive/verify` 重新驗證全部檔案。
- **稽核軌跡**：
  - `audit-anchor` 每日把新增紀錄分段輸出為 `audit/<chainId>/audit-<from>-<to>.jsonl`，段與段之間不重疊、不缺號。
  - 同時寫入當日雜湊鏈頭值（anchors），可偵測尾端被截斷。
- **查詢**：`GET /api/v1/requests/{id}` 找不到線上資料時，會改查封存區，回應中標示 `archived: true`。
- **留存與刪除**：
  - 正式環境的 `ARCHIVE_DIR` 為 PVC（live overlay 的 `twdtd-archive`），同步到具保留鎖的儲存：S3 Object Lock、GCS Bucket Lock、Azure 不可變 Blob，或地端 WORM。
  - 保留年限依銀行規定（預設 10 年），到期刪除由儲存的生命週期規則執行，應用程式不刪除封存資料。
- **正式版資料庫（PostgreSQL）**：申請與稽核表依月分割（partition）。封存後卸離舊分割區；稽核表的應用帳號不具 UPDATE、DELETE 權限。

## 5. R-31 原始碼與弱點掃描（Checkmarx／CodeScan／IQ Server）

**CI 關卡**（每次 PR 與合併，任一項失敗即不能合併）：

| 檢查 | 工具 | 關卡 |
|---|---|---|
| SAST | Semgrep：p/default、nodejsscan、typescript、secrets、**owasp-top-ten**、**jwt** | 任何發現即失敗 |
| 相依套件 | npm audit | **moderate 以上**即失敗（原為 high） |
| 智能合約 | Slither（Solidity） | medium 以上即失敗 |
| 機敏資訊 | gitleaks | 任何發現即失敗 |
| 容器映像 | Trivy | Critical／High（有修補版本者）即失敗 |
| Daml | Daml Script 測試（含權限與風控測試） | 失敗即失敗 |

**更版前送檢流程**（對應銀行要求）：
1. 以銀行 Checkmarx 與 CodeScan 掃描 release tag 的原始碼。中、高風險全部修正後重掃。
2. 低風險逐項填寫評估表：弱點、位置、可利用性、補償控制、處理方式（修正或接受）、核可人。評估表隨版本交付。
3. 以銀行 IQ Server 掃描 `package-lock.json` 與容器映像。風險指數 4 以上一律修正或更換元件；4 以下提出必要性評估或修正。
   - 目前執行期相依只有 ethers 與 7 個子套件，皆為 MIT／0BSD。
4. Daml 合約不在一般 SAST 支援範圍。以 Daml 測試、人工審查與智能合約安全檢查報告（`docs/SMART-CONTRACT-AUDIT.md`）補充，並請銀行同意此例外。
5. 無法交付原始碼時，改附 Checkmarx／Fortify 報告或第三方檢測報告。

## 6. R-32 壓力測試

### 工具

- `perf/loadtest.mjs`：不需安裝任何套件，Node 22 即可執行。
  - 混合三種流程：
    - 經辦申請轉帳並由覆核主管以 OTP 核准，走完整結算流程。
    - 託管總覽：即時對帳 + 兩條鏈餘額。
    - 待覆核清單。
  - 輸出各端點的 RPS、P50／P95／P99、錯誤率與「結算完成 TPS」。
  - 超過門檻時結束碼為 1。
- `perf/k6/transfer-flow.js`：同樣流程的 k6 版本，含負載（20 VU、5 分鐘）與尖峰（100 VU）兩段。
- **CI 冒煙壓測**（`perf-smoke`）：20 VU、20 秒，錯誤率 > 1% 或 P95 > 1 秒即失敗。

```bash
# 壓測環境（請勿用於正式環境）：放寬速率與經辦連續申請規則
WRITE_RATE_PER_MIN=1000000 ANOMALY_MAKER_BURST_MAX=1000000 ANOMALY_DUPLICATE_WINDOW_MIN=1 npm start
BASE_URL=http://127.0.0.1:8080 VUS=20 DURATION=60 REPORT=perf/results/run.json npm run perf
```

### 基準數據

測試條件：2026-12-08 開發環境（雲端容器、單一 Node 22 程序）。兩條鏈都是模擬模式，所以數據代表應用層上限，不含帳本與 HSM 延遲。

| 情境 | VU | 時間 | 請求數 | 請求/秒 | 錯誤率 | P95 | P99 | 結算 TPS |
|---|---|---|---|---|---|---|---|---|
| 負載（啟動後首輪，混合流程） | 20 | 30 秒 | 28,635 | 952 | 0.04%（業務拒絕） | 41 ms | 53 ms | 136 |
| 尖峰（累積約 1.3 萬筆後） | 100 | 30 秒 | 17,026 | 559 | 0% | 247 ms | 370 ms | 80 |
| 純寫入（累積約 1.8 萬筆後） | 20 | 30 秒 | 8,469 | 281 | 0% | 125 ms | 170 ms | 94 |

### 觀察與後續

- **寫入序列化**：所有寫入在單一序列中處理（`exclusive`），目的是避免餘額檢查競態。這是單機吞吐上限的主因。正式版依擁有者分區平行處理（ADR-12）。
- **資料量拖慢回應**：線上申請筆數增加後，延遲隨之上升，尖峰時最大延遲約 6.5 秒。原因是異常規則與清單目前以全表掃描計算。正式版改用 PostgreSQL 索引查詢，並由 house keeping 控制線上資料量。
- **帳本與 HSM 延遲未計入**：實鏈 Canton 送出（PoC 約 2–5 TPS）與 HSM 簽章延遲需在銀行壓測環境重測。目標 TPS 待銀行提供。

## 7. R-01 Terraform 1.5.7（GCP）

模組在 `infra/terraform/gcp/`，說明見該目錄 `README.md`。要點：

- **版本**：`required_version = "= 1.5.7"`（最後一版 MPL-2.0），Google provider `~> 8.0`，lock 檔納入版控。CI 下載 1.5.7 時比對 SHA-256。
- **資源**：專用 VPC（無預設網際網路路由）、PSC 存取 Google API（restricted bundle）、私有區域 GKE（Dataplane V2、Workload Identity、etcd CMEK、Binary Authorization、Shielded Nodes）、Cloud SQL PostgreSQL 16 區域 HA（私有 IP、CMEK、PITR、pgaudit、IAM 登入）、Cloud KMS HSM 金鑰（CMEK、`EC_SIGN_SECP256K1_SHA256` 代幣簽章、Canton 金鑰）、RHEL 9 帳本 VM（Shielded VM、OS Login 2FA、無外部 IP）、Artifact Registry（不可變 tag）、10 年保存封存桶、稽核日誌匯出至 Pub/Sub 給 SIEM、HA VPN、VPC-SC（預設 dry-run）。
- **驗證**：`terraform fmt`、`terraform validate`、Checkov（340 項通過、0 項失敗、5 項附理由豁免）。尚未對真實專案 `plan`／`apply`，需銀行 GCP 專案與權限。

## 8. R-15 API 文件與通知回傳

說明見 `docs/API.md`。

- **API 文件**：OpenAPI 3.1（`docs/openapi.json`，執行中可由 `GET /api/v1/openapi.json` 取得）。由 `src/api/openapi.ts` 產生，測試確認每個 `/api/v1` 路由都有文件、所有 `$ref` 可解析；CI 確認文件與程式一致。
- **交易查詢**：沿用 R-14 的 `/api/v1/requests`、`/api/v1/requests/{id}`。
- **通知回傳（Webhook）**：
  - 事件：申請建立、核准、退回、取消、結算完成、結算失敗、暫停受理、恢復受理、批次完成、批次失敗。
  - 事件來自稽核軌跡，每則通知附稽核序號與雜湊，可與稽核紀錄核對。內容只含編號、金額、結果，不含行員姓名；完整資料由接收端以 API 查詢。
  - 簽章採 Standard Webhooks（HMAC-SHA256；`webhook-id`、`webhook-timestamp`、`webhook-signature`），接收端拒絕 5 分鐘以前的訊息，以 `webhook-id` 去重。
  - 失敗重送：5 秒、30 秒、2 分、10 分、30 分、2 小時、6 小時，之後標記 DEAD 並寫入稽核告警；可由 API 手動重送（同一事件編號）。
  - SSRF 防護：訂閱只能由掛載檔設定（不能由 API 新增）、只允許 https、主機須在 `WEBHOOK_ALLOWED_HOSTS`、不跟隨轉址、5 秒逾時；K8s NetworkPolicy 另限制對外目的地。

## 9. R-25 上線前資安檢測

說明見 `docs/SECURITY-EVIDENCE.md`。

- CI 的 `evidence` 工作收集各檢測工具的原始報告（Vitest、npm audit、Semgrep JSON／SARIF、Slither、Trivy、CycloneDX SBOM、Checkov、壓測結果、OpenAPI），計算 SHA-256，產生 `SECURITY-EVIDENCE.md`，以 artifact `security-evidence-pack` 保存 90 天。
- 此證據包是開源工具的自動化結果，**不取代**銀行要求的 Checkmarx／Fortify 報告或第三方檢測報告。文件列出送檢範圍、時程與交付格式。

