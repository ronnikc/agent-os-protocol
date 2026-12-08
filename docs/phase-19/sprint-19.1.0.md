<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 19.1.0 — Governed Event Connectors (GitHub / Slack / Discord) & Prometheus `/metrics` (`AO-19B`)

## Goal
Connect real-world developer workflow events (GitHub PRs/Issues, Slack/Discord approval cards) directly into `ExecutionGovernancePipeline` while strictly enforcing cryptographic `DecisionReceipt`s (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`), and expose OpenMetrics `/metrics` for SRE monitoring.

## Deliverables
1. **GitHub PR & Issue Governance Connector (`packages/lobby-server/src/connectors/github-connector.ts`):**
   - Constant-time `X-Hub-Signature-256` verification for `pull_request`, `issue_comment`, and `check_suite` events.
   - Dispatches read-only triage/review runs through `ExecutionGovernancePipeline`; responds to `/agent-os approve` comments with cryptographic signing deep-links to Desktop Panel / Mobile Companion PWA (never accepting unsigned GitHub comments as approvals).
2. **Slack & Discord Interactive Approval Cards (`packages/slack-relay`):**
   - Formats canonical `terms_digest`, risk tier, and spend summary into interactive cards linking to Mobile Companion PWA / Desktop Panel; rejects unsigned webhook button approvals fail-closed (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`).
3. **OpenMetrics / Prometheus Exporter (`GET /metrics`):**
   - Exposes zero-PII, low-cardinality operational metrics (`agent_os_pipeline_executions_total`, `agent_os_capability_refusals_total`, `agent_os_decision_receipts_total`, `agent_os_x402_settlements_total`, `agent_os_pipeline_duration_ms`) on Lobby & Panel.
4. **Verification (`agent-os/scripts/verify-governed-connectors.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies GitHub HMAC validation & tamper rejection, fail-closed `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` on unsigned GitHub comments and Slack/Discord buttons, valid deep-link generation, and zero-PII `/metrics` formatting.
