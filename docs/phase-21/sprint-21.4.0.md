<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 21.4.0 — On-Demand Capability Packs & Local Model Service Manager (`AO-21E`)

## Goal
Keep core Agent OS installs minimal via signature-verified on-demand capability packs (`agent-os install|list|remove`), add a unified loopback-guarded Local Model Service Manager (`agent-os models status|up|down|health`), and surface Reactive Rules, Compiled Skills, and Local Model Services in the live Desktop Panel Control Plane.

## Deliverables
1. **On-Demand Capability Pack CLI (`agent-os/scripts/capability-packs-cli.ts`, wired in `bin/agent-os.mjs`):**
   - Implement `agent-os install|list|remove <pack>` supporting modular capability packs (`browser-cdp`, `local-models`, `acp-bridge`, `enterprise-auditor`, `commerce-x402`) with fail-closed offline `agent-os-package/v1` SHA-256 + Ed25519 signature verification (`PACK_SIGNATURE_INVALID`).
2. **Local Model Service Manager (`packages/providers/src/local-model-service-manager.ts`, `agent-os models`):**
   - Manage health probes, start/stop lifecycle hooks, loopback-only SSRF guards (`LOCAL_MODEL_LOOPBACK_ONLY`), and VRAM/memory budget enforcement (`LOCAL_MODEL_MEMORY_EXCEEDED`) across Ollama, LM Studio, Unsloth Desktop, and local OpenAI-compatible GPU servers.
3. **Live Desktop Panel Control Plane UI (`agent-os/scripts/panel-routes/ops-routes.ts`, `agent-os-panel/tabs/control-plane-live.js`):**
   - Expose loopback `/api/ops/reactive-rules`, `/api/ops/compiled-skills`, and `/api/ops/local-models` endpoints and interactive Control Plane cards.
4. **Verification (`agent-os/scripts/verify-capability-packs-and-models.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves signed capability pack install/list/remove, tampered pack rejection (`PACK_SIGNATURE_INVALID`), loopback SSRF & VRAM cap enforcement in `LocalModelServiceManager`, and live Panel route checks.
