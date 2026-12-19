<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.3.0 — NOCA-Grade Zero-Credential Isolation & 3-Controller Computer-Use (`v5.3.0` / `AO-37C`)

**Status:** Planning Draft (awaiting Phase 37 approval)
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
- Mount point: `agent-os/scripts/agent-os-panel-server.ts` → `/api/isolation/*`, `/api/controllers/*`
- Endpoints:
  - `GET /api/isolation/proxy/status` → `{ active, activeSessions, blockedCredentialLeaks, zeroSecretEnvVerified }`
  - `GET /api/controllers/sessions` → `{ data: TargetSession[], total, page, page_size }` (R-23 unwrap)
  - `POST /api/controllers/session/start` → required: `controllers[]` (`computer`|`browser`|`terminal`), `mode` (`native`|`codex`|`lite`), `appAllowlist[]`
  - `POST /api/controllers/session/:id/takeover` & `POST /api/controllers/session/:id/handback`
  - `POST /api/controllers/session/:id/kill` → idempotent revocation and termination status. Show local suspension and remote acknowledgment separately.
  - `GET /api/controllers/session/:id/audit` → `{ data: ControllerAuditStep[], total, page, page_size }`.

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
