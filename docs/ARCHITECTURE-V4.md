# SA/SD v4 四層＋三支柱：程式對照

本文件對照《TWD-TD 系統架構設計說明 SA/SD v4（GL1 × PwC 四層架構）》與本 repo 的程式。v4 為定稿（D-14）。

## 層與支柱

| SA/SD v4 | 目錄 | 介面（`src/ports/`） | 參考實作 |
|---|---|---|---|
| L1 基礎設施 | `src/infra/`（新）、`src/chains/`（舊主流程） | `LedgerPort`（slide 11） | `SimLedgerAdapter`、`CantonExternalAdapter`（D-3） |
| L2 資產與合約 | `src/assets/`、`contracts/`、`daml/` | `ContractSpec`、`ContractExecutor`（slide 23） | `specs.ts` 目錄、`reference/contracts.ts`、`DepositTokenV2.sol`（D-4） |
| L3 營運平台 | `src/platform/`、`src/domain/`、`src/batch/`、`src/notify/`、`src/security/` | `LedgerIntent`（CSI v2，slide 20） | `IntentOrchestrator`、`ProgrammablePlatform`、`LedgerView` |
| L4 應用與通路 | `src/apps/`、`src/api/`、`src/auth/`、`src/server.ts`、`web/` | `ApprovalProvider` | `scenarios.ts`（17 案例）、`DemoApprovals` |
| 支柱 A 帳務 | `src/pillars/core-banking/` | `CoreBankingPort` | `SimCoreBanking` |
| 支柱 C 合規與身分 | `src/pillars/compliance/` | `CompliancePort` | `SimCompliance`（規則包 `twdtd-rules@1.1.0`，決策雜湊） |
| 支柱 K 金鑰與簽章 | `src/pillars/custody/` | `CustodyPort`（slides 14–17） | `DevCustody`（三道閘門）、`decoders.ts` |

組裝點：`src/compose.ts`（v4 平台）與 `src/app.ts`（整體）是唯二可以匯入所有層的模組。

## 原則如何落在程式

| 原則 | 程式 |
|---|---|
| P1 依賴只向下；支柱只給 L3 呼叫；只有協調器同時持有帳本與金鑰 | `.dependency-cruiser.cjs`，CI `npm run deps:check`；`ProgrammablePlatform` 只拿到 `OrchestratorPorts` 並交給協調器 |
| P3 prepare → sign → submit | `IntentOrchestrator.execute`：篩檢 → `ledger.prepare` → `approvals.collect` → `custody.sign`（每把 signerKeyRef）→ `ledger.submit` → `ledger.track` |
| P4 核准綁定簽章 | 核准是對 `intentHash` 的裝置簽章（閘門 1）；`DevCustody` 用自己的解碼器比對 payload 與核准的意圖（閘門 2）；金鑰政策（閘門 3） |
| P7 能力宣告 | `LedgerDescriptor.capabilities`；意圖的 `requiredCapabilities` 不足即 `CAPABILITY_MISSING` |
| P8 失敗即關閉 | L1 回傳正規化的 `RejectReason`；Canton 解碼器未設定信任時拒簽；結果不明不沖回（H-5） |

## 五權與金鑰分層

| 權限 | 金鑰 | Sim adapter | `DepositTokenV2.sol` |
|---|---|---|---|
| MINTER | T1m（各發行行） | 鑄造需 MINTER 簽章 | `mint`：`only(minter)` |
| BURNER | T1r | 銷毀需 BURNER 簽章 | `burnFrom`：`only(burner)` |
| FREEZER | TC（合規） | IDENTITY 呼叫（白名單、凍結） | `setAllowed`／`setFrozen` |
| PAUSER | T0e（值班） | GOVERNANCE `pause` | `pause`（立即） |
| UPGRADER／admin | T0（經 AdminTimelock） | GOVERNANCE `unpause` | `unpause`、`setSupplyCap`、`clawback`、`setRole` |
| 手續費 | T2（營運） | 系統帳戶控制鍵 | 無任何權限，只付 gas |
| 客戶錢包 | T3（託管 MPC） | 一般帳戶控制鍵 | `transfer` |

D-4：新路徑沒有 EIP-712 驗章與 relayer。舊的 `Token.sol`＋`SettlementConsumer.sol`＋`src/chains/`（CSI EIP-712）仍服務舊主流程，於 R2 移除。

