# GCP 部署手冊（v0.1 草案）

本手冊分兩段：

- **A. 示範環境（可立即部署）**：Cloud Run + Identity-Aware Proxy（IAP），模擬 Besu／Canton，供內部展示與審閱。對應 `deploy/gcp/deploy.sh`。
- **B. 正式化路線（規劃）**：實鏈 Besu／Canton、Cloud KMS HSM 簽章、持久化、PAM／AD 串接。對應簡報第 12 頁階段 3–4，尚未實作，列出需完成的工作與 GCP 元件。

> 示範環境不連任何真實銀行系統；人員、錢包、PAM 群組皆為虛構。

---

## A. 示範環境

### A1. 架構

```
使用者瀏覽器
   │  HTTPS（Google 帳號登入）
   ▼
Identity-Aware Proxy ── 僅允許授權名單（roles/iap.httpsResourceAccessor）
   │
   ▼
Cloud Run：twdtd-demo（asia-east1，distroless 容器，非 root，單一實例）
   ├─ 行員登入流程（示範目錄 + TOTP + Mock PAM）
   ├─ Maker/Checker、Chain Router（模擬 Besu、模擬 Canton）
   └─ 雜湊鏈稽核軌跡、CSV 匯出
   │
   ├─ Secret Manager：OTP 種子、示範簽章金鑰
   ├─ Artifact Registry：映像檔（啟用容器弱點掃描）
   └─ Cloud Logging：應用程式與存取紀錄
```

兩層登入：IAP 決定「誰能打開示範網站」（Google 帳號），進站後再走簡報中的行員登入流程（示範員工清單）。

### A2. 前提

| 項目 | 說明 |
|---|---|
| GCP 專案 | 已啟用計費；建議專用專案，例如 `twdtd-demo` |
| 權限 | 部署者需 Owner，或 Cloud Run Admin + Artifact Registry Admin + Cloud Build Editor + Secret Manager Admin + IAP Policy Admin + Service Account Admin |
| 工具 | `gcloud`（已 `gcloud auth login`）、`git`、`openssl` |
| OAuth 同意畫面 | 若專案不屬於組織，第一次啟用 IAP 可能需在 Console 完成（無法以程式建立 OAuth client） |
| 區域 | `asia-east1`（彰化），資料與服務留在臺灣 |

### A3. 一鍵部署

```bash
git clone https://github.com/Mrkuo168/White-Lable-bank-deposit-token-.git
cd White-Lable-bank-deposit-token-
PROJECT_ID=twdtd-demo \
IAP_MEMBERS="user:reviewer1@example.com,group:twdtd-reviewers@example.com" \
./deploy/gcp/deploy.sh
```

腳本步驟（可重跑，用於更新版本）：

1. 啟用 API：Cloud Run、Artifact Registry、Cloud Build、Secret Manager、IAP、Container Scanning、Logging。
2. 建立 Artifact Registry Docker repository `twdtd`。
3. 建立執行身分 `twdtd-demo-run@…`，**不授予任何專案層級角色**，只對兩個 secret 有 `secretAccessor`。
4. 在 Secret Manager 產生 `twdtd-otp-seed` 與 `twdtd-demo-signer-key`（只存在 `asia-east1`，不輸出到終端機）。
5. 以 Cloud Build 建置映像（多階段建置，執行層為 `gcr.io/distroless/nodejs22-debian12:nonroot`）。
6. 部署 Cloud Run：`--no-allow-unauthenticated --iap`，`min/max-instances=1`，環境變數 `DEMO_MODE=true`、`COOKIE_SECURE=true`、`TRUST_PROXY_HOPS=1`。
7. 授權 IAP 服務代理呼叫服務，並把 `IAP_MEMBERS` 加入 `roles/iap.httpsResourceAccessor`。

### A4. 為何必須單一實例

示範版的申請、帳本模擬、Session 與稽核軌跡都在記憶體中。多實例會讓每個實例各有一份狀態；容器重啟會回到期初資料。因此：

- `--max-instances=1`：避免狀態分裂。
- `--min-instances=1`、`--no-cpu-throttling`：避免冷啟動清空狀態，並讓背景 watcher 持續確認送鏈結果。
- 要保留資料或擴充，請先完成 B2（持久化）。

### A5. 驗證

1. 以授權帳號開啟部署輸出的 URL，應先看到 Google 登入，再看到「示範銀行」行員登入頁。
2. 未授權帳號應被 IAP 擋下（HTTP 403）。
3. 依序以示範員工登入：
   - `1000101` 經辦：提出鑄造（Canton）與調撥；嘗試調撥到「南區分行」應被白名單預檢拒絕。
   - `1000102` 覆核主管：取得示範 OTP 核准，狀態應到「已結算」，明細顯示 instructionId 與 updateId。
   - `1000201` 內稽內控：「驗證雜湊鏈」應顯示完整；「匯出 CSV」可用 Excel 開啟中文。
   - `1000401`／`1000501`／`1000601`：分別因無群組、停用、職能分離衝突被拒絕。
   - `1000301` 系統管理員：須填 JIT 事由，只能看系統設定。
4. Cloud Logging 查詢：`resource.type="cloud_run_revision" AND resource.labels.service_name="twdtd-demo"`。

### A6. 安全設定摘要

