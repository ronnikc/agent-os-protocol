<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Operating one GitHub queue

## Connect in observation mode

Supply `AGENT_OS_GITHUB_QUEUE` as a JSON string in the operator service environment before starting the panel. Keep it outside the checkout. Configure `AGENT_OS_GITHUB_READ_TOKEN` separately for private repository access. Give that token read access to issues, pull requests and checks on the selected repository. Keep write credentials out of the panel, browser and worker environment.

```json
{
  "repository": "example/disposable-repo",
  "workspace": "/absolute/real/path/to/checkout",
  "projectId": "replace-with-existing-project-id",
  "mode": "observation",
  "requiredLabels": ["agent-os-ready"],
  "excludedLabels": ["manual-only", "security-embargo"],
  "allowedAuthorAssociations": ["OWNER", "MEMBER"],
  "allowedBaseBranches": ["main"],
  "checkAppId": 15368,
  "requiredCheckNames": ["verify (ubuntu-latest)", "verify (windows-latest)"],
  "maxBudgetUsd": 0
}
```

Replace the example check producer ID and check names with the trusted values from the repository. The first allowed base branch is the issue target. On Hosted use `lobbyId` in place of `workspace`. Hosted managers get observation only. Desktop needs a paired operator.

Open Projects, select the project's Outbox and refresh the GitHub queue. The view reports issue eligibility, exclusion reasons, check freshness, the observed revision and the observation time. No configuration means disconnected. A request failure must be resolved before relying on readiness. The view shows up to 100 issue-list entries including PRs and 20 open PRs. An incomplete set of check runs blocks readiness.

## Assign a single issue on Desktop

Keep the observation settings and explicitly opt in by setting `mode` to `single_issue_execution`. Add the following fields to the same operator configuration.

```json
{
  "stateDir": "/private/agent-os/queue-state",
  "worker": "local-editor",
  "reviewer": "independent-reviewer",
  "paths": ["src/math.mjs"],
  "acceptanceChecks": ["math-test"]
}
```

Use a dedicated directory outside the checkout, owned by the service account with mode 0700 on Unix or a private ACL on Windows. Keep it across restarts. The worker and reviewer must be distinct members of the project roster. Match the paths and check IDs to a local-only, zero-cost entry in the operator's existing `project-editors.json`.

Choose **Assign issue** and confirm the displayed issue. The server re-reads the issue before admission, editing and publication. The issue text cannot supply commands, credentials, paths or check policy. Use the normal Project controls to start the isolated worker, review the selected changes, retest the selection and authorize the exact draft publication. Check the Delivery Record after publication. After an interrupted write reconcile the existing operation before attempting further work. A stale assignment requires human review. Keep its evidence and never remove the state directory to clear a block.

The [pinned GitHub Action](../../actions/agent-os-action/README.md) manages one status comment under its own short-lived grant. A successful queue check has no merge, close, release or deploy permission.

## Evidence and authorization

- For `browser-assert`, pass a required verifier ID and the matching operator-owned spec to `runBrowserTaskVerifier`. Serve a disposable preview using synthetic data. Each run uses a fresh profile and the same exact origin for the page and its read-only resources. Mark sensitive elements with `data-aos-redact`. Store optional PNG evidence in a private temporary directory. Never use production secrets as preview content. Build the before/after proof from the two original runs and their measured tree digests.
- For `agent-os scan --assurance-intake report.sarif --workspace PATH --commit SHA`, the operator can supply an expiring `AGENT_OS_ASSURANCE_GRANT` JSON object in the trusted scanner process. Set `workspace` to the canonical path, `commitSha` to the exact revision, `owner` to the matching CODEOWNERS identity, `paths` to the authorized files and `expiresAt` to the UTC expiry. Pin `policyDigest` to the SHA-256 of the reviewed SECURITY.md text, `ownersDigest` to the SHA-256 of JSON.stringify of the reviewed parsed rules and `regressionContractDigest` to the SHA-256 of JSON.stringify of the reviewed verifier contract. None of these approvals can come from the submitted report. The old `--owner-approved` switch cannot authorize remediation. Closure requires an independent passing result on the same current worktree.
- For review lessons include `script_sha256` for the exact Node regression file. Review the script, commit, proposer, expiry and target paths before adoption. A different authenticated reviewer must approve. The registry checks the script pin and changed paths before execution. Approval alone never launches a script.

## Verification

Run `npm run verify-phase50` and `npm run verify-phase48-review-and-publish`. The latter exercises the connected queue with a disposable Git remote, scoped worktree, red and green unit and browser evidence, independent selection review, signed draft approval, interrupted publication, restart recovery and status reconciliation. Provider calls in these tests use fixtures. Physical device, live-provider and release evidence remain separate.