## D-3：Canton 外部 party

`src/infra/canton/interactiveSubmission.ts`：

1. `POST /v2/interactive-submission/prepare`（`actAs` 為外部 party，例如發行行 `issuer::<fingerprint>`）取回 `preparedTransaction` 與 `preparedTransactionHash`。
2. `UnsignedPayload.digests` 為該雜湊；金鑰支柱以該 party 自己的 Ed25519 金鑰簽章（T1m／T1r）。
3. `POST /v2/interactive-submission/execute`，`partySignatures` 用 `SIGNATURE_FORMAT_CONCAT`、`SIGNING_ALGORITHM_SPEC_ED25519`，`signedBy` 為 party 的 fingerprint。
4. 以 `SettlementReceipt` 判定終局與冪等。

參與者節點的 Ledger API 使用者不再需要發行行的 actAs 權限。限制：閘門 2 的 Canton 解碼器還不會自行重算 prepared-transaction 雜湊（R3 金鑰支柱），預設拒簽；只有明確設定信任準備節點時才簽。ATOMIC 與 CONTRACT_CALL 尚未支援（Daml Escrow／Swap 樣板為 PLANNED）。

## 介面定義與認證測試

- `proto/twdtd/v1/*.proto`：五個介面的語言中立定義（給 Java 版與外部 adapter），`test/ports/proto.test.ts` 檢查每個 rpc 都有參考實作、`LedgerIntent` 欄位一致且沒有 chainId／EIP-712 欄位。
- `test/ports/ledgerPortContract.ts`：任何 L1 adapter 都要通過的認證測試（能力宣告、冪等、驗簽、竄改偵測、白名單、凍結、暫停、供給上限、全有或全無、事件重播）。

## 已知差距（依賴規則基準線）

`.dependency-cruiser-known-violations.json` 凍結了舊主流程的 13 項違規（`src/domain/operations.ts` 直接匯入 `src/chains/*` 與 `src/auth/*`，以及兩個循環依賴）。CI 只擋新增的違規；舊主流程改走協調器後，重新產生基準線（`npm run deps:baseline`）。

## 路線圖進度（SA/SD v4 第 30 頁）

| 階段 | v4 內容 | 本 PR 完成 | 尚未完成 |
|---|---|---|---|
| R1 介面先行 | LedgerPort、CustodyPort、CSI v2（TypeScript＋protobuf）；依賴規則 CI | 全部，另加 ContractSpec、CoreBankingPort、CompliancePort 與契約測試 | — |
| R2 L1 收斂 | ChainAdapter 與 ProgrammableLedger 合併；Sim／Canton／EVM 實作 prepare/submit/track；FinalityEvent | ProgrammableLedger 併入 LedgerPort；Sim 與 Canton（D-3）實作；Adapter 認證測試集 v1 | EVM adapter（對接 `DepositTokenV2`）；舊 ChainAdapter 與主流程移除 |
| R3 金鑰支柱 | Custody Gateway＋閘門 1–3；DevCustody → SoftHSM → 實體 HSM；MPC 選型 | DevCustody 三道閘門、金鑰分級 T0～T3、Sim 解碼器；ProviderCustody：Dfns（HSM／MPC）＋Utila（MPC）、EVM 解碼器、簽後驗證（docs/CUSTODY-PROVIDERS.md） | Canton 雜湊重算解碼器、供應商沙箱驗證、SoftHSM 測試環境 |
| R4 L3 協調器 | 意圖協調器、Outbox、PostgreSQL、規則包版本化＋decisionHash | 協調器、規則包＋決策雜湊、17 案例改走 Port 並全數通過 | Outbox、PostgreSQL、舊主流程改走協調器 |
| R5 L4 核准 | FIDO2 核准簽 intentHash；授權樹 N-of-M | 示範用裝置金鑰對 intentHash 簽章（`DemoApprovals`） | 真正的 WebAuthn、企業授權樹 |
| R6 Solana 試點 | Solana Adapter（devnet） | — | 全部 |

舊主流程（`src/domain/operations.ts` 與 `src/chains/`，含 CSI EIP-712 與 relayer）於 R2／R4 改走協調器後移除，依賴規則基準線同時清空。依 D-9～D-12 的項目（以太坊 L2 終局門檻、財金範本、金鑰交付選項）不在本 PR。
