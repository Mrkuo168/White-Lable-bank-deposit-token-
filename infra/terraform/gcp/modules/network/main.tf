resource "google_compute_network" "vpc" {
  project                         = var.project_id
  name                            = "${var.name}-vpc"
  auto_create_subnetworks         = false
  routing_mode                    = "REGIONAL"
  delete_default_routes_on_create = true
}

# Only Google APIs (via PSC) and the bank (via VPN / Interconnect) are routable.
# There is deliberately no default route to the internet.
resource "google_compute_route" "google_apis" {
  project          = var.project_id
  name             = "${var.name}-restricted-apis"
  network          = google_compute_network.vpc.id
  dest_range       = "199.36.153.4/30"
  next_hop_gateway = "default-internet-gateway"
  priority         = 900
}

resource "google_compute_route" "egress_via_nat" {
  count            = var.enable_nat ? 1 : 0
  project          = var.project_id
  name             = "${var.name}-egress-nat"
  network          = google_compute_network.vpc.id
  dest_range       = "0.0.0.0/0"
  next_hop_gateway = "default-internet-gateway"
  priority         = 1000
}

resource "google_compute_subnetwork" "main" {
  project                  = var.project_id
  name                     = "${var.name}-${var.region}"
  region                   = var.region
  network                  = google_compute_network.vpc.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = var.pods_cidr
  }
  secondary_ip_range {
    range_name    = "services"
    ip_cidr_range = var.services_cidr
  }

  log_config {
    aggregation_interval = "INTERVAL_5_SEC"
    flow_sampling        = 1.0
    metadata             = "INCLUDE_ALL_METADATA"
  }
}

# ---- Private services access (Cloud SQL private IP) -------------------------
resource "google_compute_global_address" "psa" {
  project       = var.project_id
  name          = "${var.name}-psa"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = var.psa_cidr_prefix
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "psa" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.psa.name]
}

# ---- Private Service Connect endpoint for Google APIs ----------------------
resource "google_compute_global_address" "psc_apis" {
  project      = var.project_id
  name         = "${var.name}psc"
  purpose      = "PRIVATE_SERVICE_CONNECT"
  address_type = "INTERNAL"
  address      = var.psc_google_apis_ip
  network      = google_compute_network.vpc.id
}

resource "google_compute_global_forwarding_rule" "psc_apis" {
  project               = var.project_id
  name                  = "${var.name}psc"
  target                = "vpc-sc"
  network               = google_compute_network.vpc.id
  ip_address            = google_compute_global_address.psc_apis.id
  load_balancing_scheme = ""
}

resource "google_dns_managed_zone" "googleapis" {
  project     = var.project_id
  name        = "${var.name}-googleapis"
  dns_name    = "googleapis.com."
  visibility  = "private"
  description = "Send every *.googleapis.com call to the PSC endpoint (VPC-SC restricted bundle)."
  private_visibility_config {
    networks {
      network_url = google_compute_network.vpc.id
    }
  }
}

resource "google_dns_record_set" "googleapis_a" {
  project      = var.project_id
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "restricted.googleapis.com."
  type         = "A"
  ttl          = 300
  rrdatas      = [var.psc_google_apis_ip]
}

resource "google_dns_record_set" "googleapis_wildcard" {
  project      = var.project_id
  managed_zone = google_dns_managed_zone.googleapis.name
  name         = "*.googleapis.com."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["restricted.googleapis.com."]
}

resource "google_dns_managed_zone" "pkg_dev" {
  project    = var.project_id
  name       = "${var.name}-pkg-dev"
  dns_name   = "pkg.dev."
  visibility = "private"
  private_visibility_config {
    networks {
      network_url = google_compute_network.vpc.id
    }
  }
}

resource "google_dns_record_set" "pkg_dev_wildcard" {
  project      = var.project_id
  managed_zone = google_dns_managed_zone.pkg_dev.name
  name         = "*.pkg.dev."
  type         = "CNAME"
  ttl          = 300
  rrdatas      = ["restricted.googleapis.com."]
}

