# 身分與 PAM 串接

系統本身**不存任何權限**。登入時依序：第一因子（AD 密碼或行員 IC 卡）→ 第二因子（OTP）→ 向 PAM 查詢員工 → 依 PAM 群組對應唯一角色 → 建立 Session。三個外部系統都是可插拔介面。

| 介面 | 檔案 | 示範實作 | 正式實作（待做） |
|---|---|---|---|
| `IdentityProvider` | `src/auth/directory.ts` | `DemoDirectory`：任何 7 位數員工代號 + 非空密碼通過 | LDAPS bind 至 AD，或驗證 IAP／OIDC JWT（AD FS／Entra 經 Workforce Identity Federation） |
| `OtpVerifier` | `src/auth/otp.ts` | `TotpVerifier`：RFC 6238，每位員工的種子由伺服器 `OTP_SEED` 衍生 | 行內 OTP／憑證服務 |
| `PamProvider` | `src/auth/pam.ts` | `MockPamProvider`：讀 `data/pam-directory.json` | `HttpPamProvider`（已提供骨架）或廠商 SDK |

`DEMO_MODE=false` 時，系統拒絕使用 `DemoDirectory` 與 `MockPamProvider` 啟動。

## PAM 回傳欄位

```ts
interface PamIdentity {
  empId: string;          // 7 位數員工代號
  name: string;
  unit: string;           // 單位
  title: string;          // 職稱
  status: "ACTIVE" | "DISABLED";
  statusLabel: string;    // 例：「在職」「停用（調職）」
  groups: string[];
}
```

## 群組 → 角色

群組前綴由 `PAM_GROUP_PREFIX` 設定（預設 `DEMOBANK-TWDTD`）。

| PAM 群組 | 系統角色 | 權限 |
|---|---|---|
| `<prefix>-TREASURY-MAKER` | 資金調度部 經辦 | 申請鑄造、調撥、轉帳、贖回；檢視託管 |
| `<prefix>-TREASURY-CHECKER` | 資金調度部 覆核主管 | 以第二因子核准／退回；檢視託管 |
| `<prefix>-AUDIT-READONLY` | 內稽內控 稽核員 | 檢視託管、查核與匯出稽核軌跡 |
| `<prefix>-SYSADMIN-PRIV` | 系統管理員 | JIT ≤ 2 小時，僅檢視系統設定；不可鑄造或核准 |

登入即拒絕：PAM 查無此人、帳號停用、無任何 TWD-TD 群組、同時具兩個以上 TWD-TD 角色（職能分離衝突）。所有拒絕寫入稽核軌跡。

## 接上廠商 PAM（HTTP）

```bash
PAM_PROVIDER=http
PAM_BASE_URL=https://pam.internal.example/api/v1   # 必須 https
PAM_IDENTITY_PATH=/identities/{empId}              # 預設值
PAM_TOKEN=...                                      # 由 Secret Manager 注入
PAM_GROUP_PREFIX=YOURBANK-TWDTD
```

預設欄位對應假設回傳 `employeeId`、`displayName`、`department`、`title`、`status`（`ACTIVE` 為在職）、`statusReason`、`groups[]`。取得廠商 API 規格後，在 `src/app.ts` 建立 `HttpPamProvider` 時傳入自訂 `map` 函式即可，不需改動角色邏輯。

## 待確認（簡報第 13 頁）

- PAM 廠商 API 規格、認證方式（mTLS／OAuth2 client credentials）、逾時與快取政策。
- 群組命名規則；是否有「代理人」或「臨時授權」群組。
- OTP 服務介面（推播、TOTP 或憑證簽章挑戰）。
