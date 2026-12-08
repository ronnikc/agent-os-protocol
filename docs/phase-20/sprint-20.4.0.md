<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 20.4.0 — Cross-Language Governance Bridges (Go + Rust) & Polyglot Conformance (`AO-20E`)

## Goal
Expand Agent OS Protocol's universal external agent bridge from TypeScript & Python to **Go** and **Rust**, proving byte-identical canonical JSON and SHA-256 `terms_digest` / `DecisionReceipt` conformance across all 4 languages without slowing down Node-only local `verify-all` runs.

## Deliverables
1. **Zero-Dependency Go Bridge (`sdks/go/agentosbridge/`):**
   - Pure Go 1.22+ stdlib (`crypto/ed25519`, `crypto/sha256`, `encoding/json`, `net/http`) implementing canonical JSON, `ComputeTermsDigest`, `VerifyDecisionReceipt`, zero-server `LocalGovernanceBridge`, and Lobby/Panel HTTP client + `go test` conformance test against `spec/v1/vectors/conformance-vectors-v1.json`.
2. **Minimal Rust Bridge (`sdks/rust/agent-os-bridge/`):**
   - Clean Cargo library crate implementing canonical JSON, `compute_terms_digest`, zero-server `LocalGovernanceBridge`, refusal ledger, and offline audit bundle hashing + `cargo test` conformance test wired into `.github/workflows/verify-desktop-rust.yml`.
3. **Polyglot Conformance Verification (`agent-os/scripts/verify-polyglot-conformance.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Always validates TS + Python live parity and static Go/Rust crate manifests against `spec/v1/vectors/conformance-vectors-v1.json`, runs `go test` automatically whenever `go` is present on PATH (plus a dedicated lightweight CI job), while Rust runs in `verify-desktop-rust.yml`.