# ---- Firewall: default deny, then narrow allows ----------------------------
resource "google_compute_firewall" "deny_all_ingress" {
  project   = var.project_id
  name      = "${var.name}-deny-all-ingress"
  network   = google_compute_network.vpc.id
  direction = "INGRESS"
  priority  = 65000
  deny {
    protocol = "all"
  }
  source_ranges = ["0.0.0.0/0"]
  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "deny_all_egress" {
  project            = var.project_id
  name               = "${var.name}-deny-all-egress"
  network            = google_compute_network.vpc.id
  direction          = "EGRESS"
  priority           = 65000
  destination_ranges = ["0.0.0.0/0"]
  deny {
    protocol = "all"
  }
  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_internal_egress" {
  project   = var.project_id
  name      = "${var.name}-allow-internal-egress"
  network   = google_compute_network.vpc.id
  direction = "EGRESS"
  priority  = 1000
  allow {
    protocol = "all"
  }
  destination_ranges = concat(
    [var.subnet_cidr, var.pods_cidr, var.services_cidr, "199.36.153.4/30", "${var.psc_google_apis_ip}/32"],
    ["${google_compute_global_address.psa.address}/${var.psa_cidr_prefix}"],
    var.onprem_cidrs,
  )
}

resource "google_compute_firewall" "allow_gke_control_plane_egress" {
  project            = var.project_id
  name               = "${var.name}-allow-gke-cp-egress"
  network            = google_compute_network.vpc.id
  direction          = "EGRESS"
  priority           = 1000
  destination_ranges = [var.gke_master_cidr]
  allow {
    protocol = "tcp"
    ports    = ["443", "10250"]
  }
}

resource "google_compute_firewall" "allow_ledger_from_gke" {
  project       = var.project_id
  name          = "${var.name}-allow-ledger-from-gke"
  network       = google_compute_network.vpc.id
  direction     = "INGRESS"
  priority      = 1000
  source_ranges = [var.subnet_cidr, var.pods_cidr]
  target_tags   = ["ledger"]
  allow {
    protocol = "tcp"
    # Canton: participant ledger API 5001, admin 5002, sequencer public 5008,
    # admin 5009, mediator admin 5007, HTTP JSON API 7575, health 5861.
    ports = ["5001", "5002", "5007", "5008", "5009", "7575", "5861"]
  }
  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_iap_ssh" {
  project       = var.project_id
  name          = "${var.name}-allow-iap-ssh"
  network       = google_compute_network.vpc.id
  direction     = "INGRESS"
  priority      = 1000
  source_ranges = ["35.235.240.0/20"] # IAP TCP forwarding
  target_tags   = ["ledger"]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "allow_health_checks" {
  project       = var.project_id
  name          = "${var.name}-allow-gclb-health"
  network       = google_compute_network.vpc.id
  direction     = "INGRESS"
  priority      = 1000
  source_ranges = ["35.191.0.0/16", "130.211.0.0/22"]
  allow {
    protocol = "tcp"
  }
}

resource "google_compute_firewall" "allow_onprem" {
  count         = length(var.onprem_cidrs) > 0 ? 1 : 0
  project       = var.project_id
  name          = "${var.name}-allow-onprem"
  network       = google_compute_network.vpc.id
  direction     = "INGRESS"
  priority      = 1000
  source_ranges = var.onprem_cidrs
  allow {
    protocol = "tcp"
    ports    = ["443"]
  }
  log_config {
    metadata = "INCLUDE_ALL_METADATA"
  }
}

# ---- Cloud Router (+ optional NAT, HA VPN) ---------------------------------
resource "google_compute_router" "router" {
  project = var.project_id
  name    = "${var.name}-router"
  region  = var.region
  network = google_compute_network.vpc.id
  bgp {
    asn               = var.ha_vpn == null ? 64514 : var.ha_vpn.router_asn
    advertise_mode    = "CUSTOM"
    advertised_groups = ["ALL_SUBNETS"]
  }
}

resource "google_compute_router_nat" "nat" {
  count                              = var.enable_nat ? 1 : 0
  project                            = var.project_id
  name                               = "${var.name}-nat"
  router                             = google_compute_router.router.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"
  log_config {
    enable = true
    filter = "ALL"
  }
}

resource "google_compute_ha_vpn_gateway" "vpn" {
  count   = var.ha_vpn == null ? 0 : 1
  project = var.project_id
  name    = "${var.name}-ha-vpn"
  region  = var.region
  network = google_compute_network.vpc.id
}

resource "google_compute_external_vpn_gateway" "bank" {
  count           = var.ha_vpn == null ? 0 : 1
  project         = var.project_id
  name            = "${var.name}-bank-dc"
  redundancy_type = length(var.ha_vpn.peer_ips) > 1 ? "TWO_IPS_REDUNDANCY" : "SINGLE_IP_INTERNALLY_REDUNDANT"
  dynamic "interface" {
    for_each = var.ha_vpn.peer_ips
    content {
      id         = interface.key
      ip_address = interface.value
    }
  }
}

locals {
  tunnels = var.ha_vpn == null ? {} : {
    "0" = { secret = var.ha_vpn.shared_secret_1, cidr = var.ha_vpn.bgp_cidr_1, peer_if = 0 }
    "1" = { secret = var.ha_vpn.shared_secret_2, cidr = var.ha_vpn.bgp_cidr_2, peer_if = length(var.ha_vpn.peer_ips) > 1 ? 1 : 0 }
  }
}

resource "google_compute_vpn_tunnel" "bank" {
  for_each                        = local.tunnels
  project                         = var.project_id
  name                            = "${var.name}-bank-${each.key}"
  region                          = var.region
  vpn_gateway                     = google_compute_ha_vpn_gateway.vpn[0].id
  vpn_gateway_interface           = tonumber(each.key)
  peer_external_gateway           = google_compute_external_vpn_gateway.bank[0].id
  peer_external_gateway_interface = each.value.peer_if
  shared_secret                   = each.value.secret
  router                          = google_compute_router.router.id
  ike_version                     = 2
}

resource "google_compute_router_interface" "bank" {
  for_each   = local.tunnels
  project    = var.project_id
  name       = "${var.name}-bank-if-${each.key}"
  region     = var.region
  router     = google_compute_router.router.name
  ip_range   = "${cidrhost(each.value.cidr, 1)}/30"
  vpn_tunnel = google_compute_vpn_tunnel.bank[each.key].name
}

resource "google_compute_router_peer" "bank" {
  for_each                  = local.tunnels
  project                   = var.project_id
  name                      = "${var.name}-bank-peer-${each.key}"
  region                    = var.region
  router                    = google_compute_router.router.name
  interface                 = google_compute_router_interface.bank[each.key].name
  peer_ip_address           = cidrhost(each.value.cidr, 2)
  peer_asn                  = var.ha_vpn.peer_asn
  advertised_route_priority = 100
}
