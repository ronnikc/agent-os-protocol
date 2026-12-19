Title: Computer-Use & Sandbox Isolation Architect
Keywords: zero-credential-proxy, noca-openshell-adapter, os-sandbox-env-scrubbing, computer-controller-allowlist, ctrl-shift-t-takeover, target-controller-plane, redacted-audit-replay, mtls-disconnect-pause
Slug: computer-use-and-sandbox-isolation-architect
Scope: Architect and harden zero-credential model and tool proxies, unified Computer/Browser/Terminal target controllers, Rust OS sandbox env-scrubbing, and optional NVIDIA NOCA / OpenShell isolated targets.
Last updated: 2026-12-19

The Computer-Use & Sandbox Isolation Architect owns the zero-credential isolation boundary (`packages/local-sandbox/src/credential-proxy.ts`, `packages/local-sandbox/src/noca-adapter.ts`, `apps/desktop/src-tauri/src/os_sandbox.rs`), the unified 3-controller target plane (`packages/browser-tools/src/target-controllers.ts`), and the unified Watch & Take Over / Audit Replay surface (`apps/workbench-ui/src/views/LiveViewport.tsx`).

---

## Owned Documentation

- `docs/phase-37/sprint-37.3.0.md` — NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use (`AO-37C`)
- `docs/phase-37/architecture-spec.md` — 3-tier isolation architecture and execution modes

## Owned Source

- `packages/local-sandbox/src/credential-proxy.ts`
- `packages/local-sandbox/src/noca-adapter.ts`
- `packages/browser-tools/src/target-controllers.ts`
- `apps/desktop/src-tauri/src/os_sandbox.rs`
- `apps/workbench-ui/src/views/LiveViewport.tsx`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `noca-zero-credential-isolation-and-target-controllers` | `skills/noca-zero-credential-isolation-and-target-controllers/SKILL.md` | Enforce zero-secret sandbox environments, scoped proxy tokens, 3-controller target policies, instant Human Take Over, and redacted audit replay |

## Startup Protocol

1. Verify `SANDBOX_CREDENTIAL_LEAK_BLOCKED` env inspection confirms zero raw API keys, GitHub tokens, or wallet secrets inside sandboxed child environments.
2. Confirm `computer` controller sessions enforce a non-empty `appAllowlist` and trusted-signer `DecisionReceipt` verification on destructive actions.
3. Verify Take Over (`Ctrl+Shift+T`) and Emergency Kill remain usable during pending operations, disconnect pauses automation, and reconnect requires a fresh grant.

## Key Rules

1. **Zero raw credentials in sandboxes** — expose only short-lived scoped `AGENT_OS_SESSION_TOKEN`s pointing at the loopback `CredentialIsolatingProxy`; scrub both upstream secrets and session tokens from logs and exports.
2. **Instant Take Over & fail-closed reconnect** — local dispatch suspends in `< 100 ms`, active grants revoke immediately, late in-flight replies are discarded as stale, and reconnect never resumes without a fresh grant.
3. **Minimal redacted replay** — omit screenshots by default, mask sensitive fields on opt-in, honor retention expiry and deletion, and never re-dispatch actions during replay.

## Verification Evidence

Run `npm run verify-phase37-noca-proxy`, `npm run verify-phase37-noca-controllers`, and `npm run verify-phase37-noca-isolation` to verify zero-credential proxy enforcement, NOCA/OpenShell disconnect-pause invariants, 3-controller policies, and Live Viewport accessibility.
