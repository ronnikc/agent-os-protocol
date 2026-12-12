<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 27.5.0 (`AO-27F`) — Real Browser-Side FIPS-204/205 Verification, Conformance CLI & Phase 27 E2E

## Objective
Upgrade Browser Auditor Portal and `/try/#pqc` to verify real NIST FIPS-204 `ML-DSA-65` and FIPS-205 `SLH-DSA-SHA2-128s` signatures offline in-browser, upgrade the `@agent-os-protocol/conformance` CLI to support `--v1.2`, and lock Phase 27 end-to-end verification into CI.

## Deliverables
- Self-contained zero-CDN browser verifier bundle (`apps/auditor-portal/pq-browser-verifier.mjs`) powered by `@noble/post-quantum` wired into `apps/auditor-portal/verifier.mjs` and `apps/website/try/index.html` (`/try/#pqc`).
- Upgrade `packages/conformance/src/cli.ts` to support `--v1.2` conformance verification emitting deterministic SHA-256 compliance reports.
- `agent-os/scripts/verify-phase27-e2e.ts` (`npm run verify-phase27-e2e` wired into `verify-all`) + `docs/phase-27/release-evidence.md`.
