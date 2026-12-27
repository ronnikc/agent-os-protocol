<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 48 independent review and operator checks

The review compared [#835](https://github.com/ronnikc/agent-os-protocol/pull/835) through [#839](https://github.com/ronnikc/agent-os-protocol/pull/839) at `8a859fbf` with the two acceptance tests in the [phase plan](README.md). [#840](https://github.com/ronnikc/agent-os-protocol/pull/840) carries the fixes. Record results against the commit actually tested in the [evidence register](evidence-register.csv).

| Area | Problem found | What to verify |
| --- | --- | --- |
| Baseline | Installer checksums and host inventory cannot measure work completed. | Record the five independent jobs, intervention counts and external actions separately. |
| PR status | Old results could make a current failure look healthy. An incomplete API response could turn green. | Replay #827 in all three orders. The old timeout stays in history. A failure on the current revision remains blocking. A deployment needs a passing health check at the expected SHA for each service. |
| Worktree | The editor had no production binding. HTTP callers could supply verifier commands. | Run the assigned editor with only approved paths. Change one path or check ID to confirm rejection. Pause during an edit and confirm the child stops and a late result cannot complete the task. |
| Review | The sample bypassed the Project route and used a mock provider. | Retest the selected tree, change the remote to invalidate the preview, then verify one published draft and a matching record after restart. |
| Status and recovery | Missing observations looked like reported zeroes. Native and Node recovery had different rules. | Compare Home, Projects, CLI and tray against the same profile. Restore an interrupted operation and verify the evidence labels before resuming. |

## Configure a local editor

The Desktop operator controls `desktop-workspaces/project-editors.json` in the active user data directory. Keep it outside the checkout. On Unix the operator must own it and group and other users must have no write access. The data below illustrates a single configured local editor. Use actual absolute executable paths and the canonical path of the primary checkout.

```json
{
  "version": 1,
  "profiles": [{
    "workspace": "/home/operator/work/example",
    "agent": "worker-dev",
    "label": "Offline repair",
    "model": "local-coder",
    "localOnly": true,
    "costUsd": 0,
    "paths": ["src/math.mjs", "src/notes.txt"],
    "editor": { "command": "/usr/local/bin/local-editor", "args": ["--offline"] },
    "checks": [{ "id": "math-test", "command": "/usr/bin/node", "args": ["test.mjs"] }]
  }]
}
```

The editor must support local operation without a network or credentials. Desktop appends a single JSON argument with `task`, `instruction`, `paths` and `checks`. Use an installed CLI or adapter that accepts this argument without evaluating it as shell code. On Windows, use a native `.exe` for the editor and checks. Batch wrappers are refused. Each check uses its configured arguments directly. Keep acceptance checks outside the editable paths. Use existing files or directories as write targets. The strict sandbox refuses execution if containment is unavailable.

For the Windows Node.js example the verification arguments are `["--no-global-search-paths", "--preserve-symlinks-main", "--preserve-symlinks", "test.mjs"]`. This keeps module resolution inside the isolated checkout without giving the process access to the operator's home directory. Use the same configured arguments for the initial check and the retest.

## Exercise the delivery path

1. In a disposable project, start with a failing test and leave an unrelated edit in the primary checkout. In Projects, dispatch a code assignment to the configured worker. Enter comma-separated paths and the configured check IDs in order. The assignment must match exactly one profile.
2. Select **Run in isolated worktree**. Inspect the failed test before the run, passing evidence afterward and unchanged primary edit. The paired operator reviews the worker's changes.
3. Open **Review changes and prepare draft PR**. Stage the repair and exclude an optional hunk. Review the selected files and digest. Select **Review and retest selection**. Only a passing retest opens the signing preview. If a retest fails, change the selected hunks and run it again.
4. Check the repository, base branch, source commit, selected tree, assignment revision and draft-only action. Sign the displayed terms digest with a trusted Ed25519 approver using the displayed request, lobby and agent IDs. Supply only the signed DecisionReceipt. A different push URL, changed base or unrelated PR must halt publication.
5. After the draft is created, restart Desktop and confirm one open draft at the pushed commit. Choose **Inspect Delivery Record v1** and verify the PR URL, tested tree and reviewer. On interrupted publication, startup only looks for an existing draft. **Reconcile approved draft** explicitly resumes that same approved operation if a retry is necessary.

## Deployment prerequisite

The [last deployment examined](https://github.com/ronnikc/agent-os-protocol/actions/runs/52068202826/job/161006112238) reported missing SSH host pins. Verify both host keys through the infrastructure owner's trusted console or inventory before merging. Enter the verified OpenSSH public host records in the repository secret `SSH_KNOWN_HOSTS`. Use exact hostnames for port 22 and `[host]:port` for other ports. The wallet uses the lobby host. Do not use an unauthenticated network scan as the source of trust.

Missing, invalid or incomplete pins stop deployment before any connection. OpenSSH also checks the key presented by each host. The CI check uses temporary keys and offline configuration inspection only. Record a subsequent authorized deployment separately.

## Evidence limits

`npm run verify-phase48` exercises the operator routes, a disposable Git remote, independent checks, a provider outage, a lost create response and durable restart. The PR provider in that test is a fixture. CI on Linux and Windows requires native containment. A local host without it exercises publication with a trusted fixture editor and reports that limitation.

A live provider run, installed-machine checks, five-job measurements, a bounded AOS-through-AOS delivery, signing verification and owner release approval remain separate. Keep the current release version until those decisions are recorded.
