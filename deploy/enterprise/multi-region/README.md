<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Multi-Region High-Availability Enterprise Blueprints (`AO-28F`)

Production reference blueprints for deploying the **Agent OS Protocol Hosted Control Plane** across two or more regions (e.g., `eu-central-1` + `eu-west-1`) with:

- **Zero-Custody Boundary:** Control-plane pods hold zero customer signing keys, wallet seeds, or workspace source secrets (`ZERO_CUSTODY_SECRET_REJECTED`).
- **PostgreSQL Row-Level Security (RLS) Active-Standby Failover:** Enforces `FORCE ROW LEVEL SECURITY` on all tenant tables (`agent_os_tenant_members`, `agent_os_tenant_records`) with regional read replicas and advisory-lock fencing (`PostgresStateCoordinator`).
- **Post-Quantum Hybrid Transport (`X25519MLKEM768`):** TLS 1.3 hybrid key exchange terminated at the ingress gateway (`deploy/enterprise/tls-pqc-ingress.conf`).
- **Rootless Hardened Pods:** Kubernetes `restricted` PodSecurity (`runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`).

## Files
- [terraform/main.tf](terraform/main.tf) — Regional PostgreSQL RLS cluster, encrypted failover replica, and multi-region Kubernetes ingress variables.
- [helm-values-multi-region.yaml](helm-values-multi-region.yaml) — Production Helm override values for `deploy/helm/agent-os-lobby/`.