| 控制 | 設定 |
|---|---|
| 網路入口 | 僅 IAP；`--no-allow-unauthenticated` |
| 執行身分 | 專用 SA，無專案角色；secret 個別授權 |
| 機密 | Secret Manager（區域性複寫），以 `--set-secrets` 注入，不寫入映像 |
| 容器 | distroless、非 root、無 shell；Artifact Registry 自動弱點掃描；CI 以 Trivy 擋 HIGH/CRITICAL |
| 應用層 | CSP（禁止 inline script）、HSTS、X-Frame-Options DENY、`__Host-` Secure HttpOnly SameSite=Strict cookie、CSRF 標頭與 Origin 檢查、登入速率限制、帳號鎖定 |
| 來源 IP | `TRUST_PROXY_HOPS=1`：只信任 Google 前端附加在 X-Forwarded-For 最右側的位址 |

### A7. 更新、回復與移除

```bash
# 更新：重跑腳本（新的 TAG = git commit）
PROJECT_ID=twdtd-demo ./deploy/gcp/deploy.sh

# 回復到前一版
gcloud run revisions list --service twdtd-demo --region asia-east1
gcloud run services update-traffic twdtd-demo --region asia-east1 --to-revisions=REVISION=100

# 移除
gcloud run services delete twdtd-demo --region asia-east1
gcloud secrets delete twdtd-otp-seed
gcloud secrets delete twdtd-demo-signer-key
gcloud artifacts repositories delete twdtd --location asia-east1
```

### A8. 成本估計（示範）

單一常駐實例（1 vCPU、512 MiB、不節流）為主要成本，其餘（Artifact Registry 儲存、Secret Manager、Cloud Build 分鐘數）用量極小。實際金額以 [Cloud Run 價格](https://cloud.google.com/run/pricing) 試算；不用時可將 `min-instances` 設為 0（會清空示範狀態）。

---

## B. 正式化路線（規劃，尚未實作）

| # | 工作 | GCP 元件 | 程式改動 |
|---|---|---|---|
| B1 | 員工身分（第一、二因子） | 行內 AD FS／Entra ID 以 SAML/OIDC 聯合 **Workforce Identity Federation**，前置 IAP；或於 VPC 內以 LDAPS 連 AD | 實作 `IdentityProvider`（驗 IAP JWT `x-goog-iap-jwt-assertion` 或 LDAPS bind），取代 `DemoDirectory`；`DEMO_MODE=false` 目前會拒絕啟動，直到此項完成 |
| B2 | 持久化 | Cloud SQL for PostgreSQL（私有 IP、CMEK、PITR） | 申請／狀態機、Session、稽核軌跡改存資料庫；稽核表只允許 INSERT |
| B3 | 稽核軌跡防竄改錨定 | Cloud Storage bucket + Bucket Lock（保存期限鎖定）；BigQuery 供內稽查詢 | 定期把雜湊鏈 head 與 CSV 寫入 WORM bucket |
| B4 | 銀行簽章金鑰 | **Cloud KMS HSM**，演算法 `EC_SIGN_SECP256K1_SHA256`（HSM 防護等級支援 secp256k1） | 實作 `InstructionSigner` 的 KMS 版本（DER → r,s,v、low-S 正規化）；簡報第 9 頁的待驗項目 |
| B5 | Besu 私有鏈 | GKE 或 Compute Engine 區域型 MIG（IBFT 2.0 驗證者跨 3 個 zone）、內部 LB 暴露 RPC | `BESU_MODE=live`；Relayer 交易簽章改用 KMS（地址白名單） |
| B6 | Canton participant | GKE（或 VM）+ Cloud SQL PostgreSQL；participant 金鑰放 KMS | `CANTON_MODE=live`；Ledger API 改用 OAuth2 JWT（Secret Manager 輪替） |
| B7 | 銀行間私有同步器 | 以 Cloud Interconnect／HA VPN 或 Private Service Connect 連至營運方的 sequencer/mediator | 設定 `synchronizerId`；監理機關 observer 節點唯讀 |
| B8 | PAM 串接 | Direct VPC egress → Cloud Interconnect／VPN 至行內 PAM | `PAM_PROVIDER=http` 並依廠商規格覆寫欄位對應（見 `docs/PAM-INTEGRATION.md`） |
| B9 | 核心存款系統 | 同上網路路徑 | 以真實 API 實作 `CoreBanking` 介面（圈存、解圈、入帳） |
| B10 | 邊界防護 | 外部 HTTPS LB + Cloud Armor（WAF、速率限制）+ IAP；VPC Service Controls 包住 KMS／Secret Manager／Cloud SQL | `TRUST_PROXY_HOPS=2` |
| B11 | 供應鏈 | Binary Authorization（只允許 CI 簽署的映像）、Artifact Analysis | CI 產生 SBOM 與 attestation |
| B12 | 監控告警 | Cloud Monitoring：全域不變量 ALERT、送鏈失敗、登入鎖定次數 | 以 log-based metrics 建告警 |

建議順序：B1 → B2 → B4 → B6／B7（Canton 為 Phase 1 主帳本）→ B5 → 其餘。

---

## 參考

- [Configure IAP for Cloud Run](https://docs.cloud.google.com/run/docs/securing/identity-aware-proxy-cloud-run)
- [Cloud KMS key purposes and algorithms](https://docs.cloud.google.com/kms/docs/algorithms)
- [Cloud KMS protection levels](https://docs.cloud.google.com/kms/docs/protection-levels)
