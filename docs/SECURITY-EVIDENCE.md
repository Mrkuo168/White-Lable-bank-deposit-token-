# 上線前資安檢測證據（R-25）

需求：系統上線前需提供源碼檢測報告（Checkmarx 或 Fortify），或第三方檢測報告。

本平台分兩層提供：

1. **自動化證據包**（每次 CI 產生）：開源工具的檢測結果與原始報告，作為開發期品質閘門與送檢前自評。
2. **正式檢測報告**（每次上線版本）：銀行指定的商用 SAST（Checkmarx／Fortify）與第三方滲透測試報告。第 1 層**不取代**第 2 層。

## 1. 自動化證據包

CI 工作 `evidence` 在其他工作完成後執行，收集各工作保存的報告，產生 `SECURITY-EVIDENCE.md`（同時顯示在 GitHub Actions 執行摘要），連同原始報告以 artifact `security-evidence-pack` 保存 90 天。

| 檢測面向 | 工具 | 閘門 | 原始報告 |
|---|---|---|---|
| 單元／整合測試 | Vitest | 任一失敗即失敗 | `vitest.json` |
| 相依套件（SCA） | npm audit | moderate 以上即失敗 | `npm-audit.json` |
| 原始碼（SAST） | Semgrep（p/default、nodejsscan、typescript、secrets、owasp-top-ten、jwt） | 任何發現即失敗 | `semgrep.json`、`semgrep.sarif` |
| 智能合約 | Slither | medium 以上即失敗 | `slither.json` |
| Daml 合約 | Daml Script 測試 | 失敗即失敗 | CI 紀錄 |
| 機敏資訊 | gitleaks（完整 git 歷史） | 任何發現即失敗 | CI 紀錄 |
| 容器映像 | Trivy | Critical／High（有修補）即失敗 | `trivy.json`（全部嚴重度） |
| SBOM | Trivy CycloneDX | — | `sbom.cdx.json` |
| IaC | Terraform validate + Checkov | 任何失敗即失敗 | `checkov.json` |
| K8s 部署 | kustomize + 硬化規則 | 任一不符即失敗 | CI 紀錄 |
| 效能 | `perf/loadtest.mjs` 20 VU | 錯誤率 > 1% 或 P95 > 1 秒即失敗 | `perf.json` |
| API 文件 | OpenAPI 3.1 | 與程式不一致即失敗 | `openapi.json` |

報告產生程式：`scripts/security-evidence.mjs`。每個數字都讀自工具輸出；缺檔顯示為「no data」，不會當成通過。每個原始報告附 SHA-256，可核對未被修改。

本機產生（需先放入各報告）：

```bash
NEEDS_JSON='{}' node scripts/security-evidence.mjs <報告目錄> > SECURITY-EVIDENCE.md
```

## 2. 正式檢測（每個上線版本）

| 項目 | 範圍 | 執行者 | 時點 | 交付物 |
|---|---|---|---|---|
| 商用 SAST | release tag 原始碼（TypeScript、Solidity；Java 版另掃） | 銀行 Checkmarx 或 Fortify | UAT 前 | 掃描報告 PDF／XML；中高風險為 0；低風險評估表 |
| SCA | `package-lock.json`、容器映像、SBOM | 銀行 IQ Server | UAT 前 | 報告；風險指數 4 以上為 0 |
| 第三方滲透測試 | 行員網頁、`/api/v1`、Webhook 傳送端、GKE／RKE2 部署 | 銀行指定之第三方機構 | UAT 期間 | 報告與複測報告 |
| 智能合約稽核 | Solidity（Besu，第 2 階段）、Daml 模型 | 第三方合約稽核機構 | 上線前 | 稽核報告；高、中風險已修正 |
| 弱點掃描 | 主機（RHEL 9）、資料庫、網路設備 | 銀行弱點掃描工具 | 上線前 | 報告與修補紀錄 |

### 滲透測試建議範圍

- 依 OWASP ASVS 4.0 Level 2 與 OWASP API Security Top 10（2023）。
- 認證：AD＋OTP＋PAM 流程、Session 管理、JIT 權限逾時、CSRF。
- 職能分離：經辦不得覆核本人申請、覆核須 OTP、admin 權限 JIT。
- API：token 偽造、`alg` 混淆、scope 越權、mTLS 綁定繞過、速率限制。
- Webhook：簽章、重放（timestamp）、SSRF（訂閱只能由設定檔建立）。
- 稽核軌跡：竄改偵測（雜湊鏈驗證）、封存檔竄改偵測。
- 部署：Pod Security、NetworkPolicy、Secret 管理、Ingress 標頭偽造（`x-forwarded-tls-client-cert`）。

### 上線檢核

上線前以下各項須齊備，並附於上線申請：

- [ ] 對應 release tag 的 CI 證據包（全部閘門通過），保存至稽核保存區
- [ ] Checkmarx 或 Fortify 報告：中、高風險 0；低風險評估表已核可
- [ ] IQ Server 報告：風險指數 4 以上 0
- [ ] 第三方滲透測試報告與複測報告：高、中風險已修正
- [ ] 智能合約稽核報告（`docs/SMART-CONTRACT-AUDIT.md` 之未結項目已處理或經風險接受）
- [ ] 主機與資料庫弱點掃描報告
- [ ] SBOM 與授權清單

## 3. 目前狀態

- 自動化證據包：已建置，每次 PR 產生。
- 商用 SAST、IQ Server、第三方滲透測試：尚未執行，需銀行提供工具或指定機構。
- 智能合約：已完成內部安全檢查（`docs/SMART-CONTRACT-AUDIT.md`），H-4、M-3 已修正；第三方稽核待安排。
