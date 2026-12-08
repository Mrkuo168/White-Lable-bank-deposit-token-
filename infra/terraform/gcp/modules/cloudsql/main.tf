# Cloud SQL for PostgreSQL 16, regional HA (synchronous standby in a second
# zone), private IP only, CMEK, PITR, TLS-only, IAM database authentication.
variable "project_id" { type = string }
variable "region" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}
variable "network_id" { type = string }
variable "kms_key" { type = string }
variable "tier" {
  type    = string
  default = "db-custom-4-16384"
}
variable "disk_gb" {
  type    = number
  default = 200
}
variable "backup_retained" {
  type    = number
  default = 30
}
variable "databases" {
  type    = list(string)
  default = ["twdtd"]
}
variable "iam_users" {
  description = "Service accounts that log in with IAM database authentication (no passwords)."
  type        = map(string)
  default     = {}
}

resource "google_sql_database_instance" "pg" {
  # checkov:skip=CKV_GCP_79:PostgreSQL 16 is the version the bank's DB standard and the spec name; review at each annual upgrade window.
  project             = var.project_id
  name                = "${var.name}-pg16"
  region              = var.region
  database_version    = "POSTGRES_16"
  encryption_key_name = var.kms_key
  deletion_protection = true

  settings {
    edition           = "ENTERPRISE"
    tier              = var.tier
    availability_type = "REGIONAL"
    disk_type         = "PD_SSD"
    disk_size         = var.disk_gb
    disk_autoresize   = true

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.network_id
      ssl_mode                                      = "TRUSTED_CLIENT_CERTIFICATE_REQUIRED" # apps connect via the Cloud SQL Auth Proxy / connector
      enable_private_path_for_google_cloud_services = false
    }

    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
      start_time                     = "18:00" # 02:00 Asia/Taipei
      transaction_log_retention_days = 7
      location                       = var.region
      backup_retention_settings {
        retained_backups = var.backup_retained
        retention_unit   = "COUNT"
      }
    }

    maintenance_window {
      day          = 6 # Saturday (UTC) ≈ Sunday early morning Taipei
      hour         = 18
      update_track = "stable"
    }

    insights_config {
      query_insights_enabled  = true
      record_application_tags = true
      record_client_address   = false
    }

    database_flags {
      name  = "cloudsql.iam_authentication"
      value = "on"
    }
    database_flags {
      name  = "log_connections"
      value = "on"
    }
    database_flags {
      name  = "log_disconnections"
      value = "on"
    }
    database_flags {
      name  = "log_checkpoints"
      value = "on"
    }
    database_flags {
      name  = "log_lock_waits"
      value = "on"
    }
    database_flags {
      name  = "log_min_duration_statement"
      value = "-1" # slow queries are tracked by Query Insights instead
    }
    database_flags {
      name  = "log_min_messages"
      value = "warning"
    }
    database_flags {
      name  = "log_min_error_statement"
      value = "error"
    }
    database_flags {
      name  = "log_error_verbosity"
      value = "default"
    }
    database_flags {
      name  = "log_hostname"
      value = "on"
    }
    database_flags {
      name  = "log_duration"
      value = "on"
    }
    database_flags {
      name  = "log_statement"
      value = "ddl"
    }
    database_flags {
      name  = "cloudsql.enable_pgaudit"
      value = "on"
    }
    database_flags {
      name  = "pgaudit.log"
      value = "ddl,role,write"
    }

    user_labels = {
      system = var.name
    }
  }
}

resource "google_sql_database" "db" {
  for_each = toset(var.databases)
  project  = var.project_id
  instance = google_sql_database_instance.pg.name
  name     = each.value
}

resource "google_sql_user" "iam" {
  for_each = var.iam_users
  project  = var.project_id
  instance = google_sql_database_instance.pg.name
  # IAM service-account users are named without the ".gserviceaccount.com" suffix.
  name = trimsuffix(each.value, ".gserviceaccount.com")
  type = "CLOUD_IAM_SERVICE_ACCOUNT"
}

output "instance_name" { value = google_sql_database_instance.pg.name }
output "connection_name" { value = google_sql_database_instance.pg.connection_name }
output "private_ip" { value = google_sql_database_instance.pg.private_ip_address }
