<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint `48.0.2` — Explicit Isolated Worktree Execution & Independent AOS Test Verification

**Phase:** 48 (`v7.1.0`)  
**Primary Modules:** `agent-os/scripts/panel-routes/desktop-project-execution.ts`, `agent-os/scripts/panel-routes/desktop-project-routes.ts`, `packages/protocol-core/src/task-verifiers.ts`, `packages/protocol-core/src/desktop-project-store.ts`, `packages/lobby-server/src/hosted/project-orchestrator.ts`, `packages/lobby-server/src/routes/project-orchestration-routes.ts`, `packages/local-sandbox/src/cli-sandbox.ts`, `apps/workbench-ui/src/views/ProjectsWorkspaceView.tsx`, `apps/lobby-web/panel/hosted-projects-view.js`

---

## 1. Purpose

Bridge the exact gap in `v7.0.0` where Project assignments stop at text-only proposals (`"No files changed or tests run"`):
1. Add an explicit **Run in isolated worktree** execution mode on a capable Desktop worker profile—while preserving text-only **Draft Proposal** mode honestly whenever no file-editing runtime is selected.
2. Separate **worker-reported** test claims from **AOS-verified** test verdicts executed independently by `task-verifiers.ts` against the exact worktree tree digest.

---

## 2. Functional Requirements

### 2.1 Explicit File-Editing Execution Profile (Zero Silent Fallback)
- Extend Desktop Project outbox execution with two strictly distinct modes:
  - **`draft_proposal`** (existing `executeDesktop()` text-only behavior): produces a child-thread proposal only; never implies workspace mutations or executed tests.
  - **`isolated_worktree`** (new): requires an explicitly selected Desktop execution profile capable of real file edits—either an installed ACP/CLI coding runtime (`codex`, `claude`, `antigravity-agy`, `gemini-cli`) or the tool-equipped local/BYOK harness already proven in Shootout Arena—pinned strictly to the provisioned Git worktree directory.
- **Hard Execution Ceilings (Enforced Before Launch & In-Flight):**
  - **File Scope:** Confined to the isolated Git worktree root + declared allowed paths; symlink/junction escapes outside the worktree fail closed (`PATH_SCOPE_DENIED`); unrelated user edits in the primary checkout are never touched.
  - **OS Sandbox:** Uses existing `packages/local-sandbox/` containment (`bwrap` / Seatbelt / Windows AppContainer + Job Objects) with stripped secrets and declared network allowlist (default zero network for local-only units).
  - **Time & Cost Caps:** Explicit wall-clock timeout and pre-call spend/reservation cap (`Browse only · $0` default; zero silent cloud failover on `local_only` projects).
- **Hosted Clarity:** Hosted Projects continue to refuse code-editing execution on text-only cloud workers (`PROJECT_WORKTREE_REQUIRED`), while explicitly showing in `hosted-projects-view.js` **which worker/executor can perform the assignment** (e.g., paired Desktop Workbench on this repo) and **why a worktree-capable worker is required**.

### 2.2 Independent AOS Test Verification & Provenance Separation
- Immediately after an `isolated_worktree` edit completes, AOS computes the exact canonical worktree tree digest (`tested_tree_sha256`, including staged/unstaged changes excluding `.git`) and executes the unit's declared `TaskVerifierContract` commands directly via `packages/protocol-core/src/task-verifiers.ts` inside the sandboxed worktree with stripped secret environment variables.
- Store the emitted `VerificationVerdict` (`verdictId`, `command`, `exitCode`, `passed`, `artifactSha256`, `outputDigest`, `executedAt`, `durationMs`) with `provenance: 'aos_verified'`.
- **Caller Boolean Hardening (`desktop-project-routes.ts` & `project-orchestration-routes.ts`):**
  - Caller-supplied `verified_tests_passed: true` on `POST .../outbox/:opId/report` is recorded strictly as `provenance: 'worker_reported'` (never promoted to `'aos_verified'`).
  - Unattended downstream progression and `48.0.3` draft PR readiness **require** `provenance: 'aos_verified'` (or reconciled `'ci_observed'`) matching the current artifact digest.
  - Legacy `v7.0.0` outbox records loaded on upgrade are preserved losslessly with `provenance: 'legacy_worker_reported'`.

### 2.3 Cancellation, Fencing & Cleanup
- Cancelling or pausing an in-flight `isolated_worktree` run terminates the entire child process tree, bumps `assignment_revision` / invalidates `lease_token`, refuses any late result payload (`409 WORK_UNIT_FENCED`), and leaves both the primary working tree and any preserved dirty user files intact.

---

## 3. Acceptance & Regression Tests (`verify-phase48-worktree-execution.ts`)

| Case | Verification Requirement | Evidence Class |
|---|---|---|
| **Failing → Passing Real Repair** | Disposable Git repo with a real failing test + unrelated dirty file in primary checkout: worker repairs bug inside isolated worktree, AOS verifier fails before edit and passes after edit (`provenance: 'aos_verified'`), and primary checkout dirty file remains byte-identical. | `[CI-FIXTURE]` + `[NATIVE-CANDIDATE]` |
| **Text-Only Worker Honesty** | Assigning a text-only local model stays strictly `draft_proposal` (`No files changed or tests run`); attempting `isolated_worktree` refuses cleanly with actionable capability guidance. | `[CI-FIXTURE]` |
| **Caller Boolean Refusal** | `POST .../report` supplying `verified_tests_passed: true` without an AOS verifier digest records `worker_reported` only and cannot unlock review/publication readiness. | `[CI-FIXTURE]` |
| **Cancellation & Scope/Cost Refusal** | Mid-run cancel kills process tree cleanly and fences late reports (`409 WORK_UNIT_FENCED`); path escape outside worktree or spend overrun fails closed before side effects. | `[CI-FIXTURE]` + `[NATIVE-CANDIDATE]` |
| **Legacy Record Migration** | Loading a `v7.0.0` store fixture with `verified_tests_passed: true` preserves the record with `provenance: 'legacy_worker_reported'` and zero data loss. | `[CI-FIXTURE]` |
| **Desktop & Hosted UI Clarity** | Chromium confirms explicit **Run in isolated worktree** vs. **Draft proposal** badges on Desktop and clear worker-requirement explanation on Hosted. | `[CANDIDATE-BROWSER]` |
