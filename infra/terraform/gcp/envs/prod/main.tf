data "google_project" "this" {
  project_id = var.project_id
}

locals {
  n = data.google_project.this.number
  agents = {
    gke     = "serviceAccount:service-${local.n}@container-engine-robot.iam.gserviceaccount.com"
    compute = "serviceAccount:service-${local.n}@compute-system.iam.gserviceaccount.com"
    # Built from the project number (not from resource attributes) so that
    # for_each keys are known at plan time.
    gcs    = "serviceAccount:service-${local.n}@gs-project-accounts.iam.gserviceaccount.com"
    sql    = "serviceAccount:service-${local.n}@gcp-sa-cloud-sql.iam.gserviceaccount.com"
    ar     = "serviceAccount:service-${local.n}@gcp-sa-artifactregistry.iam.gserviceaccount.com"
    pubsub = "serviceAccount:service-${local.n}@gcp-sa-pubsub.iam.gserviceaccount.com"
  }
}

module "services" {
  source     = "../../modules/project-services"
  project_id = var.project_id
}

# Make sure the Google service agents exist before CMEK grants reference them.
data "google_storage_project_service_account" "gcs" {
  project    = var.project_id
  depends_on = [module.services]
}

resource "google_project_service_identity" "sql" {
  provider   = google-beta
  project    = var.project_id
  service    = "sqladmin.googleapis.com"
  depends_on = [module.services]
}

resource "google_project_service_identity" "ar" {
  provider   = google-beta
  project    = var.project_id
  service    = "artifactregistry.googleapis.com"
  depends_on = [module.services]
}

module "network" {
  source       = "../../modules/network"
  project_id   = var.project_id
  region       = var.region
  name         = var.name
  onprem_cidrs = var.onprem_cidrs
  ha_vpn       = var.ha_vpn
  depends_on   = [module.services]
}

module "kms" {
  source     = "../../modules/kms"
  project_id = var.project_id
  region     = var.region
  name       = var.name
  cmek_users = {
    "gke-secrets" = [local.agents.gke]
    "disk"        = [local.agents.compute]
    "cloudsql"    = [local.agents.sql]
    "storage"     = [local.agents.gcs]
    "artifacts"   = [local.agents.ar]
    "pubsub"      = [local.agents.pubsub]
  }
  signer_members = { signer = "serviceAccount:${module.workload_identity.emails["signer"]}" }
  canton_members = { canton = "serviceAccount:${module.ledger.service_account}" }
  depends_on = [
    module.services,
    data.google_storage_project_service_account.gcs,
    google_project_service_identity.sql,
    google_project_service_identity.ar,
  ]
}

module "gke" {
  source                  = "../../modules/gke"
  project_id              = var.project_id
  region                  = var.region
  name                    = var.name
  network_id              = module.network.network_id
  subnet_id               = module.network.subnet_id
  pods_range_name         = module.network.pods_range_name
  services_range_name     = module.network.services_range_name
  master_authorized_cidrs = var.master_authorized_cidrs
  secrets_kms_key         = module.kms.cmek["gke-secrets"]
  disk_kms_key            = module.kms.cmek["disk"]
}

module "workload_identity" {
  source     = "../../modules/workload-identity"
  project_id = var.project_id
  name       = var.name
  depends_on = [module.services]
}

module "cloudsql" {
  source     = "../../modules/cloudsql"
  project_id = var.project_id
  region     = var.region
  name       = var.name
  network_id = module.network.network_id
  kms_key    = module.kms.cmek["cloudsql"]
  tier       = var.sql_tier
  iam_users = {
    api    = module.workload_identity.emails["api"]
    canton = module.ledger.service_account
  }
  depends_on = [module.network]
}

module "ledger" {
  source       = "../../modules/ledger-vms"
  project_id   = var.project_id
  region       = var.region
  name         = var.name
  subnet_id    = module.network.subnet_id
  disk_kms_key = module.kms.cmek["disk"]
}

module "storage" {
  source            = "../../modules/storage"
  project_id        = var.project_id
  region            = var.region
  name              = var.name
  artifacts_kms_key = module.kms.cmek["artifacts"]
  storage_kms_key   = module.kms.cmek["storage"]
  pubsub_kms_key    = module.kms.cmek["pubsub"]
  lock_retention    = var.lock_archive_retention
  archive_writers   = { api = "serviceAccount:${module.workload_identity.emails["api"]}" }
  siem_subscribers  = var.siem_subscribers
}

module "vpc_sc" {
  count            = var.access_policy_id == "" ? 0 : 1
  source           = "../../modules/vpc-sc"
  access_policy_id = var.access_policy_id
  project_number   = local.n
  name             = var.name
  dry_run          = var.vpc_sc_dry_run
}
