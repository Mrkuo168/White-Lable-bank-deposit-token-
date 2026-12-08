# RHEL 9 Compute Engine VMs for the Canton ledger nodes (participant,
# sequencer, mediator). Shielded VM, OS Login, no external IP, CMEK disks,
# spread across zones. Canton keys stay in Cloud KMS (native GCP KMS support).
variable "project_id" { type = string }
variable "region" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}
variable "subnet_id" { type = string }
variable "disk_kms_key" { type = string }
variable "image" {
  description = "RHEL 9 image family. Use a bank-hardened (CIS L1) custom image when available."
  type        = string
  default     = "projects/rhel-cloud/global/images/family/rhel-9"
}
variable "nodes" {
  type = map(object({
    role         = string # participant | sequencer | mediator
    zone_suffix  = string # a | b | c
    machine_type = string
    data_disk_gb = number
  }))
  default = {
    participant-1 = { role = "participant", zone_suffix = "a", machine_type = "n2-standard-8", data_disk_gb = 500 }
    participant-2 = { role = "participant", zone_suffix = "b", machine_type = "n2-standard-8", data_disk_gb = 500 }
    sequencer-1   = { role = "sequencer", zone_suffix = "a", machine_type = "n2-standard-4", data_disk_gb = 200 }
    sequencer-2   = { role = "sequencer", zone_suffix = "b", machine_type = "n2-standard-4", data_disk_gb = 200 }
    mediator-1    = { role = "mediator", zone_suffix = "b", machine_type = "n2-standard-2", data_disk_gb = 50 }
    mediator-2    = { role = "mediator", zone_suffix = "c", machine_type = "n2-standard-2", data_disk_gb = 50 }
  }
}

resource "google_service_account" "canton" {
  project      = var.project_id
  account_id   = "${var.name}-canton"
  display_name = "Canton ledger nodes (Cloud KMS signer, Cloud SQL client)"
}

resource "google_project_iam_member" "canton" {
  for_each = toset([
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/cloudsql.client",
    "roles/cloudsql.instanceUser",
  ])
  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.canton.email}"
}

resource "google_compute_disk" "data" {
  for_each = var.nodes
  project  = var.project_id
  name     = "${var.name}-${each.key}-data"
  zone     = "${var.region}-${each.value.zone_suffix}"
  type     = "pd-ssd"
  size     = each.value.data_disk_gb
  disk_encryption_key {
    kms_key_self_link = var.disk_kms_key
  }
  labels = {
    system = var.name
    role   = each.value.role
  }
}

resource "google_compute_instance" "node" {
  for_each     = var.nodes
  project      = var.project_id
  name         = "${var.name}-${each.key}"
  zone         = "${var.region}-${each.value.zone_suffix}"
  machine_type = each.value.machine_type
  tags         = ["ledger", each.value.role]

  deletion_protection       = true
  allow_stopping_for_update = true

  boot_disk {
    kms_key_self_link = var.disk_kms_key
    initialize_params {
      image = var.image
      size  = 50
      type  = "pd-balanced"
    }
  }

  attached_disk {
    source      = google_compute_disk.data[each.key].id
    device_name = "data"
  }

  network_interface {
    subnetwork = var.subnet_id
    # no access_config => no external IP
  }

  service_account {
    email  = google_service_account.canton.email
    scopes = ["cloud-platform"]
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = {
    enable-oslogin         = "TRUE"
    enable-oslogin-2fa     = "TRUE"
    block-project-ssh-keys = "TRUE"
    serial-port-enable     = "FALSE"
  }

  labels = {
    system = var.name
    role   = each.value.role
  }
}

output "service_account" { value = google_service_account.canton.email }
output "instances" {
  value = { for k, v in google_compute_instance.node : k => v.network_interface[0].network_ip }
}
