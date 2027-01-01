<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 60.0.2 — Tiered Local Routing, Target-Verifier Rollback & Open Prefix/KV-Continuity Bridge

- **Branch:** `sprint/60.0.2-tiered-router-and-kv-bridge` (stacked on `60.0.1`)
- **Primary Deliverables:**
  - `packages/providers/src/local-tiered-router.ts` (exported from `packages/providers/src/index.ts`)
  - `agent-os/scripts/panel-routes/phase60-local-compositor-routes.ts` mounted at `/api/workbench/phase60/*` in `agent-os/scripts/agent-os-panel-server.ts`
  - `agent-os/scripts/verify-phase60-tiered-router.ts` (`npm run verify-phase60-tiered-router`)
- **Mandatory Acceptance & Integration Cases:**
  1. Fast small-model drafts (text, tool calls, structured JSON) stay strictly private until the trusted large target-verifier confirms them; mismatches roll back cleanly to the trusted large target before any downstream effect.
  2. Open `PrefixKvContinuityAdapter` interface with graceful fallback on unmodified engines (`exact_prefix_fallback` / `unsupported`) while preserving the trusted target path when a draft or cache entry is unusable.
  3. Cache entries isolated strictly by canonical 8-tuple `(tenant, project, principal, policyEpoch, model, tokenizer, parameters, exactOrderedInput)` with immediate invalidation on revocation, policy epoch change, or model change; verified with prefix mismatch and a second tenant sending the identical prompt (`0` cross-tenant exposure, `0` cached authority reuse).
  4. Real host-measured TTFT recording `firstVerifiedTokenMs` separately from `draftGenerationMs`, `tokensPerSec`, `peakRssBytes`, `gpuMemoryStatus: 'unavailable'` without live sensor, `sharedMemoryCountedOnce: true`, and `noUniversalChipClaim: true`.
  5. Desktop Workbench `/api/workbench/phase60/*` paired operator auth, `Cache-Control: private, no-store`, Browse-Only `$0` default, and zero leaked tokens or raw host paths.
