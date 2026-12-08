variable "project_id" { type = string }
variable "region" { type = string }
variable "name" {
  type    = string
  default = "twdtd"
}

variable "subnet_cidr" {
  description = "Primary range for GKE nodes and ledger VMs."
  type        = string
  default     = "10.40.0.0/20"
}

variable "pods_cidr" {
  type    = string
  default = "10.44.0.0/14"
}

variable "services_cidr" {
  type    = string
  default = "10.48.0.0/20"
}

variable "psa_cidr_prefix" {
  description = "Prefix length of the private services access range (Cloud SQL)."
  type        = number
  default     = 20
}

variable "psc_google_apis_ip" {
  description = "Internal IP of the Private Service Connect endpoint for Google APIs (restricted.googleapis.com bundle)."
  type        = string
  default     = "10.255.255.10"
}

variable "onprem_cidrs" {
  description = "Bank data-centre ranges allowed to reach the platform (over Interconnect / HA VPN)."
  type        = list(string)
  default     = []
}

variable "enable_nat" {
  description = "Cloud NAT for controlled egress (image pulls are via Artifact Registry over PSC, so this can stay off)."
  type        = bool
  default     = false
}

variable "ha_vpn" {
  description = "HA VPN to the bank data centre. Set to null when Dedicated Interconnect is used instead."
  type = object({
    peer_ips        = list(string) # one or two public IPs of the bank VPN gateways
    peer_asn        = number
    router_asn      = number
    shared_secret_1 = string
    shared_secret_2 = string
    bgp_cidr_1      = string # /30 link-local, e.g. 169.254.10.0/30
    bgp_cidr_2      = string
  })
  default   = null
  sensitive = true
}

variable "gke_master_cidr" {
  description = "/28 for the private GKE control plane (must match the gke module)."
  type        = string
  default     = "172.16.0.0/28"
}
