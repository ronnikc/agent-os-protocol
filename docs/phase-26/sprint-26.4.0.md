<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 26.4.0 — Polyglot Optional PQC Companion Packages (Go, Rust & Python) + Dynamic Version Resolution (`AO-26E`)

[Phase 26 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Bring **real NIST FIPS-203/204/205 Hybrid PQC verification** to Go, Rust, and Python via opt-in companion packages that pass all `spec/v1.2/` golden vectors byte-for-byte with zero dependency advisories — while keeping core Go (`0` deps), Python (`dependencies = []`), and Rust bridges lean — and eliminate hardcoded release version drift in Panel/CLI code.

## Deliverables

1. **Go Optional Companion Module (`sdks/go/agentosbridge-pq/`):**
   - Built on Go stdlib `crypto/mlkem` (FIPS-203) + `github.com/cloudflare/circl/sign/mldsa/mldsa65` & `slhdsa` (FIPS-204/205).
   - Implements `PqVerifier` callback plugged cleanly into `agentosbridge.LocalGovernanceBridge`, passing all `spec/v1.2/` golden vectors with **0 `govulncheck` CVEs** (wired into `verify-go-sdk.yml` & `security-audit.yml`).
   - Core `sdks/go/agentosbridge` remains 100% zero-dependency stdlib (Go 1.22+).
2. **Rust Optional Companion Crate (`sdks/rust/agent-os-protocol-pq/`):**
   - Built on RustCrypto `ml-dsa` (FIPS-204) + `ml-kem` (FIPS-203), passing all `spec/v1.2/` golden vectors with **0 RustSec `cargo audit` advisories** (wired into `verify-desktop-rust.yml` & `security-audit.yml`).
   - Core `sdks/rust/agent-os-bridge` remains minimal on `ed25519-dalek 3`.
3. **Python Optional `[pq]` Extra (`sdks/python/agent_os_bridge/`):**
   - Adds `[project.optional-dependencies] pq = [...]` and `PqVerifier` hook in `LocalGovernanceBridge` / `verify_decision_receipt`, passing `spec/v1.2/` vectors when `[pq]` is installed and failing closed (`PQ_VERIFIER_UNAVAILABLE`) when absent — keeping base `dependencies = []`.
4. **Dynamic Runtime Version Resolution (`R26-08`):**
   - Add shared `getRuntimeVersion()` reading root `package.json` once and use it in `agent-os/scripts/panel-routes/ops-routes.ts`, `setup-routes.ts`, `audit-cli.ts`, `concordium-contract-cli.ts`, `roster-audit-cli.ts`, and `packages/relay/src/acp-server.ts` so future release PRs never experience hardcoded version drift.

## Exit Criteria

- `npm run verify-polyglot-conformance`, dual-OS `go-test` (including `agentosbridge-pq`), dual-OS `rust-check` (including `agent-os-protocol-pq`), and all 4 jobs in `security-audit.yml` pass 100% green with zero new ignores.
