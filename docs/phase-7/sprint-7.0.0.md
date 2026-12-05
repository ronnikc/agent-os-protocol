<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 7.0.0 — Local Offline AI Providers & Hybrid Tiering (`AO-7A`)

## Goal
Give every Agent OS Desktop & CLI user 100% free, private, zero-API-key offline AI via Ollama and LM Studio, plus a deterministic Hybrid Local↔Cloud Tiering Router that routes routine or privacy-sensitive tasks locally and escalates complex/stalled tasks to cloud models.

## Deliverables
1. `packages/providers/src/local-offline.ts`:
   - `ollamaLocalProvider` (`id: 'ollama-local'`, default `http://127.0.0.1:11434`, zero API key required, SSRF-safe loopback URL guard, `/api/tags` discovery + OpenAI-compatible `/v1/chat/completions` streaming).
   - `lmStudioLocalProvider` (`id: 'lmstudio-local'`, default `http://127.0.0.1:1234/v1`, zero API key required, `/v1/models` discovery).
   - `discoverLocalModels(endpoints?)` probing running local servers with short timeout (offline-safe).
2. `packages/providers/src/hybrid-tier-router.ts`:
   - `HybridModelTierRouter.selectTier(input)` selecting `local_fast` | `cloud_standard` | `cloud_frontier` based on privacy sensitivity, task complexity, retry count, daily cloud budget, and local model availability, plus estimated USD saved calculation.
3. Register both providers in `packages/providers/src/registry.ts` & `env-config.ts`, expose `/api/providers/local-models` & `/api/providers/tier-route` in `agent-os-panel-server.ts`, and add `npm run verify-local-ai` (wired into `verify-all`).
