<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 51 (`v7.4.0`) — Offload Heavy Builds & Tests to One Paired Node

**Base Release:** `v7.3.0` (`c382130136195ebd9a6750c8db3b729e4e9254bf`, published & live across all 3 origins)  
**Target Minor Release:** `v7.4.0`  
**Roadmap Reference:** `docs/roadmap-v7.1-to-v8.0.md` — Phase 51 (`P10`, `P11`, `P12` time-boxed experiment, `P20` incremental indexing, `P22` unified Machines & Environments UI)

## User Outcome
Pair one owner-controlled Linux execution node (spare workstation, mini-PC, or VM) to run heavy builds, test suites, and Playwright/browser checks off the operator's laptop while keeping long-lived repo credentials, wallet keys, and broad network egress off the node — managed through one unified **Machines & Environments** surface supporting direct LAN / private WireGuard mesh VPN Ed25519 pairing as first-class alongside opt-in Hosted Relay.

## Non-Negotiable Security & Honesty Invariants
1. **Operator-Owned Out-of-Checkout State & Ed25519 Pinning (`P11`):**
   - Paired-node registry, Ed25519 public key pins, pinned runner image digests (`repo@sha256:<64hex>`), and resource ceilings live in an operator-owned private state directory outside the workspace (`0700` on POSIX).
   - Unpinned runner image tags (`:latest`, mutable tags) fail closed (`400 UNPINNED_RUNNER_IMAGE`).
   - Caller-supplied actor/owner fields in HTTP bodies are ignored; pairing, policy approval, and revocation bind strictly to the authenticated operator session or Hosted RBAC identity.
2. **Zero Long-Lived Credentials on Remote Nodes (`P10`, `P11`):**
   - Long-lived GitHub tokens, wallet keys/mnemonics, provider API keys, and `.env` secrets are never mounted on or transferred to a paired execution node (`403 REMOTE_NODE_SECRET_FORBIDDEN`).
   - Every outgoing snapshot + dirty diff requires an explicit human-reviewed `reviewedDiffDigest` over the base fingerprint, verifier and exact overlay and fails closed on secret-shaped content or symlink escapes BEFORE any network transfer (`403 UNREVIEWED_OR_SECRET_DIFF_BLOCKED`).
3. **Hard `local_only` Boundary (`P10`, `P11`, `P22`):**
   - Remote node execution is always visually and structurally distinct from on-device `local_only` execution.
   - A `local_only` Project or a Project without explicit human-approved remote offload policy fails closed (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`) with `0` outbound bytes transferred.
4. **Atomic Fencing, Revocation & Orphan Cleanup (`P10`, `P11`):**
   - Each offloaded work-unit attempt is bound to `(operationId, assignmentRevision, attemptId, leaseToken, nodeId, nodeEpoch)`.
   - Disconnecting or revoking a node mid-job lets the operator reassign the unit to local Desktop or another paired node with an incremented revision and fresh lease token; any late completion payload from the revoked/disconnected node is rejected fail-closed (`409 WORK_UNIT_FENCED`) and triggers mandatory orphan workspace cleanup.
5. **Honest Turnaround, Indexing & Experiment Telemetry (`P10`, `P12`, `P20`):**
   - Turnaround reporting separates snapshot transfer, cache hit/miss (`warm` vs `cold`), queue delay, execution, teardown, and local baseline comparison + laptop CPU/RAM saved — tagging absent baselines explicitly as `'unavailable'` (never fabricated `$0` or `0%`).
   - File-aligned incremental repo indexing (`P20`) measures real cold vs warm TTFA, peak RSS, and disk I/O bytes on representative repos (no universal flat-VRAM claims).
   - Embedded micro-sandbox evaluation (`P12`) is a strictly time-boxed, non-blocking experiment comparing pure-compute WASM isolation against OS confinement with explicit startup vs warm latency separation and honest isolation-parity disclosure.

## Sprint Breakdown (R-35 Linear Stack)
- **Sprint `51.0.0` (`sprint/51.0.0-phase51-baseline`):** Baseline specification, traceability matrix, evidence register, and operator setup contract (`docs/phase-51/`).
- **Sprint `51.0.1` (`sprint/51.0.1-paired-node-and-warm-runner`):** `packages/protocol-core/src/paired-execution-node.ts`, `packages/local-sandbox/src/paired-node-runner.ts` (concrete `RemoteSnapshotRunner` over Ed25519-signed loopback/LAN worker + `GoldenSnapshotPool` warm box + `DesktopProjectStore` fencing & orphan cleanup), `WorkstationBridgeExecutor` integration helper, and `verify-phase51-paired-node-offload.ts` (5/5).
- **Sprint `51.0.2` (`sprint/51.0.2-incremental-index-and-microsandbox-probe`):** `packages/local-sandbox/src/incremental-repo-indexer.ts` (`P20`), `packages/local-sandbox/src/microsandbox-experiment.ts` (`P12` non-blocking WASM vs OS-sandbox benchmark), and `verify-phase51-index-and-experiment.ts` (4/4).
- **Sprint `51.0.3` (`sprint/51.0.3-machines-environments-ui-and-routes`):** Desktop & Hosted `machines-environments` routes (strict operator auth + 6-role RBAC), unified strict-CSP **Machines & Environments** UI (`apps/workbench-ui/src/views/MachinesAndEnvironmentsView.tsx` + `apps/lobby-web/panel/hosted-projects-view.js`), `verify-phase51-machines-ui.ts` (incl. `390px` & `1440px` Chrome CDP), and `npm run verify-phase51` wired into `verify-all`.
- **Sprint `51.0.4`:** Independent review by Astra + remediation PR prior to cutting `v7.4.0`.

## Independent review 51.0.4

Follow [operator setup](operator-setup.md) for the signed worker, pinned Linux container, reviewed file selection, recovery and optional Workstation Bridge reporting. The Desktop outbox is authoritative for execution eligibility. The Hosted registry does not grant access to a local checkout. A real container check runs on Ubuntu. The Windows gate verifies refusal without Linux Docker. Neither gate substitutes for a physical second-machine or production deployment check.
