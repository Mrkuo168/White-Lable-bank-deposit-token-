# TWD-TD／tCAD 存款代幣智能合約安全檢查報告

- 檢查日期：2026-12-07
- 範圍：
  - `Mrkuo168/sample-tokenized-deposits-multichain` main @ `639184c`（PR #2 合併後）：`tokenized-cash/contracts/*.sol`、`tokenized-cash/daml/deposit-token`、Canton relayer 驗章、intake 冪等
  - `Mrkuo168/White-Lable-bank-deposit-token-` main @ `069b909`（PR #1 合併後）：`contracts/*.sol`、`daml/deposit-token`、`src/chains`、`src/domain/operations.ts`
- 兩個 repo 的三支 Solidity 合約內容相同；Daml 兩邊有差異（白牌版移除跨行轉帳與 Lock）。
- 已排除前次審查已修項目：supplyCap 擋贖回（multichain）、持有人自行解除銀行凍結、Canton CSI 未驗章（multichain）、CA→MX 重複轉帳。

## 一、結論

未發現可由外部任意第三方直接盜領的 Critical 漏洞；鏈上簽章驗證（EIP-712 domain、chainId、verifyingContract、low-s、instructionId 防重放）設計正確，且狀態先寫後呼叫（CEI），無實際重入風險。
主要風險集中在「**發行量＝存款負債**」這個不變量的保護：跨鏈重複鑄造、Canton 簽章者角色未分權、鏈上缺發行上限與暫停、管理金鑰集中，以及白牌版結算逾時誤解除圈存。以下 High 項目除 H-4（需營運配合）外均已在 PR 修補。

## 二、發現事項（依嚴重度）

