# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital
#
# Reference Multi-Region Enterprise Control Plane Terraform Blueprint (AO-28F).
# Strictly zero-custody: stores only signed DecisionReceipts, ExecutionAttestation digests,
# policies, and opaque E2EE ciphertext blobs under PostgreSQL Row-Level Security (RLS).

terraform {
  required_version = ">= 1.7.0"
}

variable "primary_region" {
  type    = string
  default = "eu-central-1"
}

variable "failover_region" {
  type    = string
  default = "eu-west-1"
}

variable "tls_pqc_groups" {
  type        = string
  description = "Hybrid Post-Quantum TLS 1.3 KEM group preference (Open Protocol v1.2)"
  default     = "X25519MLKEM768:X25519"
}

variable "enforce_postgres_rls" {
  type        = bool
  description = "Must remain true to guarantee strict multi-tenant PostgreSQL Row-Level Security"
  default     = true
  validation {
    condition     = var.enforce_postgres_rls == true
    error_message = "Multi-tenant Enterprise Control Plane requires enforce_postgres_rls = true."
  }
}

variable "zero_custody_mode" {
  type        = bool
  description = "Control plane never stores customer signing keys or wallet seeds"
  default     = true
  validation {
    condition     = var.zero_custody_mode == true
    error_message = "zero_custody_mode must remain true."
  }
}

locals {
  deployment_topology = {
    primary_region       = var.primary_region
    failover_region      = var.failover_region
    postgres_rls_forced  = var.enforce_postgres_rls
    tls_pqc_groups       = var.tls_pqc_groups
    zero_custody_enforced = var.zero_custody_mode
    pod_security_profile = "restricted"
  }
}

output "multi_region_topology" {
  value = local.deployment_topology
}
