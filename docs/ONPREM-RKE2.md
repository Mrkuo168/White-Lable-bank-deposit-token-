# 地端部署手冊（RKE2）

> 適用：示範銀行 Demo Bank TWD-TD 控制台。路線為「先在 GCP 試部署（[GCP 部署手冊](GCP-DEPLOYMENT.md)），驗證後拉回行內地端 RKE2」。
> 本手冊的清單在 `deploy/rke2/`，以 Kustomize 組成，`kubectl kustomize` 可直接產出 YAML，CI 每次都會驗證。

## 1. 部署形態

| 項目 | Demo overlay（`overlays/demo`） | Live overlay（`overlays/live`） |
|---|---|---|
| 用途 | 行內展示、UAT 前的功能驗證 | Phase 2：串接真實 Canton／Besu 與 PAM |
| 鏈 | Besu、Canton 皆為模擬器（記憶體內） | Canton JSON Ledger API v2、Besu JSON-RPC |
| 身分 | DemoDirectory + TOTP | 仍為 DEMO_MODE，需先接 AD／OIDC（第 5 節） |
| PAM | Mock | `PAM_PROVIDER=http`，廠商 PAM API |
| 簽章金鑰 | Secret 內的 demo 金鑰 | HSM（第 6 節）；Secret 只放過渡用 |
| 副本數 | 1（狀態在記憶體） | 1，直到第 7 節的 PostgreSQL 移植完成 |

> 與 GCP 相同的限制：目前所有狀態都在記憶體，**只能跑 1 個副本**，`strategy: Recreate` 確保滾動更新時不會同時存在兩個 Pod。

## 2. 前置條件

| 元件 | 版本／設定 | 說明 |
|---|---|---|
| RKE2 | v1.34 以上（CIS profile） | `profile: cis` 會套用 PSA restricted 與 kubelet 加固 |
| Ingress | RKE2 內建 Traefik（v1.36 起預設） | 舊版叢集若仍為 ingress-nginx，把 `ingressClassName` 改成 `nginx` |
| CNI | Canal 或 Cilium | 必須支援 NetworkPolicy |
| 映像倉庫 | Harbor（`harbor.bank.internal`） | 啟用弱點掃描與「阻擋高風險映像」 |
| 憑證 | 行內 CA 簽發的 TLS 憑證 | 存成 `twdtd-console-tls`（第 4 節） |
| 機密 | HashiCorp Vault + External Secrets Operator | 示範環境可先用手動 Secret |
| DNS | `twdtd-demo.bank.internal`、`twdtd.bank.internal` | 指到 Traefik 的 VIP（kube-vip 或 F5） |

RKE2 server 設定範例（`/etc/rancher/rke2/config.yaml`）：

```yaml
profile: cis
write-kubeconfig-mode: "0600"
tls-san: [rke2-api.bank.internal]
secrets-encryption: true
system-default-registry: harbor.bank.internal   # 離線環境
```

## 3. 映像：建置、掃描、進入離線環境

1. 在有網路的建置區或 CI 建置：`docker build -t harbor.bank.internal/twdtd/console:0.1.0 .`
   （Dockerfile 為 `node:22-bookworm-slim` 建置 → `distroless/nodejs22-debian13:nonroot` 執行，非 root、無 shell。）
2. 掃描：CI 已跑 Trivy（HIGH/CRITICAL 失敗）；推進 Harbor 後再由 Harbor 掃一次。
3. 離線搬運：`docker save … | gzip > twdtd-console-0.1.0.tar.gz`，經行內檔案交換流程送入，`docker load` 後推 Harbor。
4. 以 digest 固定版本：正式環境把 overlay 的 `newTag` 改成 `digest: sha256:…`，避免標籤被覆寫。
5. RKE2 本身的離線安裝映像（`rke2-images.linux-amd64.tar.zst`）請依 RKE2 air-gap 文件放到 `/var/lib/rancher/rke2/agent/images/`。

