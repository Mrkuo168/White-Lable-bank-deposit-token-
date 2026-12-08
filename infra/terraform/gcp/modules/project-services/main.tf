# Enables the Google APIs the platform uses. Disabling is never automatic,
# so a `terraform destroy` cannot switch off an API that other workloads use.
variable "project_id" { type = string }

variable "services" {
  type = list(string)
  default = [
    "accesscontextmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudkms.googleapis.com",
    "compute.googleapis.com",
    "container.googleapis.com",
    "dns.googleapis.com",
    "iam.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "pubsub.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
    "storage.googleapis.com",
    "binaryauthorization.googleapis.com",
    "containeranalysis.googleapis.com",
  ]
}

resource "google_project_service" "this" {
  for_each                   = toset(var.services)
  project                    = var.project_id
  service                    = each.value
  disable_on_destroy         = false
  disable_dependent_services = false
}

output "services" {
  value = [for s in google_project_service.this : s.service]
}
