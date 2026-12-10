<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 24.2.0 — AI Harness, Agentic Protocol & Systems/Cloud Engineering Cohorts (`AO-24C`)

[Phase 24 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Add **Cohort B (+7 AI Harness & Agentic Protocol specialists)** and **Cohort C (+7 Systems, Languages & Cloud-Native specialists)** — expanding the roster from **75 → 89 specialist agents** — with deep, non-overlapping ownership of every runtime, protocol, polyglot SDK, and infrastructure plane shipped in Phases 11–23.

## Deliverables

1. **Cohort B — AI Harness, Protocols & Agentic Control (+7 agents, `engineering`):**
   - `workload-identity-architect.md` — IETF/MCP `oauth-wag+jwt` verifier/issuer, JWKS rotation, keyless MCP federation & `WAG_CANNOT_REPLACE_HUMAN_RECEIPT`
   - `harness-optimization-engineer.md` — Model-capability-aware Adaptive Harness (`frontierLean` vs local 7B–14B), `agent-os harness audit`, Gemini 4 `thoughtSignature` & `agent-os eval ablate`
   - `reactive-control-engineer.md` — Zero-token `ReactiveBehaviorEngine` trees, `< 100 ms` cooperative `HUMAN_INPUT_YIELD`, mid-turn steering & `EnvironmentWorkerBoundary`
   - `local-llm-inference-engineer.md` — Unsloth Desktop, Ollama, LM Studio, `LocalModelServiceManager`, VRAM caps, loopback SSRF & hybrid local↔cloud tiering
   - `acp-ide-integration-engineer.md` — Native ACP JSON-RPC 2.0 stdio server (`agent-os acp`), `AcpClientRuntimeAdapter`, headless `agent-os run rpc` & IDE integrations
   - `polyglot-sdk-maintainer.md` — Byte-identical Open Protocol `v1.0`/`v1.1` conformance across TypeScript (npm), Python (PyPI stdlib), Go (`sdks/go`), and Rust (`sdks/rust`)
   - `browser-automation-specialist.md` — Policy-scoped `@agent-os/browser-tools`, zero-dep Node 22 CDP transport, DOM PII/secret redaction & visual/DOM `browser_assert`
2. **Cohort C — Systems, Languages & Cloud-Native (+7 agents, `engineering`):**
   - `rust-systems-engineer.md` — Tauri v2 Rust shell (`apps/desktop/src-tauri/`), OS Keychain FFI, Win32 Job Objects / Seatbelt / `bubblewrap` native process confinement
   - `python-ai-framework-specialist.md` — `agent-os-bridge` PyPI integrations for LangGraph, CrewAI, AutoGen, OpenAI Agents SDK & zero-dep RFC 8032 Ed25519 verification
   - `go-distributed-systems-engineer.md` — `sdks/go/agentosbridge` enterprise services, concurrent governance proxies & Go operational tooling
   - `kubernetes-fleet-architect.md` — Rootless Enterprise Docker/Compose & Helm Chart (`deploy/helm/agent-os-lobby/`), `restricted` PodSecurity, HA PostgreSQL fencing & `OrgPolicyDistributor`
   - `desktop-packaging-engineer.md` — Cross-platform Tauri v2 installers (Win MSI/NSIS, macOS Intel/ARM64 DMG, Linux AppImage/DEB), bundled Node 22, Homebrew/Winget/Scoop & Ed25519 auto-updater
   - `observability-telemetry-engineer.md` — `ExecutionTraceDebugger` time-travel fork/replay, OTel OTLP/JSON span attribution & zero-PII Prometheus `/metrics`
   - `graphql-realtime-architect.md` — SSE/WebSocket live event streams, GraphQL/RPC subscription schemas, OCC conflict handling & zero-knowledge E2EE ciphertext sync
3. **Taxonomy & Sync Update:**
   - Register all 14 new agents in `scripts/roster-taxonomy.mjs` and run `node scripts/sync-roster-catalog.mjs`.

## Exit Criteria

- `agent-os roster audit` passes with `89` agents, `99` skills, `0` dangling/orphan skills, and `0` overlap violations (`ROSTER_EXCESSIVE_OVERLAP`).
- `npm run verify-roster-auditor`, `npm run verify-launch`, `npm run verify-ui`, and `npm run verify-coordination` pass on dual-OS CI.
