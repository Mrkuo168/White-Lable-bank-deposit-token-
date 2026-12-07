# 系統架構

## 分層

```
使用者層   行員（經辦／覆核／稽核／系統管理）
            │ AD/IC 卡 + OTP
應用層     web/（繁中、RWD）── src/server.ts（REST API、安全標頭、CSRF、Session）
            │
控制平面   src/auth/       登入流程、PAM 角色對應、職能分離、JIT
           src/domain/     Maker/Checker 狀態機、預檢、核心系統圈存、全域不變量
           src/audit/      雜湊鏈稽核軌跡、CSV 匯出
            │ CSI v2（CSI + chain 欄位），一把銀行金鑰簽 EIP-712
路由       src/chains/router.ts  Chain Router 依 chain 分流
            │
執行層     BESU   ── sim/besuSim.ts（模擬）／besu/adapter.ts（實鏈：SettlementConsumer.settle）
           CANTON ── sim/cantonSim.ts（模擬）／canton/adapter.ts（實鏈：JSON Ledger API v2 → Daml DepositToken）
```

新增第三條鏈 = 實作 `ChainAdapter`（`src/chains/types.ts`）與 `ChainProfile`，於 `src/app.ts` 註冊。

## 一筆申請的生命週期

| 狀態 | 意義 | 寫入稽核 |
|---|---|---|
| `PENDING_APPROVAL` | 經辦送出，預檢通過 | `REQUEST_*` |
| `REJECTED`／`CANCELLED` | 覆核退回／經辦撤回 | `REJECT`／`REQUEST_CANCEL` |
| `FUNDED` | 覆核以第二因子核准；鑄造時核心系統圈存；CSI 已簽章 | `APPROVE`、`CSI_SIGNED` |
| `SUBMITTED` | 已送 Chain Router（Besu tx hash／Canton updateId） | `CHAIN_SUBMIT` |
| `SETTLED` | 帳本確認（Besu `executed(id)`／Canton `SettlementReceipt`）；鑄造確認圈存、贖回入帳；執行全域不變量 | `SETTLED`、必要時 `INVARIANT_CHECK` |
| `FAILED` | 帳本拒絕或逾時；鑄造時解除圈存（補償） | `SETTLEMENT` |

| 作業 | CSI intent | Besu | Canton choice | 錢包規則 |
|---|---|---|---|---|
| 鑄造 | `MINT_ONLY` | `Token.mint` | `Account_Credit`（actAs issuer） | 只能入總行託管錢包 |
| 總行→分行調撥 | `BURN_AND_MINT` | burn + mint | `Account_TransferTo`（actAs 雙方） | 總行 → 分行 |
| 錢包間轉帳 | `BURN_AND_MINT` | burn + mint | `Account_TransferTo` | 分行 → 分行／總行 |
| 贖回 | `BURN_ONLY` | `Token.burn` | `Account_Debit`（actAs owner） | 任一錢包 |

## 已決定事項（簡報第 12 頁）

- 銀行間**私有**同步器（非 Global Synchronizer）。
- 同一張存款代幣在兩鏈**雙重發行**；不做跨鏈 DvP，兩鏈之間不互轉。
- 銀行 party 由**本行節點代管**（node-hosted）；Relayer 的 Ledger API user 具 actAs，CSI 簽章保留為鏈下授權與稽核證據。

## 全域不變量

`Besu 流通量 + Canton 流通量 = 核心系統代幣化存款負債`，每次結算後與每次讀取總覽時驗證；不符即寫入 `ALERT`、暫停受理新申請。

## 預檢（申請時與核准時各跑一次）

PAM 角色權限、系統未暫停、金額為正整數且不超過單筆上限、錢包路徑符合作業規則、收款錢包在白名單、轉出錢包可用餘額（扣除待覆核中轉出）、該鏈流通上限（含待覆核鑄造）、核心準備帳戶足額。

## 來源

- 控制平面與 Besu 合約衍生自 [aws-samples/sample-tokenized-deposits](https://github.com/aws-samples/sample-tokenized-deposits)（MIT-0）。
- Canton adapter、Ledger API client、Daml DepositToken 移植自 multichain fork 第 1–2 階段（Chain Adapter、Canton relayer）。
