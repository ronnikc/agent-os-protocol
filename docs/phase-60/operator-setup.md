<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 60 Operator Setup — `agent-os serve-local` & Local Inference Compositor

Every environment variable documented below is honored directly by `agent-os serve-local` (`agent-os/scripts/serve-local-cli.ts`), `LocalInferenceCompositor` (`packages/providers/src/local-inference-compositor.ts`), and Desktop Workbench `/api/workbench/phase60/*` routes (`agent-os/scripts/panel-routes/phase60-local-compositor-routes.ts`).

## 1. Safe Default Posture (Zero-Config Loopback)
- **Bind host:** Strictly `127.0.0.1` (`403 NON_LOOPBACK_BIND_FORBIDDEN` for any non-loopback address unless full LAN opt-in + TLS + scoped clients are configured).
- **Spend & Cloud Spillover:** Browse-Only **`$0`** default; `local_only` projects return **`503 LOCAL_ENGINE_UNAVAILABLE`** when no enrolled local engine is healthy (zero silent cloud failover).
- **Discovery vs. Authorization:** Bounded allowlist discovery probes read-only model/tag endpoints on loopback (`127.0.0.1`) with zero prompts, zero bearer tokens, and zero secrets. Discovered engines remain `discovered_untrusted` until explicitly enrolled by the operator.
- **Client Authentication:** Even on `127.0.0.1`, every client request requires an enrolled client token (`Authorization: Bearer <token>` or `X-Agent-OS-Local-Token`) verified via constant-time SHA-256 hash comparison. Front-door credentials are never forwarded to upstream local engines.

## 2. Supported Operator Environment Variables

| Variable | Default | Purpose & Fail-Closed Guardrail |
|---|---|---|
| `AGENT_OS_SERVE_LOCAL_HOST` | `127.0.0.1` | Bind host. Non-loopback hosts fail closed (`403 NON_LOOPBACK_BIND_FORBIDDEN`) unless LAN opt-in + TLS + enrolled clients are all satisfied. |
| `AGENT_OS_SERVE_LOCAL_PORT` | `11435` | TCP port for the governed OpenAI-compatible gateway (`0` allowed in automated tests for ephemeral port allocation). |
| `AGENT_OS_SERVE_LOCAL_TOKEN` | Ephemeral per-process CSPRNG token (printed only to local operator stdout when running interactively, never persisted to repo) | Operator-provisioned loopback client bearer token (`>= 24` chars when explicitly set). Stored in memory strictly as a SHA-256 verifier. |
| `AGENT_OS_SERVE_LOCAL_STATE_DIR` | Out-of-checkout OS user data dir (`<userDataDir>/phase60-local-compositor`) | Private (`0o700`/`0o600`) directory for compositor state & audit snapshots. Rejects paths inside any git checkout/workspace and rejects symlinks/hardlinks (`403 COMPOSITOR_STORAGE_UNSAFE_PATH`). |
| `AGENT_OS_SERVE_LOCAL_ALLOWED_ORIGINS` | Loopback origins only (`http://127.0.0.1:*`, `http://localhost:*`) | Comma-separated exact browser `Origin` allowlist enforced on every request bearing an `Origin` header (`403 ORIGIN_FORBIDDEN`). |
| `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES` | Empty (explicit enrollment required) | Optional JSON array of operator-approved loopback engine descriptors (`[{ id, family, baseUrl, capabilities }]`). Every URL is validated against loopback SSRF rules before enrollment. |
| `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN` | `0` (disabled) | Must be explicitly set to `1` together with `AGENT_OS_SERVE_LOCAL_TLS_CERT`, `AGENT_OS_SERVE_LOCAL_TLS_KEY`, and enrolled scoped client verifiers to permit non-loopback LAN binding; any incomplete configuration fails closed (`403 LAN_CONFIG_INCOMPLETE`). |
| `AGENT_OS_SERVE_LOCAL_TLS_CERT` | Unset | PEM TLS certificate file path (out-of-checkout, no symlinks) required when `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN=1`. |
| `AGENT_OS_SERVE_LOCAL_TLS_KEY` | Unset | PEM TLS private key file path (out-of-checkout, `0o600`, no symlinks) required when `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN=1`. |
| `AGENT_OS_SERVE_LOCAL_MAX_BODY_BYTES` | `1048576` (1 MiB) | Maximum request body size enforced before parsing (`413 PAYLOAD_TOO_LARGE`). |
| `AGENT_OS_SERVE_LOCAL_RATE_LIMIT_PER_MIN` | `120` | Sliding-window per-client request cap per minute (`429 RATE_LIMIT_EXCEEDED`). |

## 3. Quick CLI Verification
```bash
# Inspect local compositor readiness & supported engine allowlist
node bin/agent-os.mjs doctor --json

# Run a bounded single-shot discovery check without starting a long-lived daemon
node bin/agent-os.mjs serve-local --probe-only --json

# Start the governed loopback OpenAI-compatible gateway (127.0.0.1:11435)
node bin/agent-os.mjs serve-local --host 127.0.0.1 --port 11435
```