| 編號 | 嚴重度 | Repo | 問題 | 影響 | 狀態 |
|---|---|---|---|---|---|
| H-1 | High | multichain | intake 以 `reference` 去重時，冪等鍵包含 chainId 與 asset，且 24 小時 TTL 到期即刪除 | 同一筆核心帳務入金參考可在 **Besu 與 Canton 各鑄一次**，或 24 小時後在同鏈再鑄一次，形成跨鏈雙重發行 | 已修：reference 鍵改為與鏈、資產、金額無關且永不過期；同鍵不同內容回 409 |
| H-2 | High | multichain | Canton relayer 驗章只檢查「是否為銀行金鑰」，未檢查意圖角色 | Besu 上 MX 金鑰只能贖回，但在 Canton 上 MX（贖回）金鑰可**鑄造**與轉帳，職能分離失效 | 已修：Canton 套用與 KeyRegistry 相同的角色遮罩（CA=鑄造＋轉帳、MX=贖回）；環境變數須寫明 `address:roleMask`，缺遮罩即拒絕 |
| H-2b | High | white-label | Canton 路徑（live 與模擬器）完全未驗證 CSI 簽章、到期與欄位（multichain 前次修補未移植） | 能呼叫 relayer 或竄改指令者，可只憑 relayer 的 actAs 權限移轉代幣 | 已修：新增 `src/chains/verify.ts`，送 Canton 前驗簽章者、角色、到期、instructionId、資產與雙方對應 |
| H-3 | High | 兩者 | Besu `SettlementConsumer` 無發行上限、無緊急暫停，任何資產地址皆可 | 單一 CA KMS 金鑰（或可呼叫 `kms:Sign` 的 Lambda）遭濫用時可**無上限鑄造**，且無法即時止血 | 已修：資產須先註冊並設 `assetSupplyCap`（僅限制鑄造、不擋贖回）；新增 `pause/unpause`；部署腳本自動註冊上限 |
| H-4 | High | 兩者 | KeyRegistry 與 SettlementConsumer 的 admin 為部署者 EOA（`DEPLOYER_KEY` 明文私鑰），可新增任意簽章者；`setAdmin` 一步移轉 | admin 私鑰外洩＝可自行授權簽章者後無上限鑄造；打錯地址即永久失去管理權 | 已修（後續 PR）：新增 `AdminTimelock`，admin 由多簽或 HSM 地址提案、等待至少 1 小時（預設 24 小時）才能執行，風控可取消；暫停與撤銷簽章者交給 guardian 即時執行；部署腳本未設 `ADMIN_PROPOSER` 即拒絕部署 |
| H-5 | High | white-label | `settle()` 遇到任何錯誤都解除圈存並標記 FAILED，即使帳本其實已執行（逾時、斷線） | 代幣已上鏈但圈存被釋放，**流通量＞存款負債**，同一筆準備金可再被圈存使用 | 已修：僅在帳本明確拒絕時才解除；不確定時保留圈存、狀態維持 SUBMITTED，由 watcher 確認或於 CSI 逾期後才解除 |
| M-1 | Medium | multichain | Daml `Holding_Freeze` 要求 `locker == owner`；持有人可先 `Holding_Lock` 給共謀方 | 法院／洗錢防制**凍結可被繞過**：銀行無法凍結，之後共謀方解鎖即可動用 | 已修：凍結可覆蓋持有人自設的鎖定；解凍後回到持有人 |
| M-2 | Medium | white-label | Daml `SupplyState_Adjust` 仍對贖回套用上限（multichain 已修的回歸）；`Account_TransferTo` 缺 regulator 一致性檢查 | 上限調降低於流通量時**無法贖回** | 已修，並補 Daml 測試 |
| M-3 | Medium | 兩者 | Daml 的 supplyCap 只是 issuer 自我約束：issuer 可另建 `IssuerConfig`／`SupplyState`（Daml 3 無 contract key，無唯一性），或直接建立 owner＝issuer 的 Holding | relayer 的 issuer actAs 權限遭濫用時，可繞過 supplyCap 發行未入帳代幣 | 已修（後續 PR）：新增 `riskControl` 第二簽署方，加在 IssuerConfig、SupplyState、Account、Holding、SettlementReceipt、AuditEvent；relayer 不持有其權限，無法直接建立 Holding、重設 SupplyState、調高上限或偽造收據 |
| M-4 | Medium | 兩者 | CSI 有效期無上限，`createdAt` 可為未來時間 | 外洩的已簽章指令可長期重放（雖受 executed 防重放，仍擴大濫用時窗） | 已修：鏈上與 Canton 驗章均限制有效期 ≤ 1 天、時鐘誤差 ≤ 5 分鐘 |
| M-5 | Medium | 兩者 | 合約不可升級，`Token.setMinter` 只能由 minter 呼叫而 Consumer 無對應函式 | 若需替換 SettlementConsumer（如換 KeyRegistry），必須重新發行 Token 並搬移餘額 | 未修（設計決策）：建議預先撰寫遷移 runbook，或加入受時間鎖保護的 minter 遷移函式 |
| L-1 | Low | 兩者 | `setForwarder` 未撤銷舊 forwarder 的 relayer 白名單 | 舊 forwarder 仍可呼叫 `settle()`（仍需有效簽章） | 已修 |
| L-2 | Low | 兩者 | `KeyRegistry.canSign` 未檢查 `isSigner`；新增簽章者事件未記錄角色 | 稽核追蹤不完整 | 已修：新增 `SignerRolesSet` 事件 |
| L-3 | Low | 兩者 | solc 0.8.20 + via-IR 有已知編譯器 bug（Slither `solc-version`） | 未觸發，但屬供應鏈風險 | 未修：建議釘選 ≥ 0.8.28 並重跑測試 |
| L-4 | Low | 兩者 | `Account_Credit` 不檢查收款方 KYC 是否仍有效；Account 無關戶 choice | KYC 撤銷後仍可被鑄入 | 未修，建議補檢查 |
| I-1 | Info | 兩者 | BURN 可由簽章者扣任意地址，無持有人同意 | 銀行受控帳本的設計，需在條款與內控載明 | 設計說明 |
| I-2 | Info | 兩者 | Slither `reentrancy-events`：事件在外部呼叫後發出 | executed 已先寫入且資產須註冊，無實際重入 | 不需修 |

