<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 54 (`v7.7.0`) Operator Setup Guide — Multi-Machine Coordinator Queues, Fast Local Dictation & Mobile Parity

## 1. Multi-Machine Coordinator Queues (`P22`)
- Store persistent multi-machine queue state strictly **outside** repository checkouts (e.g. `~/.agent-os-state/coordinator-queue.json`, `0700`/`0600` permissions; symlinks and hardlinks are refused fail-closed).
- Pair each remote Linux, LAN, WireGuard mesh, or GPU node via Phase 51 mutual Ed25519 pairing (`npm run paired-node-worker`) before enrolling it into a Coordinator Thread queue. Unauthenticated or revoked peers fail closed with `403 UNAUTHENTICATED_PEER_REFUSED` or `403 NODE_REVOKED`.
- `local_only: true` Projects execute exclusively on `local_desktop` (`403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED`, `0` outbound bytes).
- Dropping or revoking a node mid-queue increments the assignment epoch, rejects any late result from the old lease (`409 WORK_UNIT_FENCED`), and rebalances remaining eligible items onto healthy nodes with zero duplicate execution.

## 2. Cross-Provider Tool Discovery Gate (`P23`)
- Verify all configured runtime profiles (`codex-cli`, `claude-cli`, `antigravity-agy`, `local-ollama`, `local-llama-cpp`) against the locked 12-vector benchmark (`spec/conformance/tool-discovery-v1.json`):
  ```bash
  npm run verify-phase54-queue-and-discovery
  ```
- All six core governance gates (`DecisionReceipt`, `DelegationChain`, `InboundPromptFirewall`, `PayeeVerificationGate`, `PayOnceIdempotencyLedger`, `TaskVerifierContract`) remain permanently non-removable (`403 GOVERNANCE_GATE_NON_REMOVABLE`).

## 3. Fast Local-First Dictation & Optional Quick-Dictate Widget (`P25`)
- Local-first mode (`localOnlyAsr: true`, default) restricts speech endpoints strictly to loopback (`127.0.0.1`, `localhost`, `[::1]`) such as a local `whisper.cpp` or `faster-whisper` HTTP server (`http://127.0.0.1:8080/inference`).
- Attempting to send audio to any non-loopback or cloud endpoint while `localOnlyAsr: true` fails closed (`403 LOCAL_ONLY_ASR_CLOUD_BLOCKED`, `0` outbound bytes).
- Optional text cleanup (`cleanupEnabled`) runs strictly locally and non-blockingly; privileged approval/signing verbs are checked against **both** raw and cleaned transcripts with NFKC normalization so cleanup can never bypass `VOICE_CANNOT_SIGN`.
- The Desktop **Quick-Dictate** widget and global hotkey are **OFF by default**, hideable at any time, draft strictly into the editable composer (preserving existing unsent drafts on cancel), and can **never** sign or commit approvals (`VOICE_CANNOT_SIGN`).

## 4. Direct In-Thread Image & Screenshot Markup (`P24`)
- Click **Annotate** on any PNG, JPEG, or WebP attachment or Playwright screenshot inside Desktop Threads or Hosted Threads to draw arrows, boxes, text callouts, or crop inline using the built-in strict-CSP `<canvas>` editor (zero external libraries).
- SVG uploads are rejected fail-closed; callout text passes through secret/prompt-injection scrubbing; cancelling markup preserves unsent composer text intact.

## 5. Mobile (`390px`) Quota Parity & Interactive Speed Verification (`P26`, `P27`)
- Hosted Panel (`https://lobby.agent-os-protocol.com/panel/`) and Mobile Companion (`https://lobby.agent-os-protocol.com/companion.html`) mirror canonical `CanonicalDecisionSummary` spend, provider quota, and reset-window freshness tags (`reported` / `estimated` / `stale` / `unavailable`) behind live per-request 6-role RBAC (`GET /api/v1/agent-lobby/lobbies/:lobbyId/mobile-quota-summary`).
- Run the complete Phase 54 verification gate (including real `1440px` and `390px` headless Chrome CDP checks):
  ```bash
  npm run verify-phase54
  ```
