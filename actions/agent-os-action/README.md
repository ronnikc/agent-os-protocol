<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS PR Steward & OIDC Queue Action (`actions/agent-os-action`)

Official short-lived OIDC GitHub Action for Agent OS Protocol (`v7.3.0`, Phase 50 `P09`).

## Security Model

1. **Identity Is Separate From Write Authority:** Authenticates the running workflow via GitHub's short-lived OIDC JWT (`id-token: write` to request the token from `ACTIONS_ID_TOKEN_REQUEST_URL`) and validates `iss`, `aud`, `exp`, `nbf`, `sub`, `repository`, and `sha`. Verified OIDC identity **never** grants write permission on its own — writing a reconciled comment requires an explicit separate operator write grant (`write-grant-id`) plus a non-fork PR.
2. **Untrusted Forks Stay Strictly Read-Only:** Any PR where `head.repo.full_name !== base.repo.full_name` or `is-fork != 'false'` is locked to `read_only_observe` with zero write grants and zero secret usage (`FORK_PR_READ_ONLY`).
3. **One Reconciled Marker-Backed Comment:** Updates a single HTML-marker-pinned comment (`<!-- agent-os:pr-steward:v1 ... -->`) in place rather than spamming threads. Close and merge actions are emitted strictly as human proposals — never executed automatically.

## Example Usage (Read-Only Observation Default)

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v7
  - uses: ./actions/agent-os-action
    with:
      pr-number: ${{ github.event.pull_request.number }}
      is-fork: ${{ github.event.pull_request.head.repo.full_name != github.repository }}
      mode: read_only_observe
```
