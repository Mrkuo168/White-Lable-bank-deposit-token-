# VPC Service Controls perimeter around the project, so data in Cloud SQL,
# GCS, KMS and Artifact Registry cannot be copied to a project outside it.
# Needs an organisation-level Access Context Manager policy.
variable "access_policy_id" { type = string }
variable "project_number" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}
variable "dry_run" {
  description = "Start in dry-run mode, review violations in the logs, then enforce."
  type        = bool
  default     = true
}
variable "restricted_services" {
  type = list(string)
  default = [
    "artifactregistry.googleapis.com",
    "cloudkms.googleapis.com",
    "container.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "pubsub.googleapis.com",
    "secretmanager.googleapis.com",
    "sqladmin.googleapis.com",
    "storage.googleapis.com",
  ]
}

resource "google_access_context_manager_service_perimeter" "this" {
  parent                    = "accessPolicies/${var.access_policy_id}"
  name                      = "accessPolicies/${var.access_policy_id}/servicePerimeters/${var.name}"
  title                     = var.name
  perimeter_type            = "PERIMETER_TYPE_REGULAR"
  use_explicit_dry_run_spec = var.dry_run

  dynamic "status" {
    for_each = var.dry_run ? [] : [1]
    content {
      resources           = ["projects/${var.project_number}"]
      restricted_services = var.restricted_services
      vpc_accessible_services {
        enable_restriction = true
        allowed_services   = ["RESTRICTED-SERVICES"]
      }
    }
  }

  dynamic "spec" {
    for_each = var.dry_run ? [1] : []
    content {
      resources           = ["projects/${var.project_number}"]
      restricted_services = var.restricted_services
      vpc_accessible_services {
        enable_restriction = true
        allowed_services   = ["RESTRICTED-SERVICES"]
      }
    }
  }
}
