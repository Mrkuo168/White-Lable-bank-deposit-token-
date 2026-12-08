# 新臺幣存款代幣（TWD-TD）行內作業系統｜白牌示範版

虛構的「示範銀行 Demo Bank」版本，實作簡報《TWD-TD 系統架構與效益》的完整流程：

1. **行員登入**：員工代號 + AD 密碼或行員 IC 卡 → OTP → 向 PAM 取得在職狀態與群組 → 對應系統角色；無群組、停用、職能分離衝突即拒絕；系統管理員需 JIT（≤ 2 小時）。
2. **雙人控管主控台**：經辦申請鑄造、總行→分行調撥、錢包間轉帳、贖回；即時預檢；覆核主管以第二因子核准；託管錢包同時顯示 Besu 與 Canton 餘額。
3. **稽核軌跡**：SHA-256 雜湊鏈，含登入、拒絕、檢視、匯出；一鍵驗證；CSV 匯出（Excel 可直接開啟中文）。
4. **資安監控與防護**：「資安監控」分頁（稽核員、JIT 管理員）彙整網路、工作負載、身分、金鑰、交易行為、帳本、SLO 99.999% 與事件；鑄造／銷毀異常偵測（速率、重複參考、經辦連續申請）；Kill switch 緊急暫停；Prometheus 指標與 Grafana／Falco／Wazuh 設定即程式碼。
5. **系統介接與維運**：系統間 API（OAuth 2.0 JWT + mTLS 憑證綁定）、稽核軌跡記錄變更前／變更後、批次作業（日終對帳、稽核錨定、House Keeping）、壓力測試腳本、OpenAPI 3.1 與 Webhook 通知、GCP Terraform 1.5.7 模組與上線前資安檢測證據包，見 [銀行技術需求實作](docs/BANK-REQUIREMENTS.md)。
6. **17 個客戶應用案例**：「應用案例」分頁與 `/api/scenarios`，以帳本無關的可程式化合約層（白名單憑證、條件支付、同步交割 DvP／PvP、授權額度、貸款、擔保品、付款憑證、財金跨行）實作零售 01–10 與批發 11–17 的完整流程與例外路徑，見 [應用案例](docs/SCENARIOS.md)。
7. **多鏈後端**：Chain Router 依 CSI 的 `chain` 欄位分流到 Besu（EVM）或 Canton（Daml）；同一把銀行金鑰簽 EIP-712；全域不變量「Besu + Canton 流通量 = 存款負債」。

> 示範用途：銀行、人員、錢包、PAM 群組均為虛構，不連任何真實系統。

## 快速開始

```bash
npm install
npm run start:dev          # http://localhost:8080
```

示範員工（密碼／PIN 任意，OTP 於畫面上提供）：

| 員工代號 | 角色 | 預期結果 |
|---|---|---|
| 1000101 | 資金調度部 經辦 | 申請作業 |
| 1000102 | 資金調度部 覆核主管 | 待覆核、核准送鏈 |
| 1000201 | 內稽內控 稽核員 | 稽核軌跡、驗證、匯出 CSV、資安監控（唯讀） |
| 1000301 | 系統管理員 | 需申請 JIT；檢視設定、資安監控、Kill switch |
| 1000401 | 分行理專 | 拒絕：PAM 無 TWD-TD 群組 |
| 1000501 | 已調職 | 拒絕：PAM 帳號停用 |
| 1000601 | 同時具 Maker 與 Checker | 拒絕：職能分離衝突 |

## 畫面（768px）

| 登入 | PAM 權限 | 經辦申請 |
|---|---|---|
| ![](docs/screenshots/01-login.png) | ![](docs/screenshots/03-pam.png) | ![](docs/screenshots/07-maker-mint.png) |
| **覆核核准並結算** | **稽核軌跡** | **職能分離拒絕** |
| ![](docs/screenshots/12-approved-settled.png) | ![](docs/screenshots/13-audit-trail.png) | ![](docs/screenshots/06-denied-sod.png) |
| **資安監控** | **Kill switch 緊急暫停** | **重複參考遭攔截** |
| ![](docs/screenshots/16a-security-top.png) | ![](docs/screenshots/17-security-kill-switch.png) | ![](docs/screenshots/08b-maker-refused-duplicate.png) |

更新截圖：啟動服務後執行 `npm run screenshots -- http://localhost:8080 docs/screenshots 768`（需 Playwright）。

## 目錄

