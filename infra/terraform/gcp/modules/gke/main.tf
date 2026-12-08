# Private regional GKE Standard cluster (3 zones) for the TWD-TD console/API,
# relayer and signer. Nodes: Container-Optimized OS (Google-managed; RHEL 9 is
# only required for on-prem RKE2 nodes, see docs/infra/TERRAFORM.md).
variable "project_id" { type = string }
variable "region" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}
variable "network_id" { type = string }
variable "subnet_id" { type = string }
variable "pods_range_name" { type = string }
variable "services_range_name" { type = string }
variable "master_cidr" {
  type    = string
  default = "172.16.0.0/28"
}
variable "master_authorized_cidrs" {
  description = "Admin networks (bastion / bank jump hosts) allowed to reach the private control plane."
  type        = map(string)
}
variable "secrets_kms_key" {
  description = "CMEK key for application-layer secrets encryption (etcd)."
  type        = string
}
variable "disk_kms_key" {
  description = "CMEK key for node boot disks."
  type        = string
}
variable "rbac_security_group" {
  description = "Google Group that holds the RBAC groups (gke-security-groups@<domain>). null = not used."
  type        = string
  default     = null
}
variable "release_channel" {
  type    = string
  default = "STABLE"
}
variable "node_pools" {
  type = map(object({
    machine_type = string
    min_per_zone = number
    max_per_zone = number
    disk_gb      = number
    taints = optional(list(object({
      key    = string
      value  = string
      effect = string
    })), [])
    labels = optional(map(string), {})
  }))
  default = {
    app = {
      machine_type = "n2-standard-4"
      min_per_zone = 1
      max_per_zone = 3
      disk_gb      = 100
    }
    signer = {
      machine_type = "n2-standard-2"
      min_per_zone = 1
      max_per_zone = 1
      disk_gb      = 50
      taints       = [{ key = "twdtd/role", value = "signer", effect = "NO_SCHEDULE" }]
      labels       = { "twdtd/role" = "signer" }
    }
  }
}

resource "google_service_account" "nodes" {
  project      = var.project_id
  account_id   = "${var.name}-gke-nodes"
  display_name = "GKE node service account (least privilege)"
}

resource "google_project_iam_member" "nodes" {
  for_each = toset([
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/monitoring.viewer",
    "roles/stackdriver.resourceMetadata.writer",
    "roles/artifactregistry.reader",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.nodes.email}"
}

resource "google_container_cluster" "this" {
  # checkov:skip=CKV_GCP_12:Dataplane V2 (ADVANCED_DATAPATH) enforces NetworkPolicy natively; the legacy network_policy block does not apply.
  # checkov:skip=CKV_GCP_69:GKE_METADATA is set on every node pool (google_container_node_pool.pools).
  # checkov:skip=CKV_GCP_65:Set by var.rbac_security_group once the bank's Google Groups for RBAC exist.
  project  = var.project_id
  name     = "${var.name}-gke"
  location = var.region

  network         = var.network_id
  subnetwork      = var.subnet_id
  networking_mode = "VPC_NATIVE"
  ip_allocation_policy {
    cluster_secondary_range_name  = var.pods_range_name
    services_secondary_range_name = var.services_range_name
  }

  # No default node pool (GKE >= 1.36.4): node pools are managed below.
  deletion_protection = true

  release_channel {
    channel = var.release_channel
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = true
    master_ipv4_cidr_block  = var.master_cidr
    master_global_access_config {
      enabled = false
    }
  }

  master_authorized_networks_config {
    gcp_public_cidrs_access_enabled = false
    dynamic "cidr_blocks" {
      for_each = var.master_authorized_cidrs
      content {
        display_name = cidr_blocks.key
        cidr_block   = cidr_blocks.value
      }
    }
  }

  master_auth {
    client_certificate_config {
      issue_client_certificate = false
    }
  }

  dynamic "authenticator_groups_config" {
    for_each = var.rbac_security_group == null ? [] : [1]
    content {
      security_group = var.rbac_security_group
    }
  }

  datapath_provider = "ADVANCED_DATAPATH" # Dataplane V2: NetworkPolicy + flow logs

  workload_identity_config {
    workload_pool = "${var.project_id}.svc.id.goog"
  }

  database_encryption {
    state    = "ENCRYPTED"
    key_name = var.secrets_kms_key
  }

  binary_authorization {
    evaluation_mode = "PROJECT_SINGLETON_POLICY_ENFORCE"
  }

  enable_shielded_nodes       = true
  enable_intranode_visibility = true

  security_posture_config {
    mode = "BASIC"
  }

  addons_config {
    http_load_balancing {
      disabled = false
    }
    gce_persistent_disk_csi_driver_config {
      enabled = true
    }
  }

  logging_config {
    enable_components = ["SYSTEM_COMPONENTS", "APISERVER", "CONTROLLER_MANAGER", "SCHEDULER", "WORKLOADS"]
  }

  monitoring_config {
    enable_components = ["SYSTEM_COMPONENTS", "APISERVER", "SCHEDULER", "CONTROLLER_MANAGER"]
    managed_prometheus {
      enabled = true
    }
  }

  maintenance_policy {
    recurring_window {
      # Saturday 02:00–06:00 Asia/Taipei (= Friday 18:00–22:00 UTC)
      start_time = "2026-01-02T18:00:00Z"
      end_time   = "2026-01-02T22:00:00Z"
      recurrence = "FREQ=WEEKLY;BYDAY=FR"
    }
  }

  resource_labels = {
    system = var.name
  }
}

resource "google_container_node_pool" "pools" {
  for_each = var.node_pools
  project  = var.project_id
  name     = each.key
  location = var.region
  cluster  = google_container_cluster.this.name

  autoscaling {
    min_node_count = each.value.min_per_zone
    max_node_count = each.value.max_per_zone
  }

  management {
    auto_repair  = true
    auto_upgrade = true
  }

  upgrade_settings {
    max_surge       = 1
    max_unavailable = 0
  }

  node_config {
    machine_type      = each.value.machine_type
    image_type        = "COS_CONTAINERD"
    disk_type         = "pd-balanced"
    disk_size_gb      = each.value.disk_gb
    boot_disk_kms_key = var.disk_kms_key
    service_account   = google_service_account.nodes.email
    oauth_scopes      = ["https://www.googleapis.com/auth/cloud-platform"]
    labels            = each.value.labels

    dynamic "taint" {
      for_each = each.value.taints
      content {
        key    = taint.value.key
        value  = taint.value.value
        effect = taint.value.effect
      }
    }

    shielded_instance_config {
      enable_secure_boot          = true
      enable_integrity_monitoring = true
    }

    workload_metadata_config {
      mode = "GKE_METADATA"
    }

    metadata = {
      disable-legacy-endpoints = "true"
    }
  }
}

output "cluster_name" { value = google_container_cluster.this.name }
output "cluster_id" { value = google_container_cluster.this.id }
output "endpoint" {
  value     = google_container_cluster.this.endpoint
  sensitive = true
}
output "node_service_account" { value = google_service_account.nodes.email }
output "workload_pool" { value = "${var.project_id}.svc.id.goog" }
