<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 7 — Offline Local AI, Zero-Python RAG, Prompt-Injection Firewall, Event Automations & Operations Cockpit

**Status** — **Complete (`v1.5.0`)** · All Sprints `7.0.0`–`7.5.0` shipped on `main` with dual-OS CI verification.

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Release Evidence](release-evidence.md) · [Phase 6 status](../phase-6/README.md)

---

## Release objective

Phases 5 and 6 delivered the cross-platform Tauri v2 Desktop App (`v1.3.0`–`v1.4.0`), built-in local sandboxes, living SQLite memory, durable live loops, closed-loop self-learning, and precision multi-agent coordination. **Phase 7 completes the end-to-end local-first AI OS across the remaining subsystems:**

1. **100% Free, Private Offline Local AI (`@agent-os/providers`).** Add first-class **Ollama** (`127.0.0.1:11434`) and **LM Studio / Local OpenAI-compatible** (`127.0.0.1:1234`) providers with zero-API-key validation, automatic local model discovery, and a **Hybrid Local↔Cloud Tiering Router** (defaulting routine triage/summarization/privacy-sensitive tasks to local models and escalating to Claude/Gemini/OpenAI only on complexity or stall).
2. **Zero-Python Document Extraction & SQLite FTS5 Citation RAG (`@agent-os/knowledge-engine`).** Replace the fragile Python `markitdown`-only fallback with native pure-Node extractors (`.html`, `.csv`/`.tsv`, `.json`/`.yaml`, `.docx` ZIP+XML via `node:zlib`, `.pdf` text extraction, `.md`/`.txt`, keeping `markitdown` as an optional enhancement) paired with a SHA-256 incremental SQLite FTS5 **Knowledge RAG Index** returning grounded `[source#chunk]` citations.
3. **Inbound Prompt-Injection Firewall & Workspace FinOps Policy Guard (`@agent-os-protocol/protocol-core`).** Add deterministic inbound prompt-injection detection & untrusted-content sanitization (stripping hidden instruction overrides, zero-width smuggling, and tool-hijack directives; wrapping external KB/webhook/PR text in provenance-delimited envelopes) plus hard per-workspace daily/monthly USD spend caps and tool allow/deny policies.
4. **Custom Cron/Event Automations & Remote Chat Checkpoint Approvals (`@agent-os/lobby-server`).** Upgrade fixed 3-task daily schedules into user-defined cron + event-driven automations (`loop_paused`, `sandbox_undo`, `pr_opened`, `budget_alert`) and add cryptographically verified remote `/approve` & `/reject` commands from Slack, Telegram, and Discord to unblock paused overnight Durable Loops.
5. **UI Assist v2 (`@agent-os/ui-assist-core`).** Extend the UI Assist wire contract with structured **Rich Diagnostics** (DOM selector, WCAG accessibility findings, console errors, failed network requests — all secret-redacted), sandboxed **Preview Diff → Apply / Undo** gating, and a drop-in single-tag **`<agent-os-assist>` Web Component**.
6. **Operations & FinOps Cockpit UI, OTel Export & Portable Workspace Backup.** Surface Phase 6 + Phase 7 telemetry in one clean Panel Cockpit (Learning Scorecards, Pending Skill Proposals with 1-click A/B Eval, Goal Blackboard, Active File Leases, Durable Loops, Local-vs-Cloud Cost Savings, OpenTelemetry JSON trace export, and secret-free `.agent-os-bundle.json` workspace export/import).

---

## Architecture overview

