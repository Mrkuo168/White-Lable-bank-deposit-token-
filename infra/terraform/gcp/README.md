# Terraform：GCP 環境（R-01）

以 Terraform **1.5.7** 建立 TWD-TD 平台在 GCP 的基礎設施（asia-east1，台灣）。

- 1.5.7 是最後一個 MPL-2.0 授權版本，`required_version = "= 1.5.7"` 精確鎖定；CI 下載時比對官方 SHA-256。
- Google provider `~> 8.0`；`.terraform.lock.hcl` 納入版控。
- 雲端用 GKE（Google 管理節點，Container-Optimized OS）。RHEL 9 只用於帳本 VM；地端 RKE2 節點的 RHEL 9 規範見 `docs/ONPREM-RKE2.md`。

## 架構

```
bank DC ──HA VPN / Interconnect──┐
                                 ▼
                      VPC twdtd-vpc（無預設網際網路路由）
   ├─ subnet asia-east1：GKE 節點、帳本 VM
   ├─ PSC endpoint → restricted.googleapis.com（*.googleapis.com、*.pkg.dev 私有 DNS）
   ├─ Private services access → Cloud SQL PostgreSQL 16（區域 HA、私有 IP）
   ├─ GKE 私有區域叢集（3 zones；app、signer 兩個 node pool）
   └─ RHEL 9 VM：Canton participant ×2、sequencer ×2、mediator ×2
Cloud KMS（HSM）：CMEK ×6、token-signer（secp256k1）、Canton 金鑰 ×3
Artifact Registry（不可變 tag）、封存桶（10 年保存）、稽核日誌 → Pub/Sub → SIEM
VPC Service Controls 邊界（選用，預設 dry-run）
```

## 模組

| 模組 | 內容 | 主要安全設定 |
|---|---|---|
| `project-services` | 啟用所需 API | destroy 時不停用 |
| `network` | VPC、子網路、PSC、私有 DNS、防火牆、Cloud Router、HA VPN、選用 Cloud NAT | 刪除預設路由；預設拒絕進出；Flow logs 全量；SSH 只允許 IAP |
| `kms` | 金鑰環與金鑰、逐把金鑰授權 | 全部 HSM；對稱金鑰 90 天輪替；`prevent_destroy` |
| `gke` | 私有區域 GKE Standard | 私有節點與私有端點、Dataplane V2、Workload Identity、etcd CMEK、Binary Authorization、Shielded Nodes、停用 client cert、節點 SA 最小權限 |
| `cloudsql` | PostgreSQL 16 | 區域 HA、無公開 IP、CMEK、PITR 7 天、備份 30 份、僅接受受信任用戶端憑證、IAM 登入、pgaudit、連線與 DDL 記錄 |
| `ledger-vms` | Canton 節點 VM（RHEL 9） | Shielded VM（Secure Boot、vTPM）、OS Login＋2FA、無外部 IP、CMEK 磁碟、刪除保護 |
| `storage` | Artifact Registry、封存桶、存取紀錄桶、SIEM 匯出 | 不可變 tag；封存桶保存期 10 年（可鎖定）、版本控制、只給寫入不給刪除 |
| `workload-identity` | GKE 工作負載的 GSA 與 KSA 綁定 | 不產生任何 SA 金鑰 |
| `vpc-sc` | VPC Service Controls 邊界 | 先 dry-run，確認無誤再強制 |

## 使用

```bash
cd infra/terraform/gcp/envs/prod
cp backend.hcl.example backend.hcl            # 狀態檔桶（版本控制＋CMEK）
cp terraform.tfvars.example terraform.tfvars  # 專案、管理網段、地端網段
terraform init -backend-config=backend.hcl
terraform plan -out=tfplan
terraform apply tfplan
```

- HA VPN 共用金鑰不要寫進 tfvars：以 `TF_VAR_ha_vpn` 從 Secret Manager 帶入。
- `lock_archive_retention = true` **無法復原**：鎖定後保存期內不能刪桶或縮短保存期，需紀錄管理單位核可。
- 金鑰設有 `prevent_destroy`；要刪除須先改程式碼並經審核。

## 驗證

```bash
terraform -chdir=infra/terraform/gcp fmt -recursive -check
cd infra/terraform/gcp/envs/prod && terraform init -backend=false && terraform validate
checkov -d infra/terraform/gcp --framework terraform
```

目前結果：`validate` 通過；Checkov 340 項通過、0 項失敗、5 項附理由豁免（`checkov:skip` 註解）：

| 檢查 | 理由 |
|---|---|
| CKV_GCP_79 最新 PostgreSQL 主版本 | 銀行規格指定 PostgreSQL 16，於年度升級窗口評估 |
| CKV_GCP_12 Network Policy | Dataplane V2 原生執行 NetworkPolicy |
| CKV_GCP_69 Metadata Server | 已在每個 node pool 設定 `GKE_METADATA` |
| CKV_GCP_65 RBAC Google Groups | 銀行建立群組後設定 `rbac_security_group` |
| CKV_GCP_62 存取紀錄 | 該桶本身即為存取紀錄桶 |

尚未對實際 GCP 專案執行 `plan`／`apply`（需銀行專案與權限）。

## 待確認

- 專案 ID、組織 Access Context Manager policy、地端網段、Interconnect 或 HA VPN。
- Canton 版本支援的 KMS 金鑰演算法（目前 P-256 簽章、RSA-OAEP 加密），以 Digital Asset 文件為準。
- Cloud HSM 的 FIPS 140-3 認證狀態（上線前查 CMVP）。
- 機器規格與節點數依壓測結果調整。
