<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 14 — Multi-User Remote Swarm Lobby, Live EUDI Wallet Verifier & Voice / Always-On Background Agents (`v2.2.0`)

**Status** — **Complete (`v2.2.0`)** · Sprints `14.0.0`–`14.5.0` delivered and verified · [Release Evidence](release-evidence.md).

[Architecture Spec](architecture-spec.md) · [Risk & Gaps Register](risk-and-gaps-register.md) · [Phase 13 plan](../phase-13/README.md)

---

## Release objective

Phases 1–13 delivered a self-contained sovereign Desktop workstation with live Concordium Mainnet/Testnet transport, configurable multi-wallet signing (Embedded Wallet / Device Passkey / Chrome Wallet / WalletConnect v2), verifier-gated task completion, and portable Setup Blueprints.

**Phase 14 (`v2.2.0`) scales Agent OS Protocol from an individual sovereign workstation to organization-grade multi-human teams, live EU eIDAS 2.0 / EUDI Wallet verification, and hands-free voice + always-on background autonomy:**

1. **Multi-User Remote Swarm Lobby & Org RBAC (`AO-14A`):** Upgrade `packages/lobby-server` and `apps/lobby-web` for multi-human organizations with invite links, membership roles (`owner`, `approver`, `operator`, `viewer`), **M-of-N multi-human cryptographic approvals** (requiring ≥2 independent `DecisionReceipt`s signed via Chrome Wallet, Passkey, or WalletConnect v2 for high-risk actions), live member presence, and org-level FinOps budgets.
2. **Shared Team Rooms, Cross-Machine Agent Bridges & Team Audit Exports (`AO-14B`):** Let multiple team members connect their local Desktop workstations (running local Unsloth/Ollama or Cloud agents) into one shared Remote Swarm Lobby with strict **zero-secret isolation** (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0` default + per-machine local approval gates), shared Goal Blackboards, live conflict-free File Leases across collaborators, and org-wide tamper-evident `.agent-os-audit.json` compliance archives.
3. **Live EUDI Wallet OID4VP Verifier & Selective-Disclosure Credential Bridge (`AO-14C`):** Upgrade `@agent-os/identity-derived` from fixture verification to a live **OpenID4VP (`dc+sd-jwt`) EUDI Wallet Verifier**: QR / deep-link presentation requests (`age_over_18`, `nationality`, organizational/professional attestations — zero raw PID retention), real trusted-issuer registry & Status List revocation checks, and 1-click bridging from a verified EUDI presentation directly into a Derived Passkey + scoped `AgentDelegationGrant`.
4. **Always-On Background Agents, Event Triggers & Desktop Tray Daemon (`AO-14D`):** Elevate scheduled automations into persistent background agents running via the Tauri Desktop system tray daemon (`--minimized` autostart), driven by cron, filesystem, webhook, and inbox event triggers with crash-safe SQLite WAL checkpoint resume, mandatory `TaskVerifierContract` gates, spend caps, and native OS desktop notifications linking straight to in-app signing.
5. **Local-First Voice Interface (`AO-14E`):** Add a privacy-first **Voice Control** bar in the Panel & Desktop app supporting pluggable speech-to-text and text-to-speech backends (100% offline local Whisper / Piper or Web Speech API, plus optional BYOK OpenAI/Gemini Realtime), voice-driven Boss Agent briefings and audio summaries, and a strict fail-closed security invariant (**voice can draft tasks and open approval modals, never sign or approve cryptographically**).
6. **Phase 14 E2E Gate, 85th Bundled Skill & `v2.2.0` Release (`AO-14F`):** Add deterministic `npm run verify-phase14-e2e` (in `verify-all`), add the 85th bundled v1.1.0 skill (`multi-user-swarm-eudi-and-background-agents`), upgrade specialist agents, sync docs & website, and cut **`v2.2.0`**.

---

## Architecture overview

```mermaid
flowchart LR
    TEAM["14.0 · Multi-User Org Swarm\n(Invite Links + Org RBAC\n+ M-of-N Signed DecisionReceipts)"]
    BRIDGE["14.1 · Cross-Machine Bridges\n(Local Desktops -> Shared Rooms\n+ Zero-Secret Isolation + Org Audits)"]
    EUDI["14.2 · Live EUDI OID4VP Verifier\n(QR / Deep-Link dc+sd-jwt\n+ Trust List + Status List Revocation)"]
    BG["14.3 · Background Tray Agents\n(Cron/FS/Webhook Triggers\n+ WAL Resume + Verifier Gates + OS Alerts)"]
    VOICE["14.4 · Local-First Voice Control\n(Offline Whisper/Piper + Optional BYOK\n+ Physical-Only Signing Guard)"]

    EUDI --> TEAM --> BRIDGE
    BG --> BRIDGE
    VOICE --> BG
    VOICE --> TEAM
```

---

## Sprints & verification gates

| Sprint | Scope | Verification Gate |
| :--- | :--- | :--- |
| [14.0.0 — Multi-User Remote Swarm Lobby, Org RBAC & M-of-N Approvals (`AO-14A`)](sprint-14.0.0.md) | Org/lobby membership roles (`owner` \| `approver` \| `operator` \| `viewer`), signed invite tokens, M-of-N multi-human `DecisionReceipt` quorum engine, Remote Lobby Chrome/Passkey/WC2 co-signing UX, org FinOps caps | `npm run verify-multi-user-lobby` · `npm run verify-decision-hooks` · `npm run verify-hosted` |
| [14.1.0 — Shared Team Rooms, Cross-Machine Agent Bridges & Team Audit Exports (`AO-14B`)](sprint-14.1.0.md) | Multi-workstation bridge into shared Remote Swarm Rooms (`AGENT_OS_ALLOW_REMOTE_EXECUTION=0` default), collaborator Goal Blackboards, distributed File Leases with conflict arbitration, org-wide `.agent-os-audit.json` export & verify | `npm run verify-team-bridge` · `npm run verify-coordination` · `npm run verify-audit-bundle` |
| [14.2.0 — Live EUDI Wallet OID4VP Verifier & Selective-Disclosure Credential Bridge (`AO-14C`)](sprint-14.2.0.md) | Live OpenID4VP (`dc+sd-jwt`) presentation request/response verifier, QR & deep-link flows, configurable EU Trusted Issuer Registry (`LOTL`) & Status List revocation checks, zero raw PID persistence, EUDI → Derived Passkey + `AgentDelegationGrant` bridge | `npm run verify-eudi-oid4vp` · `npm run verify-identity` · `npm run verify-mandate-gates` |
| [14.3.0 — Always-On Background Agents, Event Triggers & Desktop Tray Daemon (`AO-14D`)](sprint-14.3.0.md) | Persistent background job runner + Tauri tray autostart controls, cron/filesystem/webhook/inbox triggers, SQLite WAL crash-safe resume, mandatory `TaskVerifierContract` + FinOps caps, native OS notification → approval deep link | `npm run verify-background-agents` · `npm run verify-automations` · dual-OS `rust-check` |
| [14.4.0 — Local-First Voice Interface & Physical-Only Signing Guard (`AO-14E`)](sprint-14.4.0.md) | Pluggable STT/TTS adapter (local Whisper / Piper / Web Speech API + optional BYOK cloud), Push-to-Talk & audio summary bar in Panel/Desktop, Boss Agent voice briefing, fail-closed `voice_cannot_sign` enforcement | `npm run verify-voice-interface` · `npm run verify-ui` · `npm run verify-panel-live` |
| [14.5.0 — Phase 14 E2E Gate, 85th Bundled Skill & `v2.2.0` Release (`AO-14F`)](sprint-14.5.0.md) | `verify-phase14-e2e` (in `verify-all`), `docs/phase-14/release-evidence.md`, `docs/team-swarm-and-eudi.md`, 85th bundled skill (`multi-user-swarm-eudi-and-background-agents`), specialist agent upgrades, docs/website sync → `v2.2.0` | `npm run verify-phase14-e2e` · `npm run verify-all` · `npm run verify-launch` |
