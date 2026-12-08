# 系統間 API 與通知回傳（R-14、R-15）

## 1. API 文件

- 規格：OpenAPI 3.1，檔案 [`docs/openapi.json`](openapi.json)。服務執行中也可由 `GET /api/v1/openapi.json` 取得（不需 token，內容不含任何資料或設定）。
- 來源：`src/api/openapi.ts`。修改 API 後執行 `npm run openapi` 重新產生；CI 以 `npm run openapi -- --check` 確認檔案與程式一致。
- 測試（`test/webhooks-openapi.test.ts`）確認：每個 `/api/v1` 路由都有文件、每個通知事件都有文件、所有 `$ref` 都可解析。
- 可匯入 API Gateway（Apigee、Kong、Azure APIM）、Postman 或 Swagger UI 檢視。

| 方法與路徑 | scope | 用途 |
|---|---|---|
| `GET /api/v1/requests` | `twdtd.requests.read` | 交易查詢（status、from、to、limit） |
| `GET /api/v1/requests/{id}` | `twdtd.requests.read` | 單筆查詢，含已封存資料 |
| `GET /api/v1/reconciliation` | `twdtd.ledger.read` | 即時對帳 |
| `POST /api/v1/batch/{job}/run` | `twdtd.batch.run` | 企業排程觸發批次 |
| `GET /api/v1/webhooks` | `twdtd.webhooks.manage` | 訂閱清單（不含密鑰）與通知紀錄 |
| `POST /api/v1/webhooks/deliveries/{id}/redeliver` | `twdtd.webhooks.manage` | 手動重送 |

認證、mTLS 綁定與限流見 [`BANK-REQUIREMENTS.md`](BANK-REQUIREMENTS.md) 第 1 節。

## 2. 通知回傳（Webhook）

### 事件

| 事件 | 觸發 |
|---|---|
| `request.created` | 經辦送出申請 |
| `request.approved` | 覆核核准（已驗證 OTP） |
| `request.rejected` | 覆核退回 |
| `request.cancelled` | 經辦取消 |
| `request.settled` | 帳本確認結算 |
| `request.failed` | 結算失敗（已解除圈存） |
| `system.intake_paused` | Kill switch 啟動，或供給與負債不一致 |
| `system.intake_resumed` | Kill switch 解除 |
| `batch.completed`、`batch.failed` | 批次作業完成／失敗 |

### 內容

```json
{
  "id": "evt_5fb4189fbacc419443aabe6ce5c03405",
  "type": "request.settled",
  "createdAt": "2026-12-08T02:15:04.120Z",
  "data": { "requestId": "REQ-000123", "chain": "CANTON", "amount": 2000000, "chainRef": "1220…", "result": "SUCCESS", "actor": "SYSTEM", "detail": "鑄造 → HQ 已結算" },
  "audit": { "seq": 4812, "hash": "9c1e…（64 位十六進位）" }
}
```

- 每則通知對應一筆稽核紀錄（`audit.seq`、`audit.hash`），可與稽核軌跡核對。
- 內容精簡：不含行員姓名、IP、變更前後內容。接收端需要完整資料時以 `GET /api/v1/requests/{id}` 查詢。

### 簽章與驗證

採 [Standard Webhooks](https://www.standardwebhooks.com) 格式：

| 標頭 | 內容 |
|---|---|
| `webhook-id` | 事件編號，重送時不變，接收端用來去重 |
| `webhook-timestamp` | Unix 秒 |
| `webhook-signature` | `v1,` + Base64(HMAC-SHA256(密鑰, `id.timestamp.body`)) |

接收端驗證範例（Node.js）：

```js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, headers, rawBody) {
  const id = headers["webhook-id"], ts = Number(headers["webhook-timestamp"]);
  if (!id || Math.abs(Date.now() / 1000 - ts) > 300) return false; // 5 分鐘
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = Buffer.from("v1," + createHmac("sha256", key).update(`${id}.${ts}.${rawBody}`).digest("base64"));
  return String(headers["webhook-signature"]).split(" ").some((s) => {
    const b = Buffer.from(s);
    return b.length === expected.length && timingSafeEqual(b, expected);
  });
}
```

Java 端可使用 Standard Webhooks 官方程式庫。

### 傳送與重送

- 接收端須在 5 秒內回 2xx；其他狀態碼、逾時、轉址（3xx）都視為失敗。
- 重送間隔：5 秒、30 秒、2 分、10 分、30 分、2 小時、6 小時。仍失敗則標記 `DEAD`，並寫入稽核告警（`WEBHOOK_DELIVERY` ALERT）。
- 手動重送：`POST /api/v1/webhooks/deliveries/{id}/redeliver`，事件編號不變，寫入稽核（`WEBHOOK_REDELIVER`）。
- 同一事件可能送達多次（至少一次），接收端須以 `webhook-id` 去重。順序不保證，以 `audit.seq` 排序。

### 設定

| 環境變數 | 說明 |
|---|---|
| `WEBHOOK_SUBSCRIPTIONS_FILE` | 訂閱檔（JSON 陣列）。未設定則不送通知 |
| `WEBHOOK_ALLOWED_HOSTS` | 允許的接收端主機（逗號分隔）。訂閱 URL 主機不在清單內，服務拒絕啟動 |
| `WEBHOOK_TIMEOUT_MS` | 預設 5000 |
| `WEBHOOK_ALLOW_HTTP_LOOPBACK` | 只在 `DEMO_MODE=true` 時有效，允許 `http://127.0.0.1` 測試接收端 |

訂閱檔範例（含密鑰，放 K8s Secret `twdtd-webhooks`，不放 Git）：

```json
[
  { "id": "erp", "url": "https://erp-gw.bank.internal/hooks/twdtd", "secret": "whsec_<base64 32 bytes>", "events": ["request.settled", "request.failed"] },
  { "id": "siem", "url": "https://siem.bank.internal/hooks/twdtd", "secret": "whsec_<base64 32 bytes>", "events": ["system.intake_paused", "batch.failed"] }
]
```

密鑰產生：`echo "whsec_$(openssl rand -base64 32)"`。

### SSRF 與網路控制

- 訂閱只能由掛載檔設定，API 不能新增或修改訂閱。
- 只允許 https，主機須在白名單，URL 不得含帳密，不跟隨轉址。
- `deploy/rke2/overlays/live/egress.yaml` 以 NetworkPolicy 限制對外目的地。

### 已知限制（正式版處理）

- 通知佇列在記憶體中，程序重啟會遺失未送出的通知。正式版改用 PostgreSQL outbox（與交易同一筆 DB 交易寫入），與 ADR-11 一致。
- 目前單一程序傳送；多副本時由 outbox 搭配 `SELECT … FOR UPDATE SKIP LOCKED` 分配。
