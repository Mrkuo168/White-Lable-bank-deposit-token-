# 支柱 K 金鑰與簽章：HSM（Dfns）與 MPC（Utila）串接

SA/SD v4 投影片 14–17，路線圖 R3。`CustodyPort` 介面不變；新增 `ProviderCustody`，三道閘門與 `DevCustody` 共用同一份程式（`src/pillars/custody/gates.ts`）。

## 分工

| 金鑰層級 | 用途 | 位置 | 供應商 | 演算法 |
|---|---|---|---|---|
| T0 / T0e / T1m / T1r / TC | 根金鑰、發行／贖回、緊急暫停、身分 | HSM | Dfns（HSM driver 接銀行 HSM：Thales Luna、Securosys Primus、IBM EP11、AWS CloudHSM） | Ed25519（Canton、Sim）／secp256k1（EVM） |
| T2 / T3 | 營運 2-of-3、客戶託管 | MPC | Utila（EVM secp256k1）；Ed25519／Canton 改走 Dfns MPC | secp256k1／Ed25519 |

路由表在 `DEFAULT_ROUTES`（`providerCustody.ts`），可依行內決議覆寫。`SOFTWARE` 金鑰一律拒絕。

## 簽章流程

1. L3 編排器呼叫 `sign()`；**銀行自己的三道閘門先跑**（核准證據、交易公證、金鑰政策）。任何一道不過，請求不會送到供應商。
2. 轉給金鑰所在的供應商：
   - **Dfns**：`POST /keys/{keyId}/signatures`，secp256k1 用 `kind: "Hash"`，Ed25519 用 `kind: "Message"`（Canton prepared-transaction hash、D-3）。每個寫入呼叫都帶 User Action Signature（`/auth/action/init` → 服務帳號憑證簽 clientData → `/auth/action` → `X-DFNS-USERACTION`）。Dfns 政策若需人工核准（Pending），輪詢至 Signed。
   - **Utila**：Utila 不簽任意雜湊，只簽結構化交易。把我們的未簽 EVM 交易拆成 `details.evmTransaction`，`publish: false`，`overrideParams` 釘住 nonce／gas／fee，送 `transactions:initiate`；Utila 金庫政策與 MPC 法定人數通過後輪詢至 `SIGNED`，取 65 bytes 簽章。服務帳號用 RS256 JWT（aud `https://api.utila.io/`）。
3. **簽後驗證**：`ProviderCustody` 用登記的公鑰，對「我們的」payload digest 驗證簽章。供應商若簽了別的東西（改了 nonce、換了 digest、換了金鑰）一律拒絕（`PROVIDER_SIGNATURE_MISMATCH`，P8 fail-closed）。
4. 收據記錄閘門結果、供應商名稱與供應商請求編號（Dfns `sig-…`／Utila `vaults/…/transactions/…`），供與供應商稽核紀錄對帳。

供應商自己的政策引擎是第二層，不取代銀行的三道閘門。

## Utila 公鑰綁定

Utila 錢包只提供地址。建立或綁定時，錢包對隨機挑戰做 personal-sign，從簽章還原公鑰並比對地址（proof of possession），再以 SPKI 形式交給 L1。

## EVM 閘門 2 解碼器

`evmDecoder.ts`：解析 EIP-2718 未簽交易，檢查 digest = keccak256(unsigned)、chainId、目標為該資產的 DepositTokenV2、calldata 為 `mint`／`burnFrom`／`transferWithIntent` 且 intentId、對象、金額與核准的意圖一致、不帶 ETH、轉帳的簽章金鑰控制 `leg.from`。合約治理呼叫暫不支援（拒簽）。intentId → bytes32 = UUID 16 bytes 左補零（R2 EVM adapter 須用同一規則）。

## 設定（環境變數，秘密放 Vault／K8s Secret）

`providerCustodyFromEnv()`（`remote/fromEnv.ts`）：

- Dfns：`DFNS_AUTH_TOKEN`、`DFNS_CRED_ID`、`DFNS_CRED_KEY_FILE`、`DFNS_BASE_URL`、`DFNS_HSM_KEY_EXTRAS`（JSON，租戶 HSM store 選擇）、`DFNS_MPC=1`
- Utila：`UTILA_VAULT_ID`、`UTILA_SA_EMAIL`、`UTILA_SA_KEY_FILE`、`UTILA_NETWORKS`（JSON chainId → `networks/…`）
- `CUSTODY_BINDINGS`（JSON keyRef → 供應商金鑰 ID）：正式金鑰在供應商主控台以金鑰儀式產生後綁定，不由程式產生。

組合根：`buildProgrammablePlatform({ custody: (g) => providerCustodyFromEnv(process.env, g) })`。預設仍為 `DevCustody`。

## 上線前需在沙箱確認

- Dfns：HSM store 選擇欄位（`DFNS_HSM_KEY_EXTRAS`）、Ed25519 `Message` 對 Canton hash 的行為、`externalId` 重送語意。
- Utila：`overrideParams` 欄位名稱（公開文件未列出；猜錯會在簽後驗證被拒，不會誤簽）、簽章欄位路徑、Besu／私有鏈網路是否支援（Utila 網路清單）。
- Canton 外部方簽章仍受 R3 Canton 解碼器限制（預設拒簽）。

測試：`test/ports/providerCustody.test.ts`，以程式內假 Dfns／Utila 伺服器驗證 user-action 流程、JWT、輪詢、拒絕、竄改與 nonce 置換。
