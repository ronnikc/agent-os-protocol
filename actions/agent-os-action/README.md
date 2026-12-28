<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# GitHub PR steward

Use a clean job with Node 22.19+ or 24 and a full commit pin for this Action. Do not check out the pull request, run project code in the job or use `pull_request_target`. Keep write credentials and the grant in an operator-controlled protected environment with approval and trusted workflow restrictions. Use a dedicated bot account with comment access only. A composite action cannot remove credentials or permissions already issued to the caller. Skip the entire privileged job for forks.

```yaml
on: pull_request
permissions: {}
jobs:
  observe:
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    concurrency: steward-${{ github.repository }}-${{ github.event.pull_request.number }}
    steps:
      - uses: ronnikc/agent-os-protocol/actions/agent-os-action@REPLACE_WITH_REVIEWED_40_HEX_SHA
        with:
          pr-number: ${{ github.event.pull_request.number }}
          is-fork: ${{ github.event.pull_request.head.repo.full_name != github.repository }}
```

The default verifies job identity and makes no repository writes. The current PR head and the GitHub job SHA can differ. For one authorized comment upsert, set `mode` to `upsert_reconciled_comment` and supply `write-grant-id`. Set the step environment from protected configuration. Keep the concurrency group above across all jobs for this bot and PR.

- `AGENT_OS_GITHUB_READ_TOKEN` can read PR metadata for a private repository. Public PR metadata needs no token.
- `AGENT_OS_GITHUB_WRITE_TOKEN` belongs to the dedicated comment author.
- `AGENT_OS_COMMENT_GRANT` contains operator-approved JSON with all fields below. Use the exact signed workflow reference and fresh revision values. A bare grant ID has no authority.

```json
{
  "grantId": "approved-review-101",
  "allowedRepository": "example/disposable",
  "prNumber": 101,
  "headSha": "<40-hex PR head>",
  "jobSha": "<40-hex GITHUB_SHA>",
  "workflowRef": "example/disposable/.github/workflows/steward.yml@refs/pull/101/merge",
  "commentAuthor": "steward[bot]",
  "expiresAtIso": "<short UTC expiry>"
}
```

The Action verifies the signed identity, checks the open PR and its origin, then scans comment pages for the author and exact first-line marker. Re-run after an interrupted write to reconcile an existing comment. Incomplete listings or duplicate bot markers require human reconciliation. Draft publication remains a separate signed Desktop operation. This job never merges or closes a PR.