## 三、重點檢查項目結論

| 面向 | 結論 |
|---|---|
| 權限與角色 | Besu 角色遮罩正確；Canton 先前缺角色檢查（H-2、H-2b 已修）；admin 金鑰集中（H-4） |
| 鑄造／銷毀不變量 | 單鏈正確；跨鏈去重（H-1）、鏈上上限（H-3）、結算逾時（H-5）已修；Daml 上限由風控共同簽署（M-3 已修） |
| 簽章重放、nonce、到期、EIP-712 | domain 含 chainId 與 verifyingContract，Besu／Canton 使用不同 chainId；low-s 檢查；instructionId 綁定全部欄位；有效期已加上限（M-4） |
| 重入 | CEI 正確，無風險 |
| 升級與管理金鑰 | admin 改由多簽／HSM＋時間鎖（H-4 已修）；合約仍不可升級（M-5） |
| 暫停／凍結 | Besu 新增 pause；Daml 凍結繞過已修（M-1） |
| Daml 授權 | signatory／observer／controller 設計正確：issuer 無法單獨動用客戶 Holding、持有人無法解除凍結；relayer 無法繞過上限（M-3 已修） |
| 跨鏈雙花 | 同一入金參考跨鏈只可使用一次（H-1）；白牌版以全域不變量（兩鏈流通量＝存款負債）對帳並自動暫停受理 |

## 四、工具執行情形

| 工具 | 結果 |
|---|---|
| Slither 0.11.6 | 本機執行（solc 0.8.20，via-IR）：0 High／0 Medium，7 項 Low／Info（見 I-2、L-3）。已加入兩個 repo 的 CI，Medium 以上即失敗 |
| forge test | 本環境網路政策無法下載 Foundry，改由 CI 執行；multichain 原本 CI 沒有 Solidity job，已新增。新增 8 個測試：上限、贖回不受上限影響、未註冊資產、暫停、長效簽章、forwarder 撤銷、兩段式 admin、移除簽章者 |
| Mythril | 未執行：需原生 solc 與 z3，本環境無法下載。建議在本機或 CI 補跑 |
| Daml build／test | 本環境無法下載 dpm，由 CI 執行；新增凍結覆蓋鎖定、贖回不受上限影響兩個測試 |
| TypeScript | multichain jest 54／54 通過；white-label vitest 56／56 通過（新增簽章、角色、逾時圈存測試） |

## 五、後續設計變更（H-4、M-3）上線注意事項

- **Besu**：部署 `AdminTimelock(proposer, canceller, delay)`，proposer 為多簽（例如 Safe）或 HSM 內雙人控管的金鑰，canceller 為風控，delay 預設 86400 秒（multichain repo 的部署腳本已自動化這些步驟）。之後新增簽章者、調整上限、變更 relayer、解除暫停，都要先 `schedule`，等待期滿再 `execute`。暫停與撤銷簽章者由 guardian 即時執行。
- **已部署的合約**：由現任 admin 先呼叫 `setGuardian`，再 `setAdmin(timelock)`，最後任何人呼叫 `timelock.acceptAdminOf(合約地址)` 完成移交。
- **Canton**：配置一個 `RiskControl` party，**不可**授予 relayer 的 Ledger API 使用者。建立 IssuerConfig、SupplyState、開戶提案，以及調整上限，都需要 issuer 和 riskControl 共同提交。正式環境建議把它放在風控自己的 participant 或使用者底下。
- **資料相容性**：Daml 模板新增欄位，屬於不相容的升級。既有帳本須重新部署 DAR 並遷移合約；PoC 環境直接重建即可。
