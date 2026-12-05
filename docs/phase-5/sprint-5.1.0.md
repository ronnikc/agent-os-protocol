<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 5.1.0 — Tiered Local Sandbox Engine (`@agent-os/local-sandbox`, `AO-5B`)

**Goal:** Deliver a built-in, cross-platform local sandbox environment so agents can safely edit files and run tools on both **Git repos** and **non-Git folders** without risking host files, leaking BYOK API keys, or leaving orphan processes behind.

**Depends on:** Sprint `5.0.0`

---

## Scope

1. **New workspace package `packages/local-sandbox/` (`@agent-os/local-sandbox`):**
   - Implements the same durable journal + `WorkspaceAllocationRecovery` lifecycle used by hosted cloud sandboxes (`packages/lobby-server/src/hosted/workspace-allocation.ts`).
2. **Non-Git Snapshot Isolation & Diff Engine (`snapshot-workspace.ts`):**
   - For non-Git workspaces (docs, WordPress, marketing/client folders), creates an isolated task copy under `USER_DATA_DIR/sandboxes/<taskId>/work/` (skipping `node_modules`, `.venv`, `dist`, `target`; using copy-on-write clonefiles on APFS/Btrfs/XFS where available; enforcing configurable size cap).
   - Generates structured change lists + unified text diffs (`added`, `modified`, `deleted`, binary size deltas).
   - Supports atomic **Apply Selected Changes** (creating a pre-apply backup snapshot for 1-click Undo) or **Discard** with confirmed cleanup.
   - For Git repos, delegates seamlessly to `packages/relay/src/worktree-manager.ts`.
3. **Tier 1 OS-Native Process & Filesystem Confinement (`os-sandbox.ts`):**
   - **macOS:** Generates a per-task Seatbelt profile (`sandbox-exec`) permitting R/W only inside `<sandboxDir>` + task temp dir and explicitly denying `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/Library/Keychains`, browser profile dirs, and `USER_DATA_DIR`.
   - **Linux:** Uses `bubblewrap` (`bwrap`) user namespaces when available (`--ro-bind`, `--bind <sandboxDir> /workspace`, `--tmpfs /tmp`, `--unshare-pid`, `--die-with-parent`, zero `$HOME` mount), surfacing an explicit diagnostic badge if host kernel policy restricts unprivileged userns.
   - **Windows:** Runs child processes inside a Restricted Job Object (`KILL_ON_JOB_CLOSE`, memory/CPU/timeout caps) with scrubbed environment variables and scoped working directory.
4. **Credential-Free Egress Proxy (`egress-proxy.ts`):**
   - Strips all provider/integration secrets (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, Slack/Discord/Telegram/Supabase tokens) from sandboxed child `process.env`.
   - Exposes a per-task loopback proxy (`127.0.0.1:<ephemeralPort>`) that validates allowlisted LLM/MCP hosts, injects credentials outbound from the host vault, enforces FinOps budget limits, and runs `redactSensitiveText` on logs/traces.
5. **Tier 2 Strict Local Container Driver (`container-sandbox.ts`, opt-in):**
   - Auto-detects Docker Desktop, OrbStack, Podman, or Lima.
   - Runs tasks in ephemeral rootless containers (`--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--network=none` default or allowlisted host proxy, strict CPU/RAM/timeout caps) with guaranteed container removal on finish or startup sweep.

## Verification Gate (`npm run verify-local-sandbox`)

- Non-Git snapshot test: agent edits/creates/deletes files inside sandbox → host workspace remains byte-identical → diff matches → Apply updates host + creates undo backup → Undo restores original byte-for-byte.
- Secret isolation test: child process inspects `process.env` and attempts to read a canary secret file outside `<sandboxDir>` → zero raw API keys in env, read blocked/denied.
- Crash/timeout cleanup test: killing a running sandbox task leaves zero orphan child processes or leftover sandbox directories after `WorkspaceAllocationRecovery.destroy()`.
- Tier 2 container command-builder & fixture conformance test passes even on CI runners without Docker daemon; live container smoke runs when Docker is available.
