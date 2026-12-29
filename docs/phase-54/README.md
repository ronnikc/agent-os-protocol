<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 54 (`v7.7.0`) — Daily-Driver Flow, Multi-Machine Queues, Inline Visual Markup, Fast Local Dictation & Mobile Speed

**Anchored Baseline:** Live published `v7.6.0` (`c16c0268`, PRs `#873`–`#879`, `Release` `52426987825`, `Deploy sites` `52435610035`)  
**Roadmap Reference:** [`docs/roadmap-v7.1-to-v8.0.md`](../roadmap-v7.1-to-v8.0.md) (`P22`–`P27`)  
**Operator Setup:** [`docs/phase-54/operator-setup.md`](operator-setup.md) · [`Traceability Matrix`](traceability-matrix.csv) · [`Evidence Register`](evidence-register.csv)

---

## 1. User Outcome

Make daily work across multiple AI subscriptions, multiple paired machines, laptop, and phone (`390px`) feel fast and cohesive without weakening a single governance, privacy, or honesty boundary:

1. **Multi-Machine Coordinator Priority Queues & Load Balancing (`P22`):** Coordinator / Root Threads steer live prioritized queues across multiple paired `local_desktop`, `direct_lan`, `wireguard_mesh`, `remote_gpu_node`, and `hosted_relay` nodes (supporting `code_work`, `batch_render`, `non_code`, and `verification`) with per-node utilization, explicit operator reprioritization, unauthenticated-peer refusal, hard `local_only` blocking, and atomic `409 WORK_UNIT_FENCED` failover rebalancing without duplicate execution.
2. **Cross-Provider Tool Discovery Conformance Gate (`P23`):** Expands Phase 49 task-scoped tool-manifest hygiene into a permanent multi-runtime conformance suite (`codex-cli`, `claude-cli`, `antigravity-agy`, `local-ollama`, `local-llama-cpp`) verifying 100% presence of all 6 immutable governance gates, bounded schema overhead, `local_only` filtering, and structured non-bypassing recovery hints.
3. **Direct In-Thread Image & Screenshot Markup (`P24`):** 1-click inline HTML5 `<canvas>` annotation (`arrow`, `box`, `callout`, `crop`) directly on images and Playwright screenshots inside Desktop Threads and Hosted Threads — posting verified, secret-scrubbed PNG artifacts straight back as a follow-up without downloading or re-attaching (strict CSP, zero external libraries, strict MIME allowlist blocking SVG XSS, cancel preserves unsent composer draft).
4. **Fast Local-First Dictation & Optional Hideable Quick-Dictate Widget (`P25`):** Pluggable low-latency local ASR backends (`127.0.0.1` loopback HTTP speech server / browser Web Speech) with hard fail-closed `403 LOCAL_ONLY_ASR_CLOUD_BLOCKED` blocking outbound audio when local-only ASR is enabled, optional non-blocking text cleanup evaluated on BOTH raw and cleaned transcripts so cleanup can never mask a privileged verb, optional hideable Desktop quick-dictate widget/hotkey (OFF by default), cancel preserving composer drafts, honest host-measured latency telemetry, and immutable `VOICE_CANNOT_SIGN`.
5. **Laptop (`1440px`) & Mobile (`390px`) Speed Budgets + Mobile Quota/Usage Parity (`P26`, `P27`):** Mirror the canonical `CanonicalDecisionSummary` provider quota, reset-window, and spend summary (`reported` / `estimated` / `stale` / `unavailable`) directly in Hosted Panel (responsive `390px`) and Mobile Companion under live 6-role RBAC, while measuring and gating real cold/warm interactive latency budgets (`threadSwitchMs`, `streamBatchRenderMs`, `mobileQuotaRenderMs`, `0px` horizontal overflow) honestly with zero unverified blanket speed claims.

## 2. Linear R-35 Sprint Plan

| Sprint | Branch | Scope | Verification Gate |
|---|---|---|---|
| **54.0.0** | `sprint/54.0.0-baseline-docs` | Phase 54 specification, traceability matrix, 6-class evidence register & operator setup guide | Docs + CSV integrity |
| **54.0.1** | `sprint/54.0.1-multimachine-queues-and-tool-discovery` | `MultiMachineCoordinatorQueue` (`P22`), cross-provider Tool Discovery Conformance Gate + `spec/conformance/tool-discovery-v1.json` (`P23`) | `npm run verify-phase54-queue-and-discovery` |
| **54.0.2** | `sprint/54.0.2-local-dictation-and-inline-markup` | Local-first ASR & optional hideable Quick-Dictate policy/widget (`P25`), strict-CSP inline `<canvas>` image markup validator & Desktop Workbench UI + Tauri tray toggle (`P24`) | `npm run verify-phase54-dictation-and-markup` |
| **54.0.3** | `sprint/54.0.3-mobile-quota-parity-speed-budgets-and-ui` | Desktop & Hosted routes (6-role RBAC), Hosted Thread inline markup (`P24`), Mobile `390px` & Companion quota/usage parity (`P26`), interactive speed budget harness (`P27`), real `1440px` & `390px` Chrome CDP suite, `verify-phase54` in `verify-all` | `npm run verify-phase54` |
| **54.0.4** | Independent Astra Review | Independent Phase 54 audit, consolidated remediation PR, and separately authorized `v7.7.0` release | Full CI + Astra sign-off |

## 3. Non-Negotiable Safety, Privacy & Honesty Invariants

- **Local-Only & Peer Auth (`P22`):** `local_only: true` Projects refuse dispatch to any non-local node (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`, `0` outbound bytes). Unauthenticated or revoked LAN/WireGuard/relay peers fail closed (`403 UNAUTHENTICATED_PEER_REFUSED`, `403 NODE_REVOKED`). Public queue snapshots never expose `leaseToken`s.
- **No Silent Scope Expansion (`P23`):** All 6 `IMMUTABLE_GOVERNANCE_TOOLS` remain `removable: false` (`403 GOVERNANCE_GATE_NON_REMOVABLE`). Tool recovery hints always set `policyBypassed: false`.
- **Safe Inline Markup (`P24`):** Strict PNG/JPEG/WebP allowlist (no SVG), bounded size (`<= 8 MiB`) and coordinates, verified real PNG magic header & SHA-256 binding to `threadId` + `sourceSha256`, secret/injection scrubbing on callout text, and zero loss of unsent composer drafts on cancel.
- **Local-First Audio & Immutable `VOICE_CANNOT_SIGN` (`P25`):** `localOnlyAsr: true` blocks all cloud audio (`403 LOCAL_ONLY_ASR_CLOUD_BLOCKED`, `bytesSentOffDevice: 0`). Non-blocking cleanup checks privileged verbs on BOTH raw and cleaned transcripts with NFKC normalization. Quick-Dictate widget and global hotkey default strictly OFF and never sign or auto-submit approvals.
- **Truthful Quota & Measured Latency (`P26`, `P27`):** Missing provider reset headers stay `freshness: 'unavailable'` (`value: null`); expired cache degrades to `'stale'`. Interactive latency reports publish actual measured host timings (`noUniversalSpeedClaim: true`) while physical LAN/WireGuard multi-machine setups, real hardware ASR latency, and deferred physical laptop checks (`O1`–`O8`) remain honestly `Pending`.
