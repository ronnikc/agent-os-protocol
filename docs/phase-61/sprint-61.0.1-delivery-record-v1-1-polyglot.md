<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 61.0.1 — Backward-Compatible Delivery Record `v1.1` Across All 5 Offline Readers (`V9-20`)

**Branch:** `sprint/61.0.1-delivery-record-v1-1-polyglot` (stacked on `61.0.0`)

## Deliverables
- Author pinned conformance corpus `spec/conformance/delivery-record-v1.1.json` (keeping all 18 original `v1.0` vectors in `spec/conformance/delivery-record-v1.json` 100% untouched).
- Implement exact `v1.0` + `v1.1` schema dispatch, duplicate-key detection, size/depth/numeric bounds, closed-object checks, unsigned/stripped extension refusal, migration lineage checks, distinct Ed25519 consensus vote verification, local compositor provenance checks, and non-fallback enforcement identically across:
  1. TypeScript (`packages/protocol-core/src/{delivery-record,delivery-record-verifier}.ts` + CLI `agent-os verify-delivery`)
  2. Zero-dependency Python (`sdks/python/agent_os_bridge/agent_os_bridge/delivery_record.py`)
  3. Go (`sdks/go/agentosbridge/sdk_v2.go` + `sdk_v2_test.go`)
  4. Rust (`sdks/rust/agent-os-bridge/src/sdk_v2.rs`)
  5. Air-gapped browser `/verify/` (`apps/website/verify/verifier.js` & `index.html`, following Modern Web Guidance & strict CSP `connect-src 'none'`)
- Verify all 5 readers offline at a fixed reference time via `agent-os/scripts/verify-phase61-delivery-v1-1.ts`.
