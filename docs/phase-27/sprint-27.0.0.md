<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 27.0.0 (`AO-27A`) — Async Human-in-the-Loop Approval Channels

## Objective
Add first-class `requestAndWaitForApproval()` and pluggable non-authorizing notification channels (`ApprovalChannelDispatcher`) so paused external agents automatically notify humans and resume with a verified `DecisionReceipt`.

## Deliverables
- `packages/governance-bridge/src/approval-channels.ts` (exported from `@agent-os-protocol/governance-bridge`):
  - `ApprovalWaitBroker` (in-process async waiter with deterministic timeout `APPROVAL_WAIT_TIMEOUT`, idempotent resolution, and fail-closed `DecisionReceipt` verification).
  - `ApprovalChannelDispatcher` with SSRF-guarded webhook, Slack Block Kit payload builder, Discord embed payload builder, and Mobile/Desktop handoff URL formatter (strictly enforcing `CHAT_NOTIFICATION_CANNOT_SIGN`).
  - `AgentOsGovernanceBridge.requestAndWaitForApproval(req)` wiring broker + channels + full classical/Concordium/Hybrid PQ verification.
- Python `LocalGovernanceBridge.request_and_wait_for_approval(...)` in `sdks/python/agent_os_bridge/`.
- Verification gate: `agent-os/scripts/verify-approval-channels.ts` (`npm run verify-approval-channels`).
