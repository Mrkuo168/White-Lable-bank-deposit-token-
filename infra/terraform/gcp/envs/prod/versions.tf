terraform {
  # Terraform 1.5.7 is the last MPL-2.0 release and the version the bank
  # standardises on. Pinned exactly; CI verifies the binary checksum.
  required_version = "= 1.5.7"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "~> 8.0"
    }
  }

  # Partial configuration: pass bucket/prefix with -backend-config (see
  # backend.hcl.example). The state bucket must have versioning + CMEK.
  backend "gcs" {}
}

provider "google" {
  project = var.project_id
  region  = var.region
  default_labels = {
    system      = "twdtd"
    environment = var.environment
    managed-by  = "terraform"
  }
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}