## 4. 部署步驟（Demo overlay）

```bash
# 0) 先產出並檢查 YAML（不套用）
kubectl kustomize deploy/rke2/overlays/demo | less

# 1) 命名空間（含 PSA restricted 標籤）
kubectl apply -f deploy/rke2/base/namespace.yaml

# 2) 機密（示範環境；正式請用第 6 節的 Vault / HSM）
kubectl -n twdtd create secret generic twdtd-console \
  --from-literal=OTP_SEED="$(openssl rand -hex 32)" \
  --from-literal=BANK_SIGNER_KEY="0x$(openssl rand -hex 32)"
kubectl -n twdtd create secret tls twdtd-console-tls \
  --cert=twdtd-demo.bank.internal.crt --key=twdtd-demo.bank.internal.key

# 3) 套用
kubectl apply -k deploy/rke2/overlays/demo
kubectl -n twdtd rollout status deploy/twdtd-console

# 4) 驗證
kubectl -n twdtd get pods,svc,ingress
curl -sk https://twdtd-demo.bank.internal/api/health
```

展示帳號與 OTP 說明見 README；OTP 種子以 `OTP_SEED` 為準，需同步到展示用的驗證器 App。

### 清單內容

| 檔案 | 重點 |
|---|---|
| `namespace.yaml` | `pod-security.kubernetes.io/enforce: restricted` |
| `serviceaccount.yaml` | `automountServiceAccountToken: false` |
| `configmap.yaml` | `DEMO_MODE`、`COOKIE_SECURE=true`、`TRUST_PROXY_HOPS=1`、鏈模式 |
| `deployment.yaml` | 1 副本、Recreate、UID 65532、唯讀根檔案系統、drop ALL、seccomp RuntimeDefault、`/api/health` 探針 |
| `service.yaml` / `ingress.yaml` | ClusterIP 80 → 8080；Traefik TLS |
| `networkpolicy.yaml` | 預設全拒；只允許 `kube-system`（Traefik）進 8080、DNS 出站 |
| `overlays/live/egress.yaml` | 額外開放到 `twdtd-ledger`（7575/8545）與 PAM 網段 443 |

`TRUST_PROXY_HOPS=1` 代表只信任 Traefik 這一層的 `X-Forwarded-For`。如果前面還有 F5／WAF 再加一層，改成 2，否則速率限制與登入鎖定會以錯誤的 IP 計算。

## 5. 身分：AD／IC 卡、OTP、PAM

| 層 | 示範版 | 地端正式版 |
|---|---|---|
| 第一因子 | 員工編號 + 模擬 AD／IC 卡 | AD（LDAPS 636）或 ADFS／Keycloak OIDC；IC 卡由 ADFS 憑證驗證 |
| 第二因子 | TOTP（RFC 6238） | 行內 OTP 平台或 ADFS MFA |
| 身分與群組 | `MockPamProvider` | `HttpPamProvider`：`PAM_BASE_URL` + `PAM_TOKEN`，回員編、狀態、群組 |
| 角色對應 | `DEMOBANK-TWDTD-*` 前綴 | 改 `PAM_GROUP_PREFIX` 為行內群組命名 |

`DEMO_MODE=false` 時伺服器會**拒絕啟動**，直到實作並註冊真正的 `IdentityProvider`。這是刻意的防呆，避免示範登入流程被帶進正式環境。介面與欄位見 [PAM-INTEGRATION.md](PAM-INTEGRATION.md)。

## 6. 金鑰：HSM

示範版的 `BANK_SIGNER_KEY`（secp256k1）放在 Secret 裡，**只適用展示**。正式版：

