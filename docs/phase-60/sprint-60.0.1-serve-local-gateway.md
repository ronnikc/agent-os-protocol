<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 60.0.1 — Unified Local Gateway (`agent-os serve-local` & `LocalInferenceCompositor`)

- **Branch:** `sprint/60.0.1-serve-local-gateway` (stacked on `60.0.0`)
- **Primary Deliverables:**
  - `packages/providers/src/local-inference-compositor.ts` (exported from `packages/providers/src/index.ts`)
  - `agent-os/scripts/serve-local-cli.ts` + `bin/agent-os.mjs serve-local`
  - `agent-os/scripts/verify-phase60-serve-local.ts` (`npm run verify-phase60-serve-local`)
- **Mandatory Acceptance & Integration Cases:**
  1. Bounded allowlist loopback discovery (`ollama`, `lmstudio`, `llamacpp`, `vllm`, `sglang`, `mlx`, `unsloth`) probing capabilities without sending prompts, bearer tokens, or secrets; discovery alone never authorizes an engine (`discovered_untrusted` until explicitly enrolled).
  2. Client authentication enforced even on `127.0.0.1`, plus `Host` allowlist, `Origin` allowlist (`403 ORIGIN_FORBIDDEN`), per-client scopes (local vs metered cloud strictly separated), body size limit (`413`), and sliding-window rate limit (`429`).
  3. Per-connection outbound destination validation blocking non-loopback/SSRF/lookalike URLs, rejecting HTTP redirects (`redirect: 'manual'`), and never forwarding front-door credentials.
  4. Non-loopback bind fails closed (`403 NON_LOOPBACK_BIND_FORBIDDEN`); incomplete LAN setup fails closed (`403 LAN_CONFIG_INCOMPLETE`); valid LAN opt-in requires explicit flag + HTTPS TLS + scoped client enrollment; `local_only` projects cannot use LAN or cloud and fail closed with `503 LOCAL_ENGINE_UNAVAILABLE` on outage.
  5. Pinned per-engine capability matrix rejecting unsupported semantics (`422 UNSUPPORTED_ENGINE_CAPABILITY`).
  6. Real CLI client (`node bin/agent-os.mjs serve-local`) + `>= 2` real local loopback HTTP backend servers exercising `/v1/models`, `/v1/chat/completions`, `/v1/responses`, streaming SSE, client cancellation, request timeout, and mid-stream backend crash/drain failover (never silently retrying partial/ambiguous streamed responses).
