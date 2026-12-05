<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 7.2.0 — Inbound Prompt-Injection Firewall & FinOps Policy Guard (`AO-7C`)

## Goal
Protect agents against indirect prompt injection from external KB uploads, webhooks, and PR comments, and enforce hard per-workspace daily/monthly USD spend caps and tool policies.

## Deliverables
1. `packages/protocol-core/src/prompt-firewall.ts`:
   - `scanAndSanitizeUntrustedInput(text, opts)`: strips zero-width/bidi Unicode obfuscation, detects instruction-override/system-role-spoofing/tool-hijack/exfiltration patterns with risk levels (`none | low | medium | high`), sanitizes or blocks according to policy, and wraps untrusted text in `<untrusted_data source="..." risk="...">` envelopes.
2. `packages/protocol-core/src/finops-policy.ts`:
   - `WorkspaceFinOpsGuard`: enforces `dailyBudgetUsd`, `monthlyBudgetUsd`, `maxSingleCallUsd`, `allowedTools`, `deniedTools`, and `requireLocalForSensitive` with actions (`allow | downgrade_to_local | pause_for_approval | deny`) and spend recording.
3. Wire `scanAndSanitizeUntrustedInput` into `KnowledgeRagStore` & `chatWebhook.ts`, expose `/api/security/firewall-scan` & `/api/finops/policy` in `agent-os-panel-server.ts`, and add `npm run verify-security-firewall` (wired into `verify-all`).
