# Google service accounts bound to Kubernetes service accounts through GKE
# Workload Identity. No service-account keys are ever created.
variable "project_id" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}
variable "namespace" {
  type    = string
  default = "demo-bank-td"
}
variable "accounts" {
  description = "GSA short name => { ksa, roles (project-level) }."
  type = map(object({
    ksa   = string
    roles = list(string)
  }))
  default = {
    api = {
      ksa   = "demo-bank-td"
      roles = ["roles/cloudsql.client", "roles/cloudsql.instanceUser", "roles/secretmanager.secretAccessor"]
    }
    signer = {
      ksa   = "twdtd-signer"
      roles = []
    }
  }
}

resource "google_service_account" "gsa" {
  for_each     = var.accounts
  project      = var.project_id
  account_id   = "${var.name}-${each.key}"
  display_name = "TWD-TD ${each.key} (Workload Identity)"
}

resource "google_service_account_iam_member" "wi" {
  for_each           = var.accounts
  service_account_id = google_service_account.gsa[each.key].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "serviceAccount:${var.project_id}.svc.id.goog[${var.namespace}/${each.value.ksa}]"
}

resource "google_project_iam_member" "roles" {
  for_each = merge([
    for k, a in var.accounts : { for r in a.roles : "${k}|${r}" => { gsa = k, role = r } }
  ]...)
  project = var.project_id
  role    = each.value.role
  member  = "serviceAccount:${google_service_account.gsa[each.value.gsa].email}"
}

output "emails" { value = { for k, v in google_service_account.gsa : k => v.email } }
