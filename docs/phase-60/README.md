<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 60 (`v8.5.0`) — Unified Local Inference Compositor & Cross-Engine Control Plane

**Target Release:** `v8.5.0` (fifth of seven releases on the [`v8.1.0 → v9.0.0` Roadmap](../roadmap-v8.1-to-v9.0.md))  
**Released Baseline:** `v8.4.0` @ `2474caae` (Release `53118261778` `13/13` PASS incl. `Verify publication is complete`) + `main` @ `3ff43d27` (PR `#939` post-publication download manifest & `SHA256SUMS.txt` sync, `13/13` CI PASS, live `Deploy sites` `53123991639` `10/10` PASS, live `https://agent-os-protocol.com/download/release-manifest.json` serving `8.4.0`)  
**Delta (`v8.4.0` → `main`):** Strictly PR `#939` (`3ff43d27`, post-publication download manifest & `SHA256SUMS.txt` sync).  
**Version Freeze:** Root `package.json` remains **`8.4.0`** throughout Sprints `60.0.0`–`60.0.3` and Astra independent review (`60.0.4`) until separate explicit Owner release authorization.  
**Traceability:** `V9-18`, `V9-19`, `V9-24`, `E60-01`–`E60-06`

---

## 1. Product Goal & Core Invariants

Unify local silicon behind one governed OpenAI-compatible loopback gateway (**`agent-os serve-local`**) so Desktop Projects, external coding CLIs, and local tools share one strict control plane across unmodified local engines without silent cloud spillover, hidden ambient permissions, or unverified draft leaks:

1. **Unified Local Gateway (`V9-18`, `60.0.1`):**
   - Ships `packages/providers/src/local-inference-compositor.ts` + `agent-os serve-local` (`bin/agent-os.mjs` → `agent-os/scripts/serve-local-cli.ts`).
   - Bounded allowlist discovery across unmodified local engines (`ollama`, `lmstudio`, `llamacpp`, `vllm`, `sglang`, `mlx`, `unsloth`) probing read-only capability endpoints **without** sending prompts, bearer tokens, or secrets.
   - **Discovery alone never authorizes an engine:** discovered engines stay `discovered_untrusted` until explicitly enrolled/configured by the operator (or via documented `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES` / operator config).
   - **Strict `127.0.0.1` loopback-only default binding:** unapproved non-loopback bind attempts fail closed (`403 NON_LOOPBACK_BIND_FORBIDDEN`). LAN exposure requires explicit opt-in (`AGENT_OS_SERVE_LOCAL_LAN_OPT_IN=1` / `lanOptIn: true`), authenticated encrypted transport (`https` TLS cert + key), and scoped client enrollment — failing closed on any incomplete LAN setup.
   - **Client authentication even on loopback:** authenticates every caller via SHA-256 constant-time token verifiers (never storing plaintext tokens in logs/telemetry), enforces `Host` allowlists, browser `Origin` allowlists, per-client scopes (`local:models`, `local:infer`, `local:telemetry`, `local:admin` — strictly separate from `metered:cloud`), request body size caps (`413`), and sliding-window rate limits (`429`).
   - **Outbound SSRF, redirect & credential isolation:** validates the actual destination on every outbound connection (blocking non-loopback/lookalike/metadata hosts and embedded credentials), refuses HTTP `3xx` redirects (`redirect: 'manual'`), and **never** forwards front-door client credentials or unrelated headers to backend engines.
   - **`local_only` project boundary:** `local_only` projects cannot route to LAN or metered cloud providers and fail closed with **`503 LOCAL_ENGINE_UNAVAILABLE`** when all enrolled local engines are unavailable.
   - **Pinned per-engine capability matrix:** explicitly pins per-engine/per-endpoint support for `modelIdentity`, `streaming`, `cancellation`, `toolCalls`, `structuredOutput`, `usageReporting`, and `unsupportedFields` — explicitly rejecting unsupported request semantics (`400`/`422 UNSUPPORTED_ENGINE_CAPABILITY`) rather than silently dropping fields.
   - **OpenAI-compatible front door + honest drain/failover:** serves `/v1/models`, `/v1/chat/completions`, `/v1/responses`, `/health`, and `/telemetry` with streaming SSE, client abort cancellation, per-request timeout, and health/drain failover across healthy enrolled local engines — **never** silently retrying partial or ambiguous responses after streaming or side-effecting dispatch has started.