| 路徑 | 內容 |
|---|---|
| `src/auth/` | 登入流程、TOTP、可插拔 PAM（mock／HTTP）、群組→角色、Session、JIT |
| `src/domain/` | Maker/Checker 狀態機、預檢、託管錢包、核心存款系統（mock）、對帳 |
| `src/audit/` | 雜湊鏈稽核軌跡、CSV 匯出 |
| `src/security/` | 異常偵測規則、Prometheus 指標、資安總覽 API、基礎設施模擬遙測 |
| `src/chains/` | CSI v2、簽章、Chain Router、Besu／Canton 模擬與實鏈 adapter |
| `src/ports/` | SA/SD v4 介面：LedgerPort、ContractSpec、CustodyPort、CoreBankingPort、CompliancePort、LedgerIntent（CSI v2） |
| `src/infra/` | L1 基礎設施：Sim 帳本 adapter、Canton 外部 party 互動式提交 |
| `src/assets/` | L2 資產與合約：ContractSpec 目錄、合約參考實作 |
| `src/platform/` | L3 營運平台：意圖協調器（唯一持有帳本＋金鑰介面）、可程式化平台、帳本讀模型 |
| `src/pillars/` | 三支柱：帳務（A）、合規與身分（C）、金鑰與簽章（K，三道閘門） |
| `src/apps/` | L4 應用：17 個應用案例、示範用 FIDO2 核准 |
| `proto/twdtd/v1/` | 介面的語言中立定義（protobuf） |
| `web/` | 前端（繁中、RWD、無建置步驟、嚴格 CSP） |
| `daml/` | Canton `DepositToken` Daml 套件與 Daml Script 測試 |
| `contracts/` | `DepositTokenV2`（v4：五權分立、白名單、無 EIP-712）、舊版 `Token`／`SettlementConsumer`／`KeyRegistry` 與 forge 測試 |
| `canton-localnet/` | Canton LocalNet（私有同步器、node-hosted parties） |
| `deploy/gcp/` | Cloud Run + IAP 部署腳本 |
| `deploy/rke2/` | 地端 RKE2 Kustomize 清單（含 Traefik 防護 middleware） |
| `deploy/security/` | Prometheus 告警、Grafana 儀表板（as code）、Falco、Wazuh、Alloy／Loki 設定 |
| `docs/` | 架構、PAM 串接、資安檢核、GCP 部署手冊 |

## 執行鏈模式

預設兩條鏈皆為**模擬**（行為對齊合約與 Daml：驗簽、角色、防重放、UTXO、supplyCap、actAs）。切換實鏈：

```bash
# Canton LocalNet（見 canton-localnet/run.sh）
CANTON_MODE=live CANTON_LEDGER_URL=http://localhost:7575 CANTON_PARTIES_FILE=canton-localnet/parties.json npm run start:dev

# Besu
BESU_MODE=live BESU_RPC_URL=... BESU_SETTLEMENT_CONTRACT=0x... BESU_TOKEN_ADDRESS=0x... \
BESU_RELAYER_KEY=0x... BESU_WALLETS_FILE=wallets-besu.json BANK_SIGNER_KEY=0x... npm run start:dev
```

開機時的期初資料只在兩鏈皆為模擬時建立。

## 測試與檢核

```bash
npm run typecheck && npm test   # 169 個測試
npm run deps:check              # 四層依賴規則（新違規即失敗）
npm audit                       # 0 vulnerabilities
```

CI（`.github/workflows/ci.yml`）另跑 Daml 建置與測試、forge 測試、Semgrep、gitleaks、Docker 建置 + Trivy。詳見 [資安檢核報告](docs/SECURITY-REVIEW.md)。

## 文件

- [系統架構](docs/ARCHITECTURE.md)
- [v4 四層＋三支柱架構與程式對照](docs/ARCHITECTURE-V4.md)
- [身分與 PAM 串接](docs/PAM-INTEGRATION.md)
- [資安檢核與弱點掃描](docs/SECURITY-REVIEW.md)
- [GCP 部署手冊](docs/GCP-DEPLOYMENT.md)
- [銀行技術需求實作（API 認證、稽核變更前後、批次、House Keeping、掃描關卡、壓測）](docs/BANK-REQUIREMENTS.md)
- [系統間 API 與 Webhook 通知（OpenAPI 3.1）](docs/API.md)
- [上線前資安檢測證據](docs/SECURITY-EVIDENCE.md)
- [GCP Terraform 1.5.7 模組](infra/terraform/gcp/README.md)
- [地端部署手冊（RKE2）](docs/ONPREM-RKE2.md)
- [資安監控與攻擊防護](docs/SECURITY-MONITORING.md)
- [17 個客戶應用案例（可程式化存款代幣）](docs/SCENARIOS.md)

## 授權

MIT-0。控制平面與 Besu 合約衍生自 [aws-samples/sample-tokenized-deposits](https://github.com/aws-samples/sample-tokenized-deposits)；Daml 套件參考 Canton Stablecoin／bond tokenization 範例。
