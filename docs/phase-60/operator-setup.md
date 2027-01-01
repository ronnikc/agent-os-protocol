<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 60 Operator Setup — `agent-os serve-local` & Local Inference Compositor

The CLI owns the listener. Desktop connects to the numeric loopback address with the configured port and credentials. Without credentials, Desktop discovery and enrollment affect its workspace registry only. The CLI and Desktop do not start model servers automatically.

## 1. Safe Default Posture (Zero-Config Loopback)
- **Bind host:** Strictly `127.0.0.1` (`403 NON_LOOPBACK_BIND_FORBIDDEN` for any non-loopback address unless full LAN opt-in + TLS + scoped clients are configured).
- **Spend & Cloud Spillover:** Browse-Only **`$0`** default; `local_only` projects return **`503 LOCAL_ENGINE_UNAVAILABLE`** when no enrolled local engine is healthy (zero silent cloud failover).
- **Discovery vs. Authorization:** Bounded allowlist discovery probes read-only model/tag endpoints on loopback (`127.0.0.1`) with zero prompts, zero bearer tokens, and zero secrets. Discovered engines remain `discovered_untrusted` until explicitly enrolled by the operator.
- **Client Authentication:** Even on `127.0.0.1`, every inference, model, telemetry or administration request requires an enrolled client token (`Authorization: Bearer <token>` or `X-Agent-OS-Local-Token`) verified via constant-time SHA-256 hash comparison. Front-door credentials are never forwarded to upstream local engines.

## 2. Supported Operator Environment Variables

| Variable | Default | Purpose & Fail-Closed Guardrail |
|---|---|---|
| `AGENT_OS_SERVE_LOCAL_HOST` | `127.0.0.1` | Bind host. Non-loopback hosts fail closed (`403 NON_LOOPBACK_BIND_FORBIDDEN`) unless LAN opt-in + TLS + enrolled clients are all satisfied. |
| `AGENT_OS_SERVE_LOCAL_PORT` | `11435` | TCP port for the governed OpenAI-compatible gateway (`0` allowed in automated tests for ephemeral port allocation). |
| `AGENT_OS_SERVE_LOCAL_TOKEN` | Ephemeral per-process CSPRNG token (printed only to local operator stdout when running interactively, never persisted to repo) | Operator-provisioned loopback client bearer token (`>= 24` chars when explicitly set). Stored in memory strictly as a SHA-256 verifier. |
| `AGENT_OS_SERVE_LOCAL_STATE_DIR` | CLI in memory, Desktop under `<userDataDir>/phase60-local-compositor` | Private (`0o700`/`0o600`) directory for compositor state & audit snapshots. Rejects paths inside any git checkout/workspace and rejects symlinks/hardlinks (`403 COMPOSITOR_STORAGE_UNSAFE_PATH`). |
| `AGENT_OS_SERVE_LOCAL_ALLOWED_ORIGINS` | Loopback origins only (`http://127.0.0.1:*`, `http://localhost:*`) | Comma-separated exact browser `Origin` allowlist enforced on every request bearing an `Origin` header (`403 ORIGIN_FORBIDDEN`). |
| `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES` | Empty (explicit enrollment required) | Optional JSON array of operator-approved loopback engine descriptors (`[{ id, family, baseUrl, capabilities }]`). Every URL is validated against loopback SSRF rules before enrollment. |
| `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN` | `0` (disabled) | Must be explicitly set to `1` together with `AGENT_OS_SERVE_LOCAL_TLS_CERT`, `AGENT_OS_SERVE_LOCAL_TLS_KEY`, and enrolled scoped client verifiers to permit non-loopback LAN binding; any incomplete configuration fails closed (`403 LAN_CONFIG_INCOMPLETE`). |
| `AGENT_OS_SERVE_LOCAL_TLS_CERT` | Unset | PEM TLS certificate file path (out-of-checkout, no symlinks) required when `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN=1`. |
| `AGENT_OS_SERVE_LOCAL_TLS_KEY` | Unset | PEM TLS private key file path (out-of-checkout, `0o600`, no symlinks) required when `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN=1`. |
| `AGENT_OS_SERVE_LOCAL_MAX_BODY_BYTES` | `1048576` (1 MiB) | Maximum request body size enforced before parsing (`413 PAYLOAD_TOO_LARGE`). |
| `AGENT_OS_SERVE_LOCAL_RATE_LIMIT_PER_MIN` | `120` | Sliding-window per-client request cap per minute (`429 RATE_LIMIT_EXCEEDED`). |
| `AGENT_OS_SERVE_LOCAL_ADMIN_TOKEN` | Unset | Distinct operator secret of 24 or more characters for Desktop discovery, enrollment and drain of the running gateway. Loopback only. Never share it with inference clients. |
| `AGENT_OS_SERVE_LOCAL_TIERED_PAIR` | Unset | Explicit JSON selection of two enrolled engine and model pairs. See below. |

## 3. Quick CLI Verification
```bash
# Inspect local compositor readiness & supported engine allowlist
node bin/agent-os.mjs doctor --json

# Run a bounded single-shot discovery check without starting a long-lived daemon
node bin/agent-os.mjs serve-local --probe-only --json

# Start the governed loopback OpenAI-compatible gateway (127.0.0.1:11435)
node bin/agent-os.mjs serve-local --host 127.0.0.1 --port 11435
```

## 4. Connect Desktop Projects and an external client

Provision the same `AGENT_OS_SERVE_LOCAL_TOKEN` in the gateway and Desktop environments. Redirected stdout, JSON startup and LAN mode require a provisioned token. An interactive terminal can display a temporary token once. Keep secrets out of workspace files, command history, logs and browser configuration. Only `GET /health` is public and returns minimal liveness.

For Desktop's `lmstudio-local` OpenAI-compatible adapter, set `LMSTUDIO_BASE_URL=http://127.0.0.1:11435/v1` and `LMSTUDIO_MODEL` to an enrolled target. Select this local provider in the project. If you change ports, match `AGENT_OS_SERVE_LOCAL_PORT` in both processes. The adapter sends the client token and `local_only` policy only at that exact loopback base. For external tools use the same base, the enrolled model ID and the inference token as the Bearer credential. A missing engine returns 503. A partial response or timeout must be reconciled before any manual retry.

A sample enrollment for two locally installed engines follows. Replace the example model IDs with installed ones, then set `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES` to the JSON array.

```json
[
  {"id":"small","family":"llamacpp","baseUrl":"http://127.0.0.1:8080","models":["draft-model"]},
  {"id":"large","family":"ollama","baseUrl":"http://127.0.0.1:11434","models":["target-model"]}
]
```

To opt into private comparison for short chat requests, set `AGENT_OS_SERVE_LOCAL_TIERED_PAIR` to the following JSON object.

```json
{"draftEngineId":"small","draftModel":"draft-model","targetEngineId":"large","targetModel":"target-model"}
```

The gateway compares a single draft message against the target and returns the target envelope, including target usage. This adds inference work. Streaming, Responses, explicit engine selection, tool requests and requests above 4,096 serialized characters go directly to the target. `X-Agent-OS-Local-Route` identifies the path for a completed JSON turn. The router library separately accepts a trusted verifier and optional KV adapter. Stock HTTP engines use exact prompt fallback or explicitly report unsupported.

Inspect the gateway to see last-turn timings. For buffered replies the first verified token becomes available when the full reply is validated. Throughput uses reported output tokens over elapsed time. RSS is sampled on the gateway process. Desktop's simulated rollback check uses fixture responses and synthetic token counts. It cannot qualify hardware or predict model speed.