2. **Tiered Local Routing, Target-Verifier Rollback & Prefix/KV-Continuity Bridge (`V9-19`, `60.0.2`):**
   - Ships `packages/providers/src/local-tiered-router.ts` and Desktop Workbench routes `/api/workbench/phase60/*` (`agent-os/scripts/panel-routes/phase60-local-compositor-routes.ts`).
   - **Private-until-verified tiered routing:** fast small-model drafts (text, tool calls, and structured JSON results) remain strictly private until the trusted large target-verifier confirms them. Any schema, tool-name/argument, digest, or policy mismatch discards the draft cleanly and rolls back to the trusted target path **before** any downstream effect or caller emission.
   - **Open Prefix/KV-Continuity adapter contract (`docs/phase-60/prefix-kv-adapter-v1.md`):** provides a clean adapter interface with graceful exact-prefix-ordered fallback on unmodified engines (`unsupported` adapters stay explicitly labeled).
   - **Strict 8-key cache isolation & instant invalidation:** isolates every Prefix/KV cache entry strictly by canonical digest of `(tenant, project, principal, policyEpoch, model, tokenizer, parameters, exactOrderedInput)` — invalidating immediately on revocation, policy epoch rotation, or model change (`0` cross-tenant exposure, `0` cached authority reuse, verified with prefix mismatch and a second tenant sending the exact identical prompt).
   - **Honest host-measured telemetry:** records **`firstVerifiedTokenMs`** separately from **`draftGenerationMs`**, host `tokensPerSec`, `peakRssBytes`, `gpuMemory` (`unavailable` when no real sensor exists), `sharedMemoryCountedOnce: true`, and `noUniversalChipClaim: true`.
3. **Desktop Local Compositor Panel, Tray/Footer Telemetry, `agent-os doctor` & Chrome CDP (`V9-18`, `V9-19`, `60.0.3`):**
   - Ships `apps/workbench-ui/src/views/LocalCompositorPanel.tsx` integrated into `DeviceAndModelView.tsx`, compact Local Compositor indicator in `ProcessFlowCanvas.tsx` footer, `apps/desktop/src-tauri/src/tray.rs` local compositor telemetry field (`Local compositor: unavailable` when absent), and `agent-os doctor` local compositor readiness inspection.
   - Explicitly separates **supported engines**, **actual measured host tuples**, **unsupported adapters**, and **untested physical devices** (zero inline `style=`, strict CSP, `0px` overflow at `1440×900` and `390×844`, `0` console/CSP errors).
   - Wires unified `npm run verify-phase60` (`60.0.1` + `60.0.2` + `60.0.3`) at the front of `verify-all` while keeping `package.json` pinned at **`8.4.0`**.

## 2. Linear R-35 Sprint Stack
- `60.0.0` (`sprint/60.0.0-baseline-and-spec`): Baseline contract, `local-compositor-v1.schema.json`, `prefix-kv-adapter-v1.md`, `operator-setup.md`, traceability matrix, and 6-class evidence register.
- `60.0.1` (`sprint/60.0.1-serve-local-gateway`): `packages/providers/src/local-inference-compositor.ts`, `agent-os/scripts/serve-local-cli.ts`, `bin/agent-os.mjs serve-local`, and `agent-os/scripts/verify-phase60-serve-local.ts`.
- `60.0.2` (`sprint/60.0.2-tiered-router-and-kv-bridge`): `packages/providers/src/local-tiered-router.ts`, Desktop Workbench routes `phase60-local-compositor-routes.ts`, and `agent-os/scripts/verify-phase60-tiered-router.ts`.
- `60.0.3` (`sprint/60.0.3-compositor-ui-doctor-and-cdp`): `LocalCompositorPanel.tsx` in `DeviceAndModelView.tsx`, `ProcessFlowCanvas.tsx` footer indicator, `tray.rs` telemetry parity, `agent-os doctor` compositor checks, `verify-phase60-compositor-ui.ts`, and unified `verify-phase60.ts` prepended to `verify-all`.
- `60.0.4` (`sprint/60.0.4-review-remediation`): Independent Astra audit, consolidated remediation PR, and separately authorized `release/v8.5.0`.

## 3. Preserved Boundaries
- Locked `docs/phase-38/`–`docs/phase-42/` and Draft PRs `#647` & `#781` remain untouched.
- Parallel signing tracks and physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (`O1`–`O8`, `V9-24`) remain honestly `Pending`.
