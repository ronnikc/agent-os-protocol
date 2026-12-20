<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.3.0 — NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use (`v5.3.0` / `AO-37C`)

**Phase:** 37

**Created:** 2026-12-20 (follow-up contract)

**Priority:** Preserve shipped behavior

**Status:** Shipped in v5.3.0 (#677, #678, #679, #680 — hardware/driver follow-ups tracked below)
**Target Release:** `v5.3.0`
**Catalog Milestone:** `138 × 138 × 29` → `139 × 139 × 30`

## Goal
Adopt NVIDIA NOCA's 3-tier isolation architecture inside Agent OS Protocol — eliminating raw credentials from agent sandboxes via a **Zero-Credential Model & Tool Proxy**, unifying **Computer + Browser + Terminal Target Controllers** with live Watch & Take Over and `DecisionReceipt` gating, and shipping a pluggable **NVIDIA NOCA / OpenShell Target Adapter**.

## Dependencies
- Sprint `37.1.0` (`apps/workbench-ui/`).
- `packages/local-sandbox/`, `packages/browser-tools/src/takeover-and-recorder.ts`, `apps/desktop/src-tauri/src/os_sandbox.rs`.
- No changes to draft `PR #647` (`258fd99`) or `x402#4774`.

## Affected Modules
- `packages/local-sandbox/src/credential-proxy.ts` *(NOCA `:8090`-style zero-credential model & tool router with short-lived scoped session tokens)*
- `packages/browser-tools/src/target-controllers.ts` *(unified `ComputerController`, `BrowserController`, `TerminalController` over loopback/mTLS with `Native` / `Codex` / `Lite` execution modes)*
- `packages/local-sandbox/src/noca-adapter.ts` *(optional NVIDIA NOCA / OpenShell isolated target driver)*
- `apps/desktop/src-tauri/src/os_sandbox.rs` *(env-scrubbing enforcement guaranteeing zero API/GitHub/wallet secrets in sandboxed child env)*
- `apps/workbench-ui/src/views/LiveViewport.tsx` *(unified Computer + Browser + Terminal Watch & Take Over panel + Audit Replay)*
- `agent-os/sub-agents/` *(1 new specialist agent + 1 new bundled skill + `noca-isolated-computer-use-squad` preset → `139 × 139 × 30`)*
- `agent-os/scripts/verify-phase37-noca-isolation.ts` *(wired into `npm run verify-all`)*

## Acceptance Criteria
1. **Zero-Credential Sandbox Boundary:** Sandboxed agents, local CLI sub-processes, and container/VM workers receive only an ephemeral per-turn `sessionToken` pointing at the loopback `CredentialIsolatingProxy`. Environment inspection inside the sandbox proves `0` raw LLM API keys, GitHub PATs, or wallet keys are present (`SANDBOX_CREDENTIAL_LEAK_BLOCKED`). Test scoped expiry, revocation and refusal outside the granted target. The token itself is sensitive. Exclude it from output, audit exports and replay.
2. **Unified 3-Controller Target Plane:**
   - **Browser Controller:** Reuses `BrowserTakeoverSession` + CDP + Teach-a-Skill recorder.
   - **Terminal Controller:** Scoped PTY execution with command policy rules, secret redaction, and honest exit-status fidelity.
   - **Computer Controller (Opt-In):** OS accessibility-tree + bounded screenshot/window interaction restricted to explicit app/window allowlists, enforcing `COMPUTER_MUTATION_RECEIPT_REQUIRED` on destructive clicks/form submits and local dispatch suspension within `100 ms` of Take Over (`HUMAN_TAKEOVER_ACTIVE`).
3. **NOCA Execution Modes Mapped to Governance:** Supports `Native` (autonomous within worktree/target policy), `Codex` (terminal/code-focused), and `Lite` (step-by-step human confirmation), while permanently enforcing `DecisionReceipt`s on irreversible/financial/external actions.
4. **Optional NOCA / OpenShell Adapter:** Connects to a user-provisioned NVIDIA NOCA / OpenShell target over verified HTTPS/mTLS with SSRF guards and emits `Open Protocol v2.0` receipts + audit replays for every computer/browser/terminal action.
5. **Audit replay.** Default to minimal redacted metadata, exit status and receipt references. Require explicit opt-in for screenshots, mask sensitive fields before persistence, bound retention and support deletion. Replay displays recorded events without reissuing actions.
6. **Pagination, Error Parsing & Loading States:** Audit timeline and controller session lists unwrap paginated `{ data, total, page, page_size }` via `(res as any).data ?? []` per **R-23**. Errors surface via `err?.response?.data?.error ?? error.message` in `toast.error`. Start Session, Hand Back and Allowlist Save buttons enforce `disabled={saving || loading}`.

### Release evidence

- While a normal action is pending, exercise Take Over and Kill by keyboard and pointer for each controller. Invalidate queued actions, revoke the active grant and require a fresh grant on explicit handback. A stale response or reconnect must never resume execution.
- Measure from local input to the last permitted new dispatch on a named reference host. Report remote acknowledgment and any in-flight outcome independently. Show pending or unknown until confirmed. Loss of connectivity keeps automation paused.

## Reuse Check (R-43)
- **Reusing:** `BrowserTakeoverSession` & `SkillRecorderSession` (`packages/browser-tools/src/takeover-and-recorder.ts`), `EgressProxy` (`packages/local-sandbox/src/egress-proxy.ts`), `os_sandbox.rs` (`apps/desktop/src-tauri/src/os_sandbox.rs`), `KillSwitchController` (`packages/protocol-core`), and `AuditBundle` exporter.
- **No match:** `CredentialIsolatingProxy`, `ComputerController` (OS window/accessibility driver), and `NocaOpenShellAdapter`.

## C.1 API Contract Trace
- Mount point: `agent-os/scripts/agent-os-panel-server.ts` → `agent-os/scripts/panel-routes/isolation-routes.ts` (`/api/isolation/*`, `/api/controllers/*`). Every route enforces the loopback `Host`/`Origin` guard and returns `403 ISOLATION_HOSTED_DENIED` on hosted surfaces. Malformed JSON → `400 ISOLATION_INVALID_JSON`; oversize body → `413 ISOLATION_BODY_TOO_LARGE`; invalid or unknown fields → `400 ISOLATION_INVALID_REQUEST`.
- Endpoints:
  - `GET /api/isolation/proxy/status` → `{ active, activeSessions, blockedCredentialLeaks, zeroSecretEnvVerified, lastVerification }`. `zeroSecretEnvVerified` is true only after a real sandboxed child env was verified clean (`lastVerification.leakCount === 0`).
  - `POST /api/isolation/proxy/check-env` → `{ clean, leaks[] }`. Dry run; it never changes the status counters.
  - `GET /api/controllers/sessions` → `{ data: TargetSession[], total, page, page_size }` (R-23 unwrap; `page_size` ≤ 200). Sessions never include grant ids, confirmation ids or tokens.
  - `POST /api/controllers/session/start` → required: `controllers[]` (`computer`|`browser`|`terminal`), `mode` (`native`|`codex`|`lite`), `targetBackend` (`local-os-sandbox`|`docker`|`noca-openshell`), `appAllowlist[]` (non-empty with `computer`), `allowedOrigins[]` (https, non-empty with `browser`). Returns `201 { session, grantId }`. Unconfigured `docker` / `noca-openshell` → `501 CONTROLLER_BACKEND_UNAVAILABLE`; `computer` without an OS driver → `501 COMPUTER_DRIVER_UNAVAILABLE`.
  - `POST /api/controllers/session/:id/action` → `{ result: { ok, outcome, exitCode?, exitSignal?, summary }, auditId }`. Lite without confirmation → `409 CONTROLLER_LITE_APPROVAL_REQUIRED` with `confirmation`; receipt required → `403 *_RECEIPT_REQUIRED` with `actionSummary` and `termsDigest`.
  - `POST /api/controllers/session/:id/confirm` → single-use confirmation bound to the exact action digest.
  - `POST /api/controllers/session/:id/takeover` (`inputSource`: `keyboard`|`pointer`) & `POST /api/controllers/session/:id/handback` (server mints a fresh grant; only from `human_takeover` or `paused_disconnected`).
  - Human operator factor (hardened in the 37.4.0 fix wave): `session/start`, `confirm`, `handback`, allowlist widening and `DELETE audit` need a paired operator browser (single-use pairing link printed to the Panel's terminal → per-boot secret returned once by the pairing POST, kept in origin-scoped `localStorage` and sent as the `X-Agent-OS-Operator-Session` header with a same-origin `Origin`; no cookie) or a trusted-signer `DecisionReceipt` bound to a fresh single-use nonce from `POST /api/controllers/operator/nonce`; otherwise `403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`. Take Over and Kill never need it. See [Security model](../security.md#isolation-controllers-the-human-operator-factor-sprint-3740).
  - `POST /api/controllers/session/:id/kill` → idempotent; returns local suspension and `remoteAcknowledged` (`not_applicable`|`pending`|`acknowledged`|`failed`|`unknown`) separately, plus in-flight outcomes. Killed state is persisted before any remote call.
  - `POST /api/controllers/session/:id/allowlist` → updates the session's app and origin allowlists (refused on killed sessions).
  - `GET /api/controllers/session/:id/audit` → `{ data: ControllerAuditStep[], total, page, page_size }`; `DELETE` erases it.

## C.2 Form Completeness Gate
- Entity reference check: Execution Mode (`native`|`codex`|`lite`), Controller checkboxes, Target Backend (`local-os-sandbox`|`docker`|`noca-openshell`), and App/Window Allowlist use `<select>` / multi-select chips.
- Required field check: Matches backend route validation.
- Button state check covers Start Session, Hand Back and Save Policy. Take Over and Emergency Kill stay available during pending actions, loading, timeout and disconnection.

## B5 Accessibility (MANDATORY)
- Keyboard shortcut (`Ctrl+Shift+T`) for instant Human Take Over; keyboard-navigable audit timeline stepper with text descriptions of every computer/browser action; WCAG 2.1 AA contrast, `aria-live="polite"` mode-change announcements, and focus trap on destructive-action approval modals.

## Agent Assignment
| Role | Responsibility |
|---|---|
| `computer-use-and-sandbox-isolation-architect` (Lead) | Zero-credential proxy, 3-controller target plane, NOCA/OpenShell adapter |
| `security` | Env-scrubbing proof, SSRF/mTLS verification, `COMPUTER_MUTATION_RECEIPT_REQUIRED` adversarial tests |
| `infrastructure` | `os_sandbox.rs` Rust env-isolation enforcement across Windows/macOS/Linux |
| `frontend` | `LiveViewport.tsx` unified Computer/Browser/Terminal watch + takeover + replay UI |
| Accessibility Specialist (Lead) | WCAG 2.1 AA audit, instant keyboard Take Over, screen-reader action logs |

## Out of Scope
| Item | Classification | Action |
|---|---|---|
| Cross-machine Frontier+Local Lobby orchestration & Watercooler | Deferred improvement | Sub-sprint 37.4.0 (`AO-37D`) |
| Shipping a full Linux VM hypervisor image inside Tauri | Scope boundary | Users optionally connect Docker or NVIDIA NOCA/OpenShell; native OS sandbox handles zero-Docker local execution |

## Implementation Status
Shipped in PRs #677, #678 and #679 plus the review-fix PR.

| Criterion | Status |
|---|---|
| 1. Zero-credential sandbox boundary | Done for the OS sandbox, confined-process and `run_shell` spawn paths and every Live Viewport terminal command: allowlist env, pre-spawn leak check (`SANDBOX_CREDENTIAL_LEAK_BLOCKED`), per-turn token revoked at turn end, token redacted from output and audit. Linux `bwrap` keeps the network unshared and reaches the proxy through a bind-mounted unix socket. Windows tiers report network honestly as `unrestricted`. |
| 2. Unified 3-controller plane | Terminal: done (allowlisted binaries, no shell, cwd pinned, process-tree kill, honest exit outcomes). Since Sprint 37.4.0 local terminal commands run in the OS sandbox (`bwrap` on Linux, Seatbelt on macOS); without one, and always on Windows, sessions are refused with `501 SANDBOX_UNAVAILABLE` unless `AGENT_OS_CONTROLLER_ALLOW_UNSANDBOXED_TERMINAL` is set. Browser: policy, receipts and recording done; since Sprint 37.4.0 the opt-in session-owned CDP driver (`AGENT_OS_BROWSER_CDP_URL`, loopback browser endpoint only) executes actions, otherwise they stay `recorded_only`. Computer: policy and receipts done; since Sprint 37.4.0 the opt-in `native-os` driver (`AGENT_OS_COMPUTER_DRIVER=native-os`: X11, macOS JXA, Windows UIAutomation) runs when its probe passes, otherwise sessions are refused with `501 COMPUTER_DRIVER_UNAVAILABLE`. The macOS and Windows bridges were exercised only through an injected runner. |
| 3. NOCA execution modes | Done: Native, Codex and Lite with server-minted Lite confirmations; receipts required for irreversible, financial and external actions in every mode. |
| 4. NOCA / OpenShell adapter | Adapter done (HTTPS/mTLS, connect-time SSRF guard, receipts, hash-chained audit). Since Sprint 37.4.0 it is wired as an opt-in, terminal-only Panel backend (`AGENT_OS_CONTROLLER_NOCA_ENDPOINT`); unconfigured, `noca-openshell` sessions are still refused with `501`. The hardened Docker backend is wired the same way (`AGENT_OS_CONTROLLER_DOCKER_ENABLED=1` with a digest-pinned image). Neither was run against a real NOCA service or Docker daemon. |
| 5. Audit replay | Done: minimal redacted metadata, screenshots only with opt-in and a masking attestation, on-disk retention, deletion, read-only replay. |
| 6. Pagination, errors, loading states | Done. Since Sprint 37.4.0 action, session and capability failures go to the Workbench toast (`toast.error`); persistent states (hosted refusal, disconnected Panel, launch validation, the approval dialog's error) keep their inline `role="alert"` notices. Rendered disabled states and the toast are asserted by `verify-phase37-controller-capabilities`. |
| Human operator factor (Sprint 37.4.0) | Session start, Lite confirm, Hand Back, allowlist widening and audit deletion need a paired operator browser (`X-Agent-OS-Operator-Session` header from the pairing link printed to the Panel's terminal; no cookie) or a nonce-bound trusted-signer `DecisionReceipt`. Covered by `verify-phase37-operator-auth`. See [Security model](../security.md#isolation-controllers-the-human-operator-factor-sprint-3740). |
| Release evidence | Take Over and Kill by keyboard and pointer, grant revocation and fresh grant on Hand Back, stale-response and reconnect handling, and the input → last-dispatch latency (< 100 ms) are covered by `verify-phase37-noca-controllers` and `verify-phase37-noca-isolation`. Since Sprint 37.4.0 `npm run benchmark-takeover` measures browser and terminal Take Over through the real Panel HTTP API while the controller is provably busy ([Benchmarks](../benchmarks.md#controller-take-over-latency-npm-run-benchmark-takeover)). The published reference run is a headless Linux container; the named Windows host has not been re-measured with the fixed benchmark, and the computer row still needs a host with a graphical session. |

### Status after the `v5.1.0`–`v5.3.0` release review (fixed for `v5.4.0`)
- **Switching Live Viewport actions could leave invalid inputs** (text retained on a screenshot was refused with `CONTROLLER_INVALID_REQUEST`): **fixed.** The form keeps per-action fields (`apps/workbench-ui/src/lib/controller-actions.ts`, mirroring `normalizeAction`) and sends only the fields the chosen action accepts; every browser action validates its URL against the session's allowed origins. Verified by `verify-phase37-controller-capabilities`, which checks every transition between type, select, navigate, screenshot and computer shortcuts against the real `previewAction` and dispatches the built bodies through the real Panel to a fake CDP browser.
- **Available controls did not match the running backend**: **fixed.** `GET /api/controllers/capabilities` and `GET /api/controllers/session/:id/capabilities` return the `agent-os-controller-capabilities/v1` descriptor (each controller `live`, `simulated`, `recording-only` or `unavailable`, with a reason, and every action `enabled` or disabled with a reason). The Live Viewport shows the kind before the first action and disables what the backend cannot do; unknown capability is treated as disabled. The CDP driver's `type` and `select` are real, and `assert` accepts optional `text` (`BROWSER_ASSERTION_FAILED`).
- **The Take Over benchmark could time an idle controller**: **fixed.** `benchmark-takeover` sends only valid actions, starts the timer at a driver-entry signal, fails on any unexpected dispatch error, asserts the interruption in every iteration and records local suspension, last permitted dispatch and remote acknowledgement separately. The earlier numbers are withdrawn; a headless Linux container run replaces them, and the named Windows host still has to be re-measured by the maintainer ([Benchmarks](../benchmarks.md#controller-take-over-latency-npm-run-benchmark-takeover)). `npm run verify-phase37-controller-capabilities` runs `benchmark-takeover --validate` in CI.
- Still open: terminal Take Over under concurrent dispatch load waits behind the synchronous per-command sandbox planning (p95 66 ms, tail up to 635 ms in one run); NOCA has no remote Take Over; the computer row needs a host with a graphical session.

## Work Breakdown for release regression

Repeat controller qualification and the loaded Windows benchmark in 37.6.11. Retest denial, handback and migration during 37.8.0–37.8.2. See the [execution order](execution.md).

## Risk Assessment for follow-up work

A late action can outlive its grant. Disable dispatch on uncertain ownership and require explicit handback.
