# 17 個客戶應用案例（可程式化存款代幣）

本文件說明 `src/apps/scenarios.ts`（L4）如何透過 SA/SD v4 的四層＋三支柱介面（見 [ARCHITECTURE-V4.md](ARCHITECTURE-V4.md)）把 PoC 的 17 個應用案例（提案簡報附錄第 61–77 頁的泳道流程）寫成可執行的後端流程。每個案例都有主流程與至少一個例外路徑，可在主控台「應用案例」分頁或 `/api/scenarios` 執行，並有自動化測試。

> 範圍：示範與測試用。帳本是**模擬的可程式化合約層**（帳本無關介面），AI 步驟是**規則式替身**，核心帳務與財金介面也是模擬。正式上線要替換的部分見「替換點」。

## 架構（SA/SD v4）

```
主控台「應用案例」分頁 / REST /api/scenarios
        │
L4  src/apps/scenarios.ts        17 個案例（步驟對應 PoC 泳道）；src/apps/demoApprovals.ts 模擬 FIDO2 裝置核准
        │
L3  src/platform/platform.ts     ProgrammablePlatform：開戶、憑證、活存↔代幣、鑄造雙人覆核、跨行、換匯、貸款、對帳
    src/platform/orchestrator.ts 唯一持有 LedgerPort＋CustodyPort：意圖→合規篩檢→prepare→核准→三道閘門簽章→submit→終局
    src/platform/ledgerView.ts   帳本事件監聽（讀模型）
        │                              ┌ 支柱 A 帳務   src/pillars/core-banking（CoreBankingPort）
        │ ── 只有 L3 呼叫支柱 ────────┼ 支柱 C 合規   src/pillars/compliance（CompliancePort；決策雜湊進意圖）
        │                              └ 支柱 K 金鑰   src/pillars/custody（CustodyPort；DevCustody 三道閘門）
L2  src/assets/specs.ts          ContractSpec 目錄（TOKEN／IDENTITY／ESCROW／SWAP／GOVERNANCE／POLICY_WRAPPER…）＋實作登錄
    src/assets/reference/        Escrow／Swap／Mandate／Collateral／Loan／Receivable 參考實作（只用 ContractExecutor）
        │
L1  src/infra/sim/               SimLedgerAdapter（LedgerPort）：驗簽、五權角色、白名單、凍結、暫停、供給上限、冪等
    src/infra/canton/            Canton 外部 party 互動式提交（D-3）
```

規則由 `.dependency-cruiser.cjs` 在 CI 檢查（`npm run deps:check`）。換帳本只需新增一個 L1 adapter 並通過 `test/ports/ledgerPortContract.ts` 的認證測試，案例程式不需修改。

## 全域不變量

每次案例執行後計算：

```
各發行銀行、各幣別：存款代幣流通量 = 該行代幣專戶科目餘額
```

- 鑄造前先把活存轉入代幣專戶（`toTokenReserve`），贖回後轉回（`fromTokenReserve`）。
- 銀行出資（貸款、應收帳款融資）時，貸款資產與存款負債同時入代幣專戶（`lendToTokenReserve`）；還款時銷毀並沖回。
- 跨行付款：付款行銷毀、財金平台移轉兩行央行準備金、收款行鑄造自己的代幣。
- 換匯：交易室賣出新臺幣代幣、買入美元代幣，兩個幣別的代幣專戶同步調整。
- 對帳不一致時平台立即暫停（`PAUSED`），並寫入稽核告警。測試會驗證每個例外路徑結束時對帳仍一致。

## 案例一覽

| # | 案例 | 區塊 | 使用的合約 | 例外路徑（variant） |
|---|---|---|---|---|
| 01 | 客戶掌控的數位金融身分 | 零售 | 白名單合約（CredentialRegistry）、場景合約 | `deepfake`：活體比對分數過低，憑證不核發<br>`no-credential`：交易對手無憑證，場景合約拒絕 |
| 02 | 高價值購買 | 零售 | 價金圈存合約（Escrow） | `expired`：過戶訊息未於期限內到達，價金退還買方 |
| 03 | 代幣化土地登記 | 零售 | 產權代幣、同步交割合約（AtomicSwap DvP） | `seller-no-show`：賣方未存入產權代幣，逾期後價金退回買方 |
| 04 | 代幣化抵押貸款 | 零售 | 貸款合約（Loan） | `no-lien`：抵押權設定未完成，不撥款 |
| 05 | 零售支付 | 零售 | 支付合約、財金跨行介面（pacs.008） | `same-bank`：商家在同一銀行，略過 6–8<br>`fraud`：詐欺評分過高，付款攔阻 |
| 06 | 代理式商務 | 零售 | 授權額度合約（Mandate）、支付合約 | `overspend`：代理人第二筆超過授權總額度，合約拒絕 |
| 07 | 跨境支付與匯款 | 零售 | 交收合約（FX PvP）、海外分行入帳 | `sanctioned`：收款人命中制裁名單，送出前攔阻 |
| 08 | 即時存取活期帳戶 | 零售 | 代幣合約、白名單錢包 | `burst`：短時間大量轉出，異常偵測凍結憑證 |
| 09 | 演算法投資 | 零售 | 授權額度合約、交割合約（DvP）、基金代幣 | `unsuitable`：風險屬性不適合，配置不執行 |
| 10 | 數位貨幣發行 | 零售 | 代幣合約、鑄造訂單（雙人覆核＋簽章） | `self-approve`：建單者自行覆核，職能分離拒絕 |
| 11 | 可程式化投資 | 批發 | 投資規則合約、同步交割合約（DvP） | `below-floor`：可投資金額不足，規則不觸發 |
| 12 | 代幣化債務與股權資本市場 | 批發 | 發行與付息合約、同步交割合約（DvP） | `retail-investor`：非專業投資人認購，憑證資格不符拒絕 |
| 13 | 交易銀行 | 批發 | 授權額度合約、資金池合約 | `over-threshold`：調撥金額超過門檻，轉母公司人工覆核 |
| 14 | 代幣化外匯 | 批發 | 同步交收合約（PvP） | `out-of-band`：報價超出授權區間，代理人不下單 |
| 15 | 代幣化擔保品 | 批發 | 擔保合約（Collateral） | `default`：追繳未補足，擔保品處分撥付交易對手 |
| 16 | 更智慧的合約 | 批發 | 條件支付合約（Escrow） | `discrepancy`：單據不符，條件未齊備；逾期退還進口商 |
| 17 | 代幣化信貸與私募市場 | 批發 | 付款憑證（Receivable）、融資合約（Loan） | `double-financing`：同一憑證二次申請融資，合約拒絕 |