1. 金鑰在行內 HSM（Thales Luna、Entrust nShield、Utimaco 等）產生，不可匯出，曲線 secp256k1。
2. 實作 `src/chains/signer.ts` 的 `InstructionSigner` 介面（取代 `LocalKeySigner`）：對 EIP-712 digest 呼叫 HSM（PKCS#11 或 KMIP），回傳 r/s/v；與 GCP Cloud KMS 版共用同一介面。
3. PKCS#11 函式庫無法放進 distroless 映像時，改為 sidecar 簽章服務（mTLS、只接受 digest、限本 Pod 呼叫）。
4. 同一把銀行金鑰同時簽 Besu 與 Canton 的 CSI；Canton 端由節點託管的 party 驗證 CSI 簽章（見 ARCHITECTURE.md）。
5. Besu relayer 金鑰（`BESU_RELAYER_KEY`）只付 gas、無簽發權限，可先放 Vault，之後同樣移入 HSM。

Vault + External Secrets 範例：

```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata: { name: twdtd-console, namespace: twdtd }
spec:
  refreshInterval: 1h
  secretStoreRef: { kind: ClusterSecretStore, name: vault-bank }
  target: { name: twdtd-console }
  dataFrom:
    - extract: { key: kv/twdtd/console }
```

## 7. 帳本節點與持久化（Live overlay）

| 元件 | 建議位置 | 備註 |
|---|---|---|
| Canton participant + 私有 synchronizer | 命名空間 `twdtd-ledger`（或獨立 VM） | 銀行間私有 synchronizer；party 為節點託管（node-hosted）；participant 後端用 PostgreSQL |
| Besu（QBFT，≥4 validators） | `twdtd-ledger` 的 StatefulSet 或 VM | 只開 RPC 給控制台；P2P 走行內網段 |
| Ledger ID 對照 | ConfigMap `twdtd-ledger-ids` | `parties.json`（錢包 → Canton party）、`wallets-besu.json`（錢包 → 地址） |
| 控制台狀態 | 目前在記憶體 | 正式前需把營運狀態與稽核軌跡改存 PostgreSQL（行內 HA），才能多副本、重啟不遺失 |

建立 Ledger ID 對照：

```bash
kubectl -n twdtd create configmap twdtd-ledger-ids \
  --from-file=parties.json=canton-localnet/parties.json \
  --from-file=wallets-besu.json=./wallets-besu.json
```

再把 `overlays/live/kustomization.yaml` 中的合約地址（`0x000…`）與 URL 換成實際值後 `kubectl apply -k deploy/rke2/overlays/live`。

## 8. 維運

| 項目 | 作法 |
|---|---|
| 日誌 | stdout JSON → RKE2 節點的 Fluent Bit → 行內 SIEM |
| 稽核軌跡 | 雜湊鏈 CSV 每日匯出至 WORM 儲存；PostgreSQL 化後改為資料庫備份 + 雜湊比對 |
| 備份 | etcd 快照（`rke2 etcd-snapshot`，RKE2 預設每 12 小時）、Velero 備份命名空間 |
| 監控 | `/api/health` 探針；供應量不變式（Besu + Canton = 核心負債）失衡時控制台會告警並暫停受理 |
| 更新 | 新映像推 Harbor → 改 overlay tag/digest → `kubectl apply -k`；Recreate 會有數秒中斷 |
| 災備 | 依地端規格 v0.2：正式與 DR 皆地端、測試在 GCP；DR 叢集套同一 overlay，帳本以各自的複寫機制同步 |

## 9. 上線前檢查表

- [ ] `kubectl kustomize` 產出無誤，Harbor 掃描無 HIGH/CRITICAL
- [ ] Secret 來自 Vault，Git 中沒有任何真實值
- [ ] TLS 憑證由行內 CA 簽發，HSTS 生效
- [ ] NetworkPolicy 生效（從其他命名空間 `curl` 應失敗）
- [ ] `TRUST_PROXY_HOPS` 與實際代理層數相符
- [ ] 正式環境：IdentityProvider、HSM Signer、PostgreSQL 皆已實作，`DEMO_MODE=false` 可啟動