```mermaid
flowchart TB
    subgraph LocalAI["7.0 · Local Offline AI & Hybrid Tiering"]
        Ollama["Ollama (127.0.0.1:11434)\nZero-Key Local Models"]
        LMStudio["LM Studio / Local OpenAI\n(127.0.0.1:1234)"]
        Tier["Hybrid Tier Router\n(Local First -> Cloud Escalate)"]
    end

    subgraph RAG["7.1 · Zero-Python Citation RAG"]
        Extract["Pure-Node Extractors\n(.docx .pdf .html .csv .json .md)"]
        Index["SQLite FTS5 RAG Store\n(SHA-256 Incremental Sync)"]
        Cite["Grounded [source#chunk]\nCitations -> Agent Recall"]
    end

    subgraph Shield["7.2 · Prompt-Injection Firewall & FinOps"]
        PIF["Inbound Injection Detector\n& Untrusted Data Envelopes"]
        FinOps["Per-Workspace Daily/Monthly\nUSD Caps & Anomaly Pause"]
    end

    subgraph Auto["7.3 · Cron/Event Automations & Chat Approvals"]
        Cron["Custom Cron + Event Rules\n(loop_paused · pr_opened · undo)"]
        Chat["Signed Slack/Telegram/Discord\n/approve & /reject Commands"]
    end

    subgraph UIA["7.4 · UI Assist v2"]
        Diag["Rich Diagnostics\n(DOM · WCAG · Console · Net)"]
        WC["Drop-In <agent-os-assist>\nWeb Component + Sandbox Diff"]
    end

    subgraph Cockpit["7.5 · Ops & FinOps Cockpit"]
        UI["Scorecards · Proposals · Blackboard\nLeases · Loops · Local Savings"]
        OTel["OpenTelemetry JSON Export\n& Secret-Free Workspace Backup"]
    end

    Extract --> PIF --> Index --> Cite --> Tier
    Ollama --> Tier
    LMStudio --> Tier
    FinOps --> Tier
    Chat --> Cron --> Cockpit
    Diag --> PIF --> WC
    Tier --> Cockpit
    Cockpit --> OTel
```

---

## Sprints & dependencies

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [7.0.0 — Local Offline AI Providers & Hybrid Tiering (`AO-7A`)](sprint-7.0.0.md) | `ollama-local` & `lmstudio-local` providers, auto-discovery, zero-key validation, `HybridModelTierRouter`, Panel local model status | `npm run verify-providers` · `npm run verify-local-ai` |
| [7.1.0 — Zero-Python Document Extraction & SQLite Citation RAG (`AO-7B`)](sprint-7.1.0.md) | Pure-Node `.docx`/`.pdf`/`.html`/`.csv`/`.json`/`.md` extractors, `KnowledgeRagStore` (SQLite FTS5 + SHA-256 incremental sync + citations), `/api/kb/v2/*` Panel API | `npm run verify-knowledge-rag` |
| [7.2.0 — Inbound Prompt-Injection Firewall & FinOps Policy Guard (`AO-7C`)](sprint-7.2.0.md) | `scanAndSanitizeUntrustedInput`, provenance data envelopes, `WorkspaceFinOpsGuard` (daily/monthly USD caps, anomaly kill-switch, tool policy), wired into KB & webhooks | `npm run verify-security-firewall` |
| [7.3.0 — Custom Cron/Event Automations & Remote Chat Checkpoint Approvals (`AO-7D`)](sprint-7.3.0.md) | `AutomationRuleEngine` (5-field cron + typed event triggers), signed Slack/Telegram/Discord `/approve` & `/reject` checkpoint commands wired to `LoopRunStore` | `npm run verify-automations` · `npm run verify-lobby` |
| [7.4.0 — UI Assist v2: Rich Diagnostics, Sandbox Preview & `<agent-os-assist>` (`AO-7E`)](sprint-7.4.0.md) | Structured DOM/WCAG/console/network diagnostic contract (redacted), sandboxed preview-diff gate, drop-in `<agent-os-assist>` Web Component | `npm run verify-ui-assist` |
| [7.5.0 — Ops & FinOps Cockpit UI, OTel Export, Workspace Backup & E2E/Docs/Website Sync (`AO-7F`)](sprint-7.5.0.md) | Panel Ops & FinOps Cockpit (`ops-cockpit.js`), OTel JSON exporter, secret-free `.agent-os-bundle.json` backup/restore, `verify-phase7-e2e`, docs & website sync → `v1.5.0` | `npm run verify-phase7-e2e` · `npm run verify-all` |
