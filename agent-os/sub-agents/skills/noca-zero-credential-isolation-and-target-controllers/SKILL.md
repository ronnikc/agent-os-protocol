Title: Zero-Credential Isolation & 3-Controller Target Plane
Keywords: zero-credential-proxy, noca-openshell-adapter, os-sandbox-env-scrubbing, computer-controller-allowlist, ctrl-shift-t-takeover, target-controller-plane, redacted-audit-replay, mtls-disconnect-pause
Agents: computer-use-and-sandbox-isolation-architect
When to use: Isolate agent sandboxes behind a zero-credential proxy, govern computer/browser/terminal controllers, or wire instant takeover and redacted audit replay.
Version: 1.0.0
Last updated: 2026-12-19

# Zero-Credential Isolation & 3-Controller Target Plane

## Overview

Guide setup and hardening of Agent OS Protocol's zero-credential model and tool proxy, optional NVIDIA NOCA / OpenShell HTTPS/mTLS adapter, Rust OS sandbox environment scrubbing, unified Computer/Browser/Terminal controllers, and accessible Watch & Take Over audit replay.

## Workflow

1. **Enforce Zero-Credential Sandboxes:** Use `buildZeroCredentialSandboxEnv` and Rust `scrub_sandbox_env` (`--clearenv`) so child processes receive only an ephemeral `AGENT_OS_SESSION_TOKEN` pointing at `127.0.0.1` `CredentialIsolatingProxy`. Never emit raw tokens or injected credentials in logs or exports.
2. **Configure Target Controllers & Modes:** Select `native`, `codex`, or `lite` mode, require a non-empty `appAllowlist` when enabling `computer`, verify trusted-signer `DecisionReceipt`s with replay protection on destructive actions, and enforce terminal command policies with honest exit statuses.
3. **Verify Take Over, Kill & Disconnect Semantics:** Confirm `Ctrl+Shift+T` and pointer Take Over/Kill remain active during pending operations, suspend dispatch within `100 ms`, revoke active grants, discard stale replies, keep automation paused across reconnect until explicit `handBack` with a fresh grant, and report local suspension separately from remote ack.
4. **Operate Privacy-Bounded Audit Replay:** Default to minimal redacted metadata with zero screenshots; enable screenshots only by explicit opt-in with masked sensitive fields, enforce retention expiry and deletion, and keep replay strictly read-only.

## Quality Gate

- `npm run verify-phase37-noca-proxy`, `npm run verify-phase37-noca-controllers`, and `npm run verify-phase37-noca-isolation` all pass
- Zero credential leaks reported by `inspectEnvForCredentialLeaks` and `verify_zero_credential_env`

## Chain Metadata

```yaml
slug: noca-zero-credential-isolation-and-target-controllers
stage: S3
suggested_next:
  - runtime-verification
  - security-and-hardening
```
