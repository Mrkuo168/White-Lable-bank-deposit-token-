# 資安檢核與弱點掃描報告（v0.1，2026-12-07）

範圍：本 repo 全部程式（`src/`、`web/`、`daml/`、`contracts/`、`deploy/`、CI）。性質：示範系統的開發階段自評，**不取代**正式上線前的第三方滲透測試與原始碼檢測。

## 1. 掃描結果

| 項目 | 工具 | 結果 |
|---|---|---|
| 相依套件弱點 | `npm audit`（全部相依） | **0**。原本 5 筆（vitest 3 → 升級 5.1；ethers 內含 `ws` < 8.23 → 以 `overrides` 鎖 `ws ^8.23.1`） |
| 程式碼安全規則 | ESLint + `eslint-plugin-security` | 25 筆警告，逐筆判讀後 1 筆為真問題已修正（見 F4），其餘為固定 enum 鍵值或設定檔路徑 |
| 機密外洩 | secretlint（recommend preset） | 0 |
| SAST | Semgrep（p/default、p/nodejsscan、p/typescript、p/secrets，1,192 條規則） | 首次 CI 執行 15 筆，全部處理：CI 動作未以 SHA 鎖定（12）、`curl \| sh`（1）、截圖腳本中的示範密碼字串（1）、動態 RegExp／regex 警示（2，改寫移除）。之後每次 PR 以 `--error` 把關 |
| 機密（含 git 歷史） | gitleaks | CI `secrets` job |
| 容器映像 | Trivy（HIGH/CRITICAL、可修補者） | CI `container` job；GCP 端另由 Artifact Registry 自動掃描 |
| 安全測試 | Vitest（51 個測試，含 HTTP 層 10 個） | 全數通過 |

## 2. 本次修正的問題

| # | 等級 | 問題 | 修正 |
|---|---|---|---|
| F1 | 高 | 示範目錄接受任何密碼；若誤以 `DEMO_MODE=false` 上線等同無第一因子 | `DEMO_MODE=false` 時拒絕啟動，直到接上正式 `IdentityProvider`；mock PAM 亦禁止於非示範模式使用 |
| F2 | 中 | 覆核與退回並行時，已退回的申請仍可能被結算（競態） | 退回、撤回改走同一序列化佇列；核准在預檢後再次確認狀態 |
| F3 | 中 | `X-Forwarded-For` 取最左值可被偽造，使速率限制與稽核 IP 失準 | 改為 `TRUST_PROXY_HOPS`，只信任代理附加在右側的位址；預設不信任 |
| F4 | 低 | PAM 群組名稱若為 `…-__proto__` 會對應到原型屬性 | 群組→角色改用 `Map`，並加測試 |
| F5 | 低 | 非物件 JSON（`null`、陣列）造成 500 | 一律回 400 |
| F6 | 低 | 依賴弱點（見上） | 已升級／覆寫 |
| F7 | 高 | CI 第三方動作以可移動的 tag 引用；`trivy-action` 曾於 2026-03 遭劫持 tag（CVE-2026-33634） | 全部動作改以 40 字元 commit SHA 鎖定；Trivy 固定為廠商公告安全版 v0.69.3 |
| F8 | 低 | Daml SDK 安裝採 `curl \| sh` | 改為先下載再執行 |
| F9 | 高 | Trivy 掃出執行映像 `distroless/nodejs22-debian12` 的 libssl3 有 1 CRITICAL、6 HIGH（該映像已停止更新） | 改用持續更新的 `distroless/nodejs22-debian13:nonroot` |

## 3. 控制項對照（OWASP ASVS 4.0 摘要）

| 類別 | 實作 | 測試 |
|---|---|---|
| V2 驗證 | 雙因子（AD/IC 卡 + TOTP，±1 時窗、`timingSafeEqual`）；5 次失敗鎖 15 分；OTP 3 次錯誤作廢登入票證；登入票證 5 分鐘有效 | `auth.test.ts` |
| V3 Session | 256-bit 隨機 ID；`HttpOnly`、`SameSite=Strict`、正式環境 `Secure` + `__Host-` 前綴；閒置 15 分登出；JIT 硬性到期 ≤ 2 小時；登入後才發 Session（無 fixation） | `auth.test.ts`、`http.test.ts` |
| V4 存取控制 | 權限只來自 PAM 群組；單一角色；SoD（maker/checker/audit/admin 互斥、不可核准本人）；管理員不可鑄造或核准；越權嘗試寫入稽核 | `operations.test.ts`、`http.test.ts` |
| V5 輸入驗證 | 員工代號格式、金額為安全整數與上限、錢包與作業規則白名單、請求 16 KB 上限、只接受 JSON 物件 | 各測試 |
| V7 紀錄 | 雜湊鏈稽核（SHA-256、prevHash、序號）；登入、拒絕、檢視、匯出、越權皆留證；CSV 防公式注入；不記錄密碼／OTP | `audit.test.ts` |
| V8 資料保護 | 回應 `Cache-Control: no-store`；機密由 Secret Manager 注入 | 手動 |
| V13 API | CSRF：自訂標頭 + JSON content-type + Origin 檢查 + SameSite | `http.test.ts` |
| V14 設定 | CSP（`script-src 'self'`，無 inline）、HSTS、XFO DENY、nosniff、Referrer-Policy、COOP/CORP；靜態檔僅服務啟動時載入的白名單（無路徑穿越） | `http.test.ts` |
| 前端 XSS | 所有動態值經 `esc()`；事件委派，無 inline handler | 程式審查 |
| 帳本層 | Besu：EIP-712 驗簽、per-intent 簽章角色、到期、`executed()` 防重放；Canton：`commandId = instructionId` 去重、`actAs` 授權、supplyCap、KYC、凍結；CSI 以不同 chainId 分隔兩鏈，跨鏈重放被拒 | `chains.test.ts`、Daml 測試、`RoleEnforcement.t.sol` |
| 對帳 | 每次結算後驗證「Besu + Canton 流通量 = 存款負債」，不符即告警並暫停受理 | `operations.test.ts` |

## 4. 殘餘風險（上線前必須處理）

| 風險 | 說明 | 對應 |
|---|---|---|
| 記憶體狀態 | 重啟即遺失申請、Session、稽核軌跡；只能單實例 | GCP 手冊 B2、B3 |
| 示範身分來源 | `DemoDirectory` 與 mock PAM 只供展示 | B1、B8 |
| 開發簽章金鑰 | 示範金鑰存於 Secret Manager 並在記憶體中使用 | B4（Cloud KMS HSM secp256k1） |
| 稽核截尾 | 雜湊鏈可偵測竄改與刪除中段，但無法偵測「從尾端整段刪除」 | B3（WORM 錨定 head） |
| 速率限制在記憶體 | 單實例有效，多實例需改由 Cloud Armor | B10 |
| 實鏈 adapter 未做端對端驗證 | `BesuLiveAdapter`、`CantonLiveAdapter` 只有單元層級；LocalNet e2e 尚未執行 | 簡報第 13 頁下一步 |
| KMS 簽章格式 | DER → (r,s,v)、low-S 正規化尚未實作 | B4 |

## 5. 重現方式

```bash
npm ci
npm run typecheck && npm test
npm audit
# 其餘（Semgrep、gitleaks、Trivy、Daml、forge）見 .github/workflows/ci.yml
```
