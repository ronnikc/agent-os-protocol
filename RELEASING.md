<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Releasing Agent OS Protocol

How a release is cut. The project versions the **repository as a whole** (a git tag). Pushing a
`vX.Y.Z` tag also publishes the 5 public standalone SDKs to npm (`@agent-os-protocol/*`) and the
Python bridge to PyPI (`agent-os-bridge`) — see _Publishing the SDKs_ below. The remaining internal
`@agent-os/*` workspace packages are private and are not published.

## Versioning

- [Semantic Versioning](https://semver.org/): `MAJOR.MINOR.PATCH`.
- Pre-1.0, breaking changes may land in a `MINOR` bump; treat the API as evolving.
- The single source of truth for the current version is `package.json` `"version"`, and the top
  entry of [`CHANGELOG.md`](CHANGELOG.md) must match it (enforced by `npm run verify-launch`).

## Release checklist

1. **Land all work for the release on `main`** via PRs (never push to `main` directly).
2. **Update the version** in `package.json` (e.g. `0.1.0`).
3. **Update [`CHANGELOG.md`](CHANGELOG.md)** — move items out of `Unreleased` into a new dated
   version section whose number equals `package.json`'s version.
4. **Green the gates** from a clean tree:
   ```bash
   npm ci
   npx tsc -b
   npm run verify-all
   npm run smoke           # fresh clone boots Panel + Lobby + Relay end-to-end
   ```
   `verify-launch` also re-checks the brand/domain gates, license, and changelog↔version match.
5. **Merge** the release PR once green.
6. **Tag the merge commit** and push the tag:
   ```bash
   git checkout main && git pull
   git tag -a v0.1.0 -m "Agent OS Protocol v0.1.0"
   git push origin v0.1.0
   ```
7. **Publish release notes** on GitHub for the tag, using the matching `CHANGELOG.md` section.

> The tag points at the **merge commit on `main`**, not a feature-branch commit — so cut it after
> the release PR is merged.

Before opening the repository to the public, verify these flows on the release candidate:

- A fresh Windows and Linux checkout can boot the local panel and complete one task with a local
  agent. On a test lobby, repeat the task across the WebSocket and verify disconnect and reconnect.
- The live GitHub App can open a reviewable canary PR against the demo repository. Verify that
  guests cannot dispatch work or manage the lobby.
- On a wallet-enabled machine, create a disposable private lobby, activate a member, admit an agent
  with its registered DID, then revoke access and confirm that the connection closes and rejoin is
  denied. Check that the public roster's verification badges agree with the registry.
- Compare both deployments' `/health` revisions with the tested SHA. Check the Git history and
  public demo content for credentials, private workspace data, and references that need redaction.
  In particular, review the historical `lobby-store-db.json` before publishing the commit history.
- Confirm that temporary live test-admin access has expired or been removed from deployment
  configuration. Keep the public demo available under its normal wallet and membership rules.

Set `AGENT_OS_PUBLIC_LOBBY_OWNER` before deploying if the production lobby has no owner. Use the
operator's full Concordium wallet DID. A wallet already recorded as the owner retains control.

## What a release contains

A clone at a release tag runs **Local Mode** (`npm run agent-os-panel`), connects to a **lobby**
(`npm run lobby` / `--lobby` / `AGENT_OS_LOBBY_URL`), and passes `npm run verify-all` + `npm run
smoke` with no network, runtime, or API key required for the suites. See
[`docs/getting-started.md`](docs/getting-started.md).

## Publishing the SDKs

Pushing a `vX.Y.Z` tag runs [`.github/workflows/publish-sdk.yml`](.github/workflows/publish-sdk.yml):

- **npm** — `@agent-os-protocol/{protocol-core,lobby-client,concordium-commerce,local-wallet,governance-bridge}`
  are built, verified (`npm run build-sdk` + `npm run verify-sdk-packages`), attached to the GitHub
  Release as `.tgz`, and published with provenance. Auth is either npm Trusted Publishing (repo
  variable `NPM_TRUSTED_PUBLISHING=true`; each package needs a trusted publisher for this workflow
  that allows `npm publish`) or the `NPM_TOKEN` secret. npm cannot configure a trusted publisher
  for a package that does not exist yet, so a brand-new package's first publish uses `NPM_TOKEN`.
- **PyPI** — `agent-os-bridge` is built from `sdks/python/agent_os_bridge/` and published with
  PyPI Trusted Publishing (owner `ronnikc`, repo `agent-os-protocol`, workflow `publish-sdk.yml`,
  no environment). No API token is stored.

Before tagging, the versions must agree: root `package.json`, the 5 SDK `package.json` files and
their cross-SDK dependency ranges, and `sdks/python/agent_os_bridge/pyproject.toml`. Registry
versions are immutable — a failed publish is fixed forward with a new patch version.

## Deferred (infra-gated — not part of the tag yet)

These need external infrastructure that cannot be booted or verified in CI, and are tracked in
[`agent-os/STATE.md`](agent-os/STATE.md):

- **npm publishing** of the bundled UI Assist framework wrappers (`-react`/`-next`/`-vue`/…) —
  needs a bundler.
- **Phase 2 commerce rollout** requires independent x401 verifier evidence, sponsored x402 settlement evidence, and agent wallet lifecycle verification. Live Marketplace escrow additionally requires released Concordium PLL support and finalized testnet evidence. See the [commerce release gates](docs/agent-wallets-and-payments-plan.md).
- **Phase 2 flagship recording and public benchmarks** follow beta exit and verification on a frozen release candidate. The [release evidence plan](docs/phase-2-release-evidence.md) records the clean-install rehearsal and publication criteria.


---

Licensed under **Apache-2.0** · © 2026 R Digital.
