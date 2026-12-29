<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 54 (`v7.7.0`) Operator Setup Guide — Multi-Machine Coordinator Queues, Fast Local Dictation & Mobile Parity

## 1. Multi-Machine Coordinator Queues (`P22`)
- Open **Machines & Environments → Coordinator queue → Open queue** as the paired owner. Set 1–32 slots for this desktop or a node with a current signed heartbeat. The queue is private to the operator and workspace under the paired-execution state directory outside the checkout.
- Choose an active assignment and priority from 0–100. The server supplies the project, root thread, tenant, operation and revision. Local scheduling is the default. For remote work, pair the machine, verify its heartbeat and approve the project and pinned runner in Machines first. Enable desktop load balancing explicitly to include this machine as a second candidate. A GPU worker still needs a supported paired transport.
- **Reserve** allocates capacity. Execution uses the existing reviewed source and manual approval flow. Refresh to reconcile signed remote verdicts or local project results. The queue does not sign or send files. A disconnected node loses its reservations. A queued slot can be reprioritized or cancelled. Releasing a running reservation fences its result. Confirm cleanup in Machines before retrying an interrupted run.
- A hosted lobby without a coordinator reports unavailable. Private desktop queues are never copied to a relay.

## 2. Cross-Provider Tool Discovery Gate (`P23`)
- Run the deterministic manifest fixture for the five runtime profiles (`codex-cli`, `claude-cli`, `antigravity-agy`, `local-ollama`, `local-llama-cpp`) against the locked 12-vector benchmark (`spec/conformance/tool-discovery-v1.json`):
  ```bash
  npm run verify-phase54-queue-and-discovery
  ```
- This checks the catalog and expectations for 60 combinations. Live provider authentication and tool invocation require separate opt-in evidence.
- All six core governance gates (`DecisionReceipt`, `DelegationChain`, `InboundPromptFirewall`, `PayeeVerificationGate`, `PayOnceIdempotencyLedger`, `TaskVerifierContract`) remain permanently non-removable (`403 GOVERNANCE_GATE_NON_REMOVABLE`).

## 3. Fast Local-First Dictation & Optional Quick-Dictate Widget (`P25`)
- Local-first mode (`localOnlyAsr: true`, default) restricts speech endpoints strictly to loopback (`127.0.0.1`, `localhost`, `[::1]`) such as a local `whisper.cpp` or `faster-whisper` HTTP server (`http://127.0.0.1:8080/inference`).
- Attempting to send audio to any non-loopback or cloud endpoint while `localOnlyAsr: true` fails closed (`403 LOCAL_ONLY_ASR_CLOUD_BLOCKED`, `0` outbound bytes).
- Optional text cleanup (`cleanupEnabled`) runs strictly locally and non-blockingly; privileged approval/signing verbs are checked against **both** raw and cleaned transcripts with NFKC normalization so cleanup can never bypass `VOICE_CANNOT_SIGN`.
- Set `AGENT_OS_LOCAL_WHISPER_URL=http://127.0.0.1:8080/inference` before starting the panel. Whisper receives a WAV file in multipart form. For a raw WAV endpoint set `AGENT_OS_LOCAL_WHISPER_FORMAT=raw`. Redirects are refused. Select Quick-Dictate and grant microphone access for recordings up to 20 seconds. The tray toggles the widget. The hotkey policy defaults to disabled.
- Review the draft before posting. Voice input can append a note. It cannot approve, sign or submit a pending action. Browser speech services are excluded from the local path.

## 4. Direct In-Thread Image & Screenshot Markup (`P24`)
- Choose or paste a PNG, JPEG or WebP screenshot up to 8 MiB in the thread editor. You can reopen a saved annotation directly. Drag to draw arrows, boxes or a crop. Click to place a scrubbed text callout. Cancel preserves the draft.
- Review all visible pixels for secrets before sending. The editor scrubs callout text and does not perform OCR. The server checks the PNG structure, digest, thread and edit metadata at save. Source metadata is client-declared. The final PNG must fit 512 KiB. Crop a smaller region when needed.

## 5. Mobile (`390px`) Quota Parity & Interactive Speed Verification (`P26`, `P27`)
- Open the signed-in Hosted Panel overview. In Companion, pair for approvals, sign into the same lobby in the Hosted Panel on this origin and opt in to showing usage. Approval pairing alone grants no quota access. Public browse-only and unavailable readings remain distinct from measured zero.
- Run `npm run verify-phase54`. The browser check exercises the desktop and phone-sized web clients. Timings apply to the runner, viewport and actions measured. Loopback test responses do not measure physical microphone, model inference or phone performance. Record real provider, hardware and post-deployment checks separately.
