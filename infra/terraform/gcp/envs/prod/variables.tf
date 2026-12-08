variable "project_id" { type = string }
variable "region" {
  type    = string
  default = "asia-east1" # Changhua County, Taiwan
}
variable "environment" {
  type    = string
  default = "prod"
}
variable "name" {
  type    = string
  default = "twdtd"
}
variable "master_authorized_cidrs" {
  description = "Admin networks allowed to reach the private GKE control plane."
  type        = map(string)
}
variable "onprem_cidrs" {
  type    = list(string)
  default = []
}
variable "ha_vpn" {
  type = object({
    peer_ips        = list(string)
    peer_asn        = number
    router_asn      = number
    shared_secret_1 = string
    shared_secret_2 = string
    bgp_cidr_1      = string
    bgp_cidr_2      = string
  })
  default   = null
  sensitive = true
}
variable "access_policy_id" {
  description = "Organisation Access Context Manager policy id. Empty = no VPC-SC perimeter."
  type        = string
  default     = ""
}
variable "vpc_sc_dry_run" {
  type    = bool
  default = true
}
variable "lock_archive_retention" {
  type    = bool
  default = false
}
variable "siem_subscribers" {
  description = "name => IAM member of the SIEM collector that pulls the log export."
  type        = map(string)
  default     = {}
}
variable "sql_tier" {
  type    = string
  default = "db-custom-4-16384"
}
