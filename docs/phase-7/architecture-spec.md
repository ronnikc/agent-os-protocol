<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 7 — Architecture Specification

## 1. Local Offline AI Providers & Hybrid Tier Router (`@agent-os/providers`)
- **`ollama-local`** (`http://127.0.0.1:11434`, env `OLLAMA_BASE_URL` / `OLLAMA_MODEL`, default `qwen2.5-coder:7b`):
  - Zero API key required; validates loopback URL safety (blocks SSRF to link-local/metadata IPs unless explicitly allowed).
  - Supports `/api/tags` model discovery (`discoverLocalModels()`) and OpenAI-compatible `/v1/chat/completions` streaming.
- **`lmstudio-local`** (`http://127.0.0.1:1234/v1`, env `LMSTUDIO_BASE_URL` / `LMSTUDIO_MODEL`, default `local-model`):
  - Zero API key required; discovers loaded models via `GET /v1/models` and reuses OpenAI SSE streaming.
- **`HybridModelTierRouter`**:
  - Classifies task tier (`local_fast` | `cloud_standard` | `cloud_frontier`) from task complexity, privacy sensitivity (`privacySensitive: true` forces local-only when available!), retry/stall count, and daily cloud budget remaining.
  - Tracks estimated cloud USD saved whenever a task completes locally at \$0 inference cost.

## 2. Zero-Python Knowledge Engine & Citation RAG (`@agent-os/knowledge-engine`)
- **Pure-Node Extractors (`extractors.ts`)**:
  - `.md` / `.txt`: direct UTF-8 read.
  - `.html` / `.htm`: strips `<script>`/`<style>`/`<nav>`, converts headings/lists/links/tables to clean Markdown.
  - `.csv` / `.tsv`: parses quoted RFC 4180 cells into aligned GitHub-Flavored Markdown tables.
  - `.json` / `.yaml`: structured Markdown summary + fenced blocks.
  - `.docx` / `.odt`: pure-Node ZIP EOCD/central-directory parser + `node:zlib.inflateRawSync` reading `word/document.xml` (or `content.xml`), stripping XML tags cleanly into paragraphs/headings.
  - `.pdf`: pure-Node stream/text-object (`BT ... ET` / `Tj` / `TJ` + FlateDecode via `node:zlib.inflateSync`) extractor with optional Python `markitdown` override when present.
- **SQLite FTS5 RAG Store (`rag-store.ts`)**:
  - `kb_documents` (`doc_id`, `source_path`, `sha256`, `title`, `mime`, `chunk_count`, `updated_at`) + `kb_chunks` + `kb_chunks_fts` (FTS5 BM25).
  - Incremental sync skips unchanged files via `sha256`.
  - `queryWithCitations(query, opts)` returns ranked chunks with stable citations `[<title>#chunk-<n>]` and provenance metadata.

## 3. Inbound Prompt-Injection Firewall & Workspace FinOps Policy Guard (`@agent-os-protocol/protocol-core`)
- **`scanAndSanitizeUntrustedInput(text, source)`**:
  - Strips zero-width / bidi Unicode obfuscation (`\u200B-\u200F`, `\u202A-\u202E`, `\uFEFF`).
  - Detects and scores prompt-injection patterns (`ignore previous instructions`, `system prompt override`, fake `<|im_start|>system`, unauthorized tool-call smuggling, exfiltration URLs).
  - Supports `mode: 'sanitize' | 'block'` and wraps untrusted content in a deterministic provenance envelope (`<untrusted_data source="..." risk="...">...</untrusted_data>`) that prevents instruction confusion.
- **`WorkspaceFinOpsGuard`**:
  - Evaluates per-workspace `dailyBudgetUsd`, `monthlyBudgetUsd`, `maxSingleCallUsd`, `allowedTools`, `deniedTools`, and `requireLocalForSensitive`.
  - Returns `{ allowed: boolean, reason?, remainingDailyUsd, remainingMonthlyUsd, action: 'allow' | 'downgrade_to_local' | 'pause_for_approval' | 'deny' }`.

## 4. Custom Cron/Event Automations & Remote Chat Approvals (`@agent-os/lobby-server`)
- **`AutomationRuleEngine`**:
  - Supports standard 5-field cron matching (`matchesCronExpression(expr, date)` — `*`, `*/n`, ranges `1-5`, lists `1,3,5`) and typed event triggers (`loop_paused`, `sandbox_undo`, `pr_opened`, `budget_alert`, `task_failed`).
  - Enforces per-rule cooldowns, budget caps, and dry-run audit logging.
- **Remote Chat Checkpoint Approvals (`chatWebhook.ts`)**:
  - Recognizes authenticated `/approve <runId> <action>` and `/reject <runId> <action> [reason]` commands arriving over verified Slack/Telegram/Discord webhooks (only from allowlisted approver identities, never untrusted guests or bots!).
  - Invokes an injected `onCheckpointCommand` callback wired directly to `LoopRunStore.grantCheckpointApproval()`.

## 5. UI Assist v2 (`@agent-os/ui-assist-core`)
- Extends `UiAssistContext` with optional `diagnostics?: UiAssistDiagnostics` (`selector`, `url`, `consoleErrors`, `networkErrors`, `a11yViolations`, `viewport`), sanitized via `redactSensitiveText()` + `scanAndSanitizeUntrustedInput()`.
- Adds `UiAssistSandboxBridge` contract for **Suggest → Preview Diff → Apply / 1-Click Undo**.
- Ships standalone browser Web Component `agent-os-panel/ui-assist-widget.js` (`<agent-os-assist relay-url="..." agent-id="ui-assist">`) with shadow DOM, keyboard accessibility, and zero framework dependencies.

## 6. Operations & FinOps Cockpit, OTel Export & Portable Workspace Backup
- **`exportOpenTelemetryTraces(runs)`** in `@agent-os/lobby-server` emitting standards-compliant OTLP/JSON `resourceSpans` (`traceId`, `spanId`, `attributes`, `startTimeUnixNano`, `endTimeUnixNano`) for Grafana/Jaeger/Datadog/Honeycomb.
- **`exportWorkspaceBundle()` / `importWorkspaceBundle()`** in `@agent-os-protocol/protocol-core` producing deterministic, secret-redacted `.agent-os-bundle.json` snapshots (custom agents, skills, pinned memories, blackboards, automation rules — guaranteed zero API keys/vault secrets).
- **Panel Ops & FinOps Cockpit (`agent-os-panel/tabs/ops-cockpit.js`)**: unified live view of Learning Scorecards, Pending Skill Proposals (with 1-click A/B Eval & Approve/Dismiss), Goal Blackboard, Active File Leases, Durable Loops, Local-vs-Cloud Savings, FinOps Cap Status, OTel download, and Workspace Backup/Restore.
