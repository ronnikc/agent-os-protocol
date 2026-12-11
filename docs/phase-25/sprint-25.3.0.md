<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 25.3.0 — Full 4-Language Open Protocol `v1.1` + `DelegationChain` Parity & `crates.io` Publishing (`AO-25D`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Bring the **Go** (`sdks/go/agentosbridge`) and **Rust** (`sdks/rust/agent-os-bridge`) governance bridges to 100% byte-identical parity with TypeScript and Python across **Open Protocol `v1.1`** (`workload_identity`, `vop_close_match`, fail-closed `pq_cosignature` guard) and **hierarchical `DelegationChain` verification**, while shipping a production-ready `publish-rust` (`crates.io`) workflow job in `.github/workflows/publish-sdk.yml` and clean Go sub-module release documentation.

## Deliverables

1. **Go Bridge Upgrade (`sdks/go/agentosbridge/`):**
   - Add Open Protocol `v1.1` support matching all 6 `spec/v1.1/vectors/` golden vectors:
     - `workload_identity` claim verification + `WAG_CANNOT_REPLACE_HUMAN_RECEIPT` guard.
     - `vop_close_match` metadata support in receipt verification.
     - Fail-closed `pq_cosignature` guard (`PQ_VERIFIER_UNAVAILABLE` when a hybrid PQ co-signature is present without a registered verifier).
   - Add hierarchical `DelegationChain` verifier (`VerifyDelegationChain`): strict subset attenuation (`DELEGATION_ATTENUATION_VIOLATION`), `maxDelegationDepth` cap (`DELEGATION_DEPTH_EXCEEDED`), cascading revocation (`DELEGATION_CHAIN_REVOKED`), and `RootHumanDid` extraction.
   - Expanded `go test ./...` and `go vet ./...` unit tests covering all `v1.0` + `v1.1` + `DelegationChain` positive and negative vectors.
2. **Rust Bridge Upgrade (`sdks/rust/agent-os-bridge/`):**
   - Mirror the exact same Open Protocol `v1.1` (`workload_identity`, `vop_close_match`, fail-closed `pq_cosignature` guard) and `DelegationChain` verifier (`verify_delegation_chain`) in `src/lib.rs` with zero new heavy dependencies.
   - Complete `crates.io` package metadata in `sdks/rust/agent-os-bridge/Cargo.toml` (`readme`, `homepage`, `documentation`, `keywords`, `categories`, `include`) + `sdks/rust/agent-os-bridge/README.md`.
   - Verify clean packaging via `cargo test --locked` and `cargo package --locked --allow-dirty`.
3. **Python Bridge Alignment Check (`sdks/python/agent_os_bridge/`):**
   - Ensure Python offline verifier matches the exact same `v1.1` + `DelegationChain` + `PQ_VERIFIER_UNAVAILABLE` refusal semantics byte-for-byte with TypeScript, Go, and Rust.
4. **Automated `crates.io` Workflow Job & Go Sub-Module Guide:**
   - Add `publish-rust` job to `.github/workflows/publish-sdk.yml`:
     - Runs `cargo test --locked` and `cargo package --locked` on `sdks/rust/agent-os-bridge`.
     - Uploads `.crate` artifact and attaches it to the GitHub Release on `v*.*.*` tags.
     - Publishes `agent-os-protocol-bridge` to `crates.io` on `v*.*.*` tags using `secrets.CARGO_REGISTRY_TOKEN` (idempotent version check via crates.io index/API; skips cleanly with an explicit warning if `CARGO_REGISTRY_TOKEN` is not configured yet).
   - Document exact team setup steps for `crates.io` (`CARGO_REGISTRY_TOKEN` GitHub Actions secret + crate ownership) and Go sub-module tag publishing (`git tag sdks/go/agentosbridge/vX.Y.Z`).
5. **Upgraded 4-Language Conformance Gate (`agent-os/scripts/verify-polyglot-conformance.ts`):**
   - Executes all `spec/v1/` (18 vectors), `spec/v1.1/` (6 vectors), and `DelegationChain` tests across TS, Python, Go, and Rust, verifying 100% byte-identical outputs and emitting a structured 4-Language Conformance Matrix summary.

## Exit Criteria

- `npm run verify-polyglot-conformance`, `npm run verify-delegation-chains`, `go test ./...`, `cargo test --locked`, and `cargo package --locked` pass on Ubuntu and Windows CI.
- `.github/workflows/publish-sdk.yml` YAML validates cleanly and `publish-rust` dry-run succeeds without requiring `CARGO_REGISTRY_TOKEN`.