## API

| 方法與路徑 | 權限 | 說明 |
|---|---|---|
| `GET /api/scenarios` | `SCENARIO_VIEW`（經辦、覆核、稽核） | 案例目錄（步驟、合約、例外路徑）與最近 50 次執行 |
| `POST /api/scenarios/{id}/run` | `SCENARIO_RUN`（經辦、覆核） | 執行主流程，或帶 `{"variant":"…"}` 執行例外路徑；回傳逐步軌跡與對帳結果。只在 `DEMO_MODE=true` 開放 |
| `GET /api/scenarios/runs/{runId}` | `SCENARIO_VIEW` | 單次執行的完整軌跡與其帳本交易 |
| `GET /api/programmable` | `SCENARIO_VIEW` | 資產、錢包（餘額與憑證）、合約、財金訊息、對帳快照 |

拒絕不是 HTTP 錯誤：案例在某一步被規則擋下時，回應 `status: "REFUSED"`，並在最後一步記錄原因（例如 `SANCTIONS_HIT`、`MANDATE_REFUSED`、`DOUBLE_FINANCING`）。每次執行寫入兩筆稽核（`SCN_RUN_START`、`SCN_RUN_DONE`／`SCN_RUN_REFUSED`），平台動作也寫稽核（`SCN_MINT`、`SCN_REDEEM`、`SCN_INTERBANK`…），全部在同一條雜湊鏈上。

## 測試

`test/scenarios.test.ts`（48 個）與 `test/ports/`（介面契約、三道閘門、Canton 互動式提交、proto 對照）：

- 17 個主流程皆完成、每步成功、至少一筆帳本交易、對帳一致、稽核鏈可驗證。
- 每個例外路徑的預期結果（完成或拒絕）與拒絕代碼；例外結束後對帳仍一致。
- 同一平台連續執行兩輪 17 個案例，不互相干擾。
- 合約單元測試：條件支付只接受指定確認方、逾期才能退款；原子交割全有或全無；憑證不可轉讓、未列白名單不得收受；授權付款失敗時退回額度；跨行付款的銷毀、準備金移轉與鑄造；對帳不一致即暫停。
- HTTP：列表、執行、讀回軌跡、快照；稽核員可看不可執行。
- Saga ①：帳本明確拒絕（REJECTED）才沖回活存；結果不明不沖回（H-5）。
- 鑄造收據：T1m 金鑰簽章前三道閘門皆通過，核准人為 1000101／1000102，意圖帶合規決策雜湊。

## 替換點（正式版）

| 模擬元件 | 正式版 | 備註 |
|---|---|---|
| `SimLedgerAdapter` | EVM adapter（`contracts/DepositTokenV2.sol`：五權、白名單、凍結、暫停）或 Canton adapter（`src/infra/canton/interactiveSubmission.ts`） | 皆實作 `LedgerPort`，須通過契約測試 |
| `SimCoreBanking`（`CoreBankingPort`） | 行內核心帳務 ACL（圈存、專戶科目、入帳；ISO 20022 或 MQ） | 介面已以 ref 冪等 |
| `SimCompliance`（`CompliancePort`） | 行內 eKYC、反詐欺、AML／制裁名單、授信評分、AI 模型服務 | 決策帶規則包版本與決策雜湊 |
| `payDomestic` 財金訊息 | 財金公司跨行介面（pacs.008／pacs.009）與央行同資系統 | 目前在記憶體產生訊息並立即清算 |
| 平台狀態（記憶體） | PostgreSQL（見程式碼說明文件 G-02） | 與行內主流程同一個缺口 |
| `DevCustody`（`CustodyPort`） | HSM／MPC（T0／T0e／T1m／T1r／TC 用 HSM，T2／T3 用 MPC），自有交易解碼器 | 三道閘門邏輯不變 |

## 畫面

| 主流程（案例 16） | 例外路徑（案例 05 詐欺攔阻） |
|---|---|
| ![](screenshots/20-scenario-16.png) | ![](screenshots/21-scenario-05-fraud.png) |
