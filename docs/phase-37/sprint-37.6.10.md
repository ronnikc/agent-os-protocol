<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.6.10 | Workbench publication, gateway and companion

**Phase:** 37 / AO-37F

**Target Release:** v5.8.0

**Status:** Implemented (PR pending CI / independent review)

**Created:** 2026-12-20

**Priority:** Required for v5.8.0

**Trace:** 7F · Desktop recovery · [Release sequence and gates](execution.md)

## Goal

Review and publish only selected changes, reconnect the configured client and revoke a phone grant without losing the owner's work.

## Dependencies

Use the accepted outputs of [37.6.9](sprint-37.6.9.md) in the v5.8.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [apps/workbench-ui/src/App.tsx](../../apps/workbench-ui/src/App.tsx)
- [agent-os/scripts/panel-routes/workbench-routes.ts](../../agent-os/scripts/panel-routes/workbench-routes.ts)
- [packages/relay/src/workbench-publisher.ts](../../packages/relay/src/workbench-publisher.ts)
- [packages/adapters/src/unified-mcp-gateway.ts](../../packages/adapters/src/unified-mcp-gateway.ts)
- [packages/lobby-server/src/companion-pairing.ts](../../packages/lobby-server/src/companion-pairing.ts)

## Work Breakdown

1. Test threads, palette, PTY, worktree isolation, permission indicators, all four permission modes, wallet and marketplace access. Preserve manual edits, unrelated staging and untracked files across review.
2. Bind selected hunks to a reviewed tree and receipt. Persist publication ID, target ref and observed remote outcome. Recover by lookup after a lost response before any further write.
3. Preview and restore client configuration for Claude Code, Codex, Gemini CLI, OpenCode and Cursor on supported platforms. Scope paired companion access to one thread and decision. Revoke access across reconnects.

## C.1 API Contract Trace

Trace the Workbench route to publisher, review receipt, Git adapter and durable publication record. Feed MCP and CLI through the same capability decision. Pairing grants identify thread, allowed actions, expiry and revocation state. A QR code grants no ambient shell permission.

For a remote lobby, the manager supplies the selected pending `requestId` when calling `POST /api/v1/agent-lobby/:id/companion/pair`. The server binds the agent, thread when present, and current terms. A missing or changed selection requires a fresh pairing. The QR and session share one expiry. Sessions end on restart or revocation. Only a digest recording the signer’s completed confirmation persists, so re-pairing cannot repeat it. Custom lobby stores must implement `recordCompanionDecision` before they can acknowledge co-signs. The local Panel remains inspection-only.

## C.2 Form Completeness Gate and accessibility

Show branch, workspace and mode, selected diff, destination and result. Present the exact co-sign terms, expiry and revocation. Preserve focus on hunk changes, failure and recovery.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Stage two unrelated edits and leave an untracked file. Select one of two further hunks. On a disposable Git fixture prove the resulting tree contains exactly the approved change and all unrelated local bytes remain.
2. Change the base after review and require fresh approval. Simulate lost push and PR responses across restarts. Prove one remote branch update and one PR using the test adapter.
3. Restore each client profile byte for byte. A changed file requires conflict handling. Check least authority across CLI and MCP with identical decisions.
4. Check light and dark themes and keyboard-only use. Revoke an active companion, reconnect and confirm no more reads or approvals. Reject reuse of a completed decision.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.6.10-1 through 37.6.10-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-phase37-workbench
npm run verify-phase37-workbench-publish
npm run verify-phase37-workbench-recovery
npm run verify-mobile-companion
```

## Risk Assessment and rollback

Publication uncertainty can lead to a duplicate PR. Pause publication, preserve local state, look up the prior result by remote ref and commit, then resume only with verified state.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Workbench and relay | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Automatic push of the whole worktree | Scope boundary | Require fresh selection and a matching approval. |
