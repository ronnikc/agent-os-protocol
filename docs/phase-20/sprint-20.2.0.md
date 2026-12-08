<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 20.2.0 — Enterprise Fleet Control Plane & Self-Hosted Docker / Helm Kit (`AO-20C`)

## Goal
Deliver turnkey, security-hardened enterprise deployment artifacts (rootless Docker + Compose + Kubernetes Helm Chart) paired with cryptographically signed org-wide policy distribution and a fleet-wide emergency kill-switch — strictly preserving non-custodial local signing.

## Deliverables
1. **Hardened Self-Hosted Enterprise Kit (`deploy/enterprise/`, `deploy/helm/agent-os-lobby/`):**
   - Multi-stage rootless (`USER 10001`), read-only-rootfs Dockerfiles for `lobby-server` and `website`, plus `docker-compose.enterprise.yml` (Lobby + Postgres + Redis + OTel Collector).
   - Production Helm Chart (`Chart.yaml`, `values.yaml`, Deployment, Service, Ingress, HPA, PDB, NetworkPolicy) enforcing `restricted` PodSecurity, `/health` probes, and `/metrics` scraping.
2. **Signed Org Fleet Policy Distributor (`packages/lobby-server/src/org-policy-distributor.ts`):**
   - Ed25519/ES256-signed `OrgFleetPolicyEnvelope` baselines (mandatory `PolicyRuleSet`, allowed model providers, minimum OS/Browser sandbox tier, max delegation depth, `FLEET_EMERGENCY_HALT` kill-switch).
   - Offline signature verification on workstations before applying org constraints; rejects forged/downgraded envelopes fail-closed.
3. **Verification (`agent-os/scripts/verify-enterprise-fleet.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Lints Dockerfiles (non-root, multi-stage, zero secrets) & Helm chart templates, proves signed `OrgFleetPolicyEnvelope` distribution, tamper/rollback rejection, `FLEET_EMERGENCY_HALT` immediate execution stop, and non-custodial invariant (org admin cannot forge employee `DecisionReceipt`s).
