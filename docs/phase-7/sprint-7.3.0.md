<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 7.3.0 — Custom Cron/Event Automations & Remote Chat Approvals (`AO-7D`)

## Goal
Replace the 3 hardcoded daily UTC schedules with a flexible cron + event-driven automation engine and allow authorized humans to approve/reject paused overnight Durable Loop checkpoints remotely from Slack, Telegram, or Discord.

## Deliverables
1. `packages/lobby-server/src/automations.ts`:
   - `matchesCronExpression(expr, date)` (standard 5-field cron: `*`, `*/n`, ranges, lists).
   - `AutomationRuleEngine` supporting cron and event rules (`loop_paused`, `sandbox_undo`, `pr_opened`, `budget_alert`, `task_failed`), cooldown enforcement, budget caps, and execution audit history.
2. Remote checkpoint commands in `packages/lobby-server/src/integrations/chatWebhook.ts`:
   - Parse `/approve <runId> <action>` and `/reject <runId> <action> [reason]` from verified Slack/Telegram/Discord webhooks.
   - Enforce explicit `approverIds` allowlist (`403` for non-approvers or bots) and invoke `onCheckpointCommand` hook wired to `LoopRunStore`.
3. Expose `/api/automations/rules`, `/api/automations/trigger`, `/api/automations/history` in `agent-os-panel-server.ts` and add `npm run verify-automations` (wired into `verify-all`).
