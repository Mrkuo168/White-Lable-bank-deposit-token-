# Artifact Registry (immutable tags, CMEK), write-once archive bucket for
# R-27 housekeeping exports (retention policy, optionally locked), and a log
# sink that streams audit logs to Pub/Sub for the bank SIEM.
variable "project_id" { type = string }
variable "region" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}
variable "artifacts_kms_key" { type = string }
variable "storage_kms_key" { type = string }
variable "pubsub_kms_key" { type = string }
variable "archive_retention_days" {
  description = "Minimum retention for archived records (bank policy: 10 years)."
  type        = number
  default     = 3653
}
variable "lock_retention" {
  description = "Lock the bucket retention policy. IRREVERSIBLE: the bucket cannot be deleted until every object has aged out."
  type        = bool
  default     = false
}
variable "archive_writers" {
  description = "name => IAM member"
  type        = map(string)
  default     = {}
}
variable "siem_subscribers" {
  description = "name => IAM member"
  type        = map(string)
  default     = {}
}

resource "google_artifact_registry_repository" "images" {
  project       = var.project_id
  location      = var.region
  repository_id = "${var.name}-images"
  format        = "DOCKER"
  kms_key_name  = var.artifacts_kms_key
  docker_config {
    immutable_tags = true
  }
  vulnerability_scanning_config {
    enablement_config = "INHERITED"
  }
}

resource "google_storage_bucket" "archive" {
  project                     = var.project_id
  name                        = "${var.project_id}-${var.name}-archive"
  location                    = var.region
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning {
    enabled = true
  }

  encryption {
    default_kms_key_name = var.storage_kms_key
  }

  retention_policy {
    retention_period = var.archive_retention_days * 86400
    is_locked        = var.lock_retention
  }

  lifecycle_rule {
    condition {
      age = 90
    }
    action {
      type          = "SetStorageClass"
      storage_class = "ARCHIVE"
    }
  }

  logging {
    log_bucket = google_storage_bucket.access_logs.name
  }
}

resource "google_storage_bucket" "access_logs" { # nosemgrep: terraform.gcp.security.gcp-cloud-storage-logging.gcp-cloud-storage-logging
  # checkov:skip=CKV_GCP_62:This is the access-log sink itself; logging it to itself would loop.
  project                     = var.project_id
  name                        = "${var.project_id}-${var.name}-access-logs"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  versioning {
    enabled = true
  }
  encryption {
    default_kms_key_name = var.storage_kms_key
  }
  retention_policy {
    retention_period = 365 * 86400
  }
}

# Writers may create objects but never overwrite or delete them.
resource "google_storage_bucket_iam_member" "archive_writer" {
  for_each = var.archive_writers
  bucket   = google_storage_bucket.archive.name
  role     = "roles/storage.objectCreator"
  member   = each.value
}

resource "google_storage_bucket_iam_member" "archive_reader" {
  for_each = var.archive_writers
  bucket   = google_storage_bucket.archive.name
  role     = "roles/storage.objectViewer"
  member   = each.value
}

resource "google_pubsub_topic" "siem" {
  project                    = var.project_id
  name                       = "${var.name}-siem-export"
  kms_key_name               = var.pubsub_kms_key
  message_retention_duration = "604800s"
  message_storage_policy {
    allowed_persistence_regions = [var.region]
  }
}

resource "google_logging_project_sink" "siem" {
  project                = var.project_id
  name                   = "${var.name}-siem"
  destination            = "pubsub.googleapis.com/${google_pubsub_topic.siem.id}"
  unique_writer_identity = true
  filter                 = <<-EOT
    logName:"cloudaudit.googleapis.com"
    OR resource.type="k8s_container" AND labels."k8s-pod/app"="demo-bank-td"
    OR resource.type="gce_instance" AND labels.system="${var.name}"
    OR resource.type="cloudsql_database"
  EOT
}

resource "google_pubsub_topic_iam_member" "sink" {
  project = var.project_id
  topic   = google_pubsub_topic.siem.name
  role    = "roles/pubsub.publisher"
  member  = google_logging_project_sink.siem.writer_identity
}

resource "google_pubsub_subscription" "siem" {
  project                    = var.project_id
  name                       = "${var.name}-siem-pull"
  topic                      = google_pubsub_topic.siem.id
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s"
}

resource "google_pubsub_subscription_iam_member" "siem" {
  for_each     = var.siem_subscribers
  project      = var.project_id
  subscription = google_pubsub_subscription.siem.name
  role         = "roles/pubsub.subscriber"
  member       = each.value
}

output "registry" {
  value = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.images.repository_id}"
}
output "archive_bucket" { value = google_storage_bucket.archive.name }
output "siem_subscription" { value = google_pubsub_subscription.siem.id }
