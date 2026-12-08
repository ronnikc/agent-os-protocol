<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 17.4.0 — Supply-Chain Hygiene, Node 24 Actions, CycloneDX SBOM & Chaos Resilience Suite (`AO-17E`)

## Goal
Harden Agent OS Protocol's release supply chain and runtime fault tolerance: remediate transitive `npm audit` findings, upgrade GitHub Actions to Node 24-ready versions, emit CycloneDX 1.5 SBOM artifacts on release, and ship an automated Chaos & Resilience verification suite.

## Deliverables
1. **Dependency Hygiene & Node 24 GitHub Actions:**
   - Resolve fixable transitive `npm audit` vulnerabilities cleanly via `package.json` / lockfile updates without breaking SDKs or CI.
   - Upgrade `.github/workflows/*.yml` action pins (`actions/checkout`, `actions/setup-node`, `actions/upload-artifact`, `actions/download-artifact`) off deprecated Node 20 runners.
2. **Zero-Dependency CycloneDX 1.5 SBOM Generator (`scripts/generate-sbom.mjs`):**
   - Deterministically generates `agent-os-sbom.cdx.json` (`CycloneDX` `1.5`, `pkg:npm/...` PURLs, Apache-2.0 metadata, component SHA hashes) from `package-lock.json` and workspace packages; wired into `npm run generate-sbom` and `.github/workflows/release-desktop.yml`.
3. **Chaos & Resilience Verification Gate (`agent-os/scripts/verify-chaos-resilience.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Fault-injection tests verifying:
     1. SQLite WAL `BackgroundAgentRunner` simulated mid-run crash recovery without duplicating completed steps.
     2. `PostgresStateCoordinator` advisory-lock contention rollback & clean recovery after lock release.
     3. `EnterpriseSiemDispatcher` transient 503 collector outage recovery with retry & zero secret leakage.
     4. `FacilitatorRegistry` `429` cap exhaustion failover to `seller-prepaid-fees` (`feesUrl`) and `self-hosted`.
     5. Runaway confined child process killed cleanly on timeout + CycloneDX SBOM schema verification.
