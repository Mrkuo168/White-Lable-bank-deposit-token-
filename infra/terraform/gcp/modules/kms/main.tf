# Key ring with Cloud HSM (FIPS 140-2 L3 validated Marvell LiquidSecurity —
# check the current CMVP status of Cloud HSM before go-live) keys.
#
#  * CMEK keys (symmetric, HSM): GKE etcd secrets, Cloud SQL, GCS, disks,
#    Artifact Registry.
#  * token-signer: EC_SIGN_SECP256K1_SHA256 (HSM only) for the Besu signer.
#  * canton-*: pre-generated keys for Canton's native GCP KMS integration
#    (namespace, protocol signing, encryption). Key schemes are to be confirmed
#    with the Canton release in use.
variable "project_id" { type = string }
variable "region" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}

variable "rotation_period" {
  description = "Automatic rotation for symmetric CMEK keys."
  type        = string
  default     = "7776000s" # 90 days
}

variable "cmek_users" {
  description = "Service agents that must use each CMEK key, by key name."
  type        = map(list(string))
  default     = {}
}

variable "signer_members" {
  description = "name => principal allowed to sign with the secp256k1 token-signer key."
  type        = map(string)
  default     = {}
}

variable "canton_members" {
  description = "Principals (the Canton node service accounts) that use the canton-* keys."
  type        = map(string)
  default     = {}
}

locals {
  cmek_keys = ["gke-secrets", "cloudsql", "storage", "disk", "artifacts", "pubsub"]
  canton_sign = {
    "canton-namespace" = "EC_SIGN_P256_SHA256"
    "canton-signing"   = "EC_SIGN_P256_SHA256"
  }
}

resource "google_kms_key_ring" "ring" {
  project  = var.project_id
  name     = "${var.name}-${var.region}"
  location = var.region
}

resource "google_kms_crypto_key" "cmek" {
  for_each        = toset(local.cmek_keys)
  name            = each.value
  key_ring        = google_kms_key_ring.ring.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = var.rotation_period
  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = "HSM"
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "token_signer" {
  name     = "token-signer"
  key_ring = google_kms_key_ring.ring.id
  purpose  = "ASYMMETRIC_SIGN"
  version_template {
    algorithm        = "EC_SIGN_SECP256K1_SHA256"
    protection_level = "HSM"
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "canton_sign" {
  for_each = local.canton_sign
  name     = each.key
  key_ring = google_kms_key_ring.ring.id
  purpose  = "ASYMMETRIC_SIGN"
  version_template {
    algorithm        = each.value
    protection_level = "HSM"
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "canton_encryption" {
  name     = "canton-encryption"
  key_ring = google_kms_key_ring.ring.id
  purpose  = "ASYMMETRIC_DECRYPT"
  version_template {
    algorithm        = "RSA_DECRYPT_OAEP_2048_SHA256"
    protection_level = "HSM"
  }
  lifecycle {
    prevent_destroy = true
  }
}

# ---- IAM: least privilege, per key ---------------------------------------
locals {
  cmek_bindings = merge([
    for key, members in var.cmek_users : {
      for m in members : "${key}|${m}" => { key = key, member = m }
    }
  ]...)
}

resource "google_kms_crypto_key_iam_member" "cmek" {
  for_each      = local.cmek_bindings
  crypto_key_id = google_kms_crypto_key.cmek[each.value.key].id
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = each.value.member
}

resource "google_kms_crypto_key_iam_member" "token_signer" {
  for_each      = var.signer_members
  crypto_key_id = google_kms_crypto_key.token_signer.id
  role          = "roles/cloudkms.signerVerifier"
  member        = each.value
}

resource "google_kms_crypto_key_iam_member" "canton_sign" {
  for_each = {
    for pair in setproduct(keys(local.canton_sign), keys(var.canton_members)) : "${pair[0]}|${pair[1]}" => { key = pair[0], member = var.canton_members[pair[1]] }
  }
  crypto_key_id = google_kms_crypto_key.canton_sign[each.value.key].id
  role          = "roles/cloudkms.signerVerifier"
  member        = each.value.member
}

resource "google_kms_crypto_key_iam_member" "canton_decrypt" {
  for_each      = var.canton_members
  crypto_key_id = google_kms_crypto_key.canton_encryption.id
  role          = "roles/cloudkms.cryptoKeyDecrypter"
  member        = each.value
}

resource "google_kms_crypto_key_iam_member" "canton_pubkey" {
  for_each      = var.canton_members
  crypto_key_id = google_kms_crypto_key.canton_encryption.id
  role          = "roles/cloudkms.publicKeyViewer"
  member        = each.value
}

output "key_ring_id" { value = google_kms_key_ring.ring.id }
output "cmek" {
  description = "CMEK key ids. Depends on the service-agent grants, so consumers wait for them."
  value       = { for k, v in google_kms_crypto_key.cmek : k => v.id }
  depends_on  = [google_kms_crypto_key_iam_member.cmek]
}
output "token_signer_key_id" { value = google_kms_crypto_key.token_signer.id }
output "canton_key_ids" {
  value = merge(
    { for k, v in google_kms_crypto_key.canton_sign : k => v.id },
    { "canton-encryption" = google_kms_crypto_key.canton_encryption.id },
  )
}
