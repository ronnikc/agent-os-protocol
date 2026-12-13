<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 31 (`v4.2.0`) — Live Browser Takeover, AG-UI & Generative UI, Contract-First APIs & Zero-Friction Adoption

> **Status:** Active Execution (`AO-31A` – `AO-31F`)
> **Baseline:** `v4.1.0` (`Open Protocol v2.0`, `120 × 120 × 22` Specialist Roster)

## Strategic Goals

1. **Watch & Take Over Live Browser Viewport + Teach-a-Skill Recorder (`AO-31A`):** Real-time CDP viewport frame streaming with 1-click human **Take Over** / **Hand Back** (fail-closed `BROWSER_HUMAN_TAKEOVER_ACTIVE` + `BROWSER_MUTATION_RECEIPT_REQUIRED`), automatic password/secret redaction during demonstration recording, and Test-Before-Admit Skill Studio `SKILL.md` compilation.
2. **AG-UI Protocol, Generative UI & Expanded BYOA Harnesses (`AO-31B`):** Bidirectional AG-UI SSE adapter (`GovernedAgUiServer` / `AgUiGovernedClient`), XSS-safe governed Generative UI cards (`ag_ui_approval_card`, `ag_ui_diff_table`, `ag_ui_metric_strip`, `ag_ui_form`), and drop-in BYOA harness wrappers for Mastra, PydanticAI, LlamaIndex, AWS Strands, and Microsoft Agent Framework across TS & zero-dep Python.
3. **First-Impression `README.md` Hero & Light/Dark SVG Stack Diagrams (`AO-31C`):** Crisp above-the-fold download hub, light/dark SVG architecture diagrams (`docs/assets/agent-os-stack-{dark,light}.svg`), and dedicated `docs/release-history.md`.
4. **CI-Verified `prompt.txt` for AI-Assisted Setup (`AO-31D`):** Root `prompt.txt` validated on every PR (`verify-prompt-and-readme`) against real repo paths, scripts, `.env.example` keys, and Docker/Helm commands.
5. **Formal Contract-First Control-Plane Specs (`AO-31E`):** Normative `api/openapi.yaml` (OpenAPI 3.1), `api/asyncapi.yaml` (AsyncAPI 3.0), `api/accepted-breaking-changes.md`, and automated CI breaking-change & `$ref` contract gate (`verify-api-contracts`).
6. **1-Command All-in-One Docker Trial Image (`AO-31F`):** Rootless multi-stage `deploy/Dockerfile.lobby-all-in-one` (`ghcr.io/ronnikc/agent-os-protocol-lobby:latest` with SQLite WAL default + optional `DATABASE_URL`) and automated `.github/workflows/publish-lobby-image.yml`.

## Deferred Intentionally
- Paid Apple Developer notarization, Windows EV code-signing certificates, and iOS/Android App Store accounts (tracked for a later milestone).
