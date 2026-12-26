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
8. **Verify & sync the public website download manifest (mandatory post-publication handoff for `v6.6.0`, `v6.7.0`, and later):**
   Once `publish-sdk.yml` (`verify-publication`) succeeds and the real `SHA256SUMS.txt` is published on GitHub Releases:
   - Download the published `SHA256SUMS.txt` from `https://github.com/ronnikc/agent-os-protocol/releases/download/vX.Y.Z/SHA256SUMS.txt` into `docs/phase-43/evidence/vX.Y.Z-SHA256SUMS.txt` (do not edit locked Phase 38–42 docs).
   - Update `apps/website/download/release-manifest.json`, `apps/website/download/index.html`, and `apps/website/quickstart/index.html` to pin the exact published `vX.Y.Z` tag, date, URLs, and 6 SHA-256 digests. Never pre-pin an unpublished tag whose installers have not been built and verified.
   - Run `npm run verify-phase41-downloads-and-news` (confirming recorded manifest digests match the published `SHA256SUMS.txt` byte-for-byte) and merge the website handoff PR so `deploy.yml` publishes the verified download manifest.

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

Before tagging, the versions must agree: root `package.json`, the 7 SDK `package.json` files and
their cross-SDK dependency ranges, `sdks/rust/agent-os-bridge/Cargo.toml`,
`apps/desktop/src-tauri/tauri.conf.json` and `sdks/python/agent_os_bridge/pyproject.toml`. The
release workflow's `plan` job refuses the tag otherwise. Registry versions are immutable — a failed
publish is fixed forward with a new patch version.

## Release pipeline (one owner)

The tag push runs [`.github/workflows/publish-sdk.yml`](.github/workflows/publish-sdk.yml) (shown as
"Release (SDKs, desktop, images)"). Keep that file name: the npm and PyPI trusted publishers are
registered for it. All decisions come from
[`scripts/release/release-plan.mjs`](scripts/release/release-plan.mjs), which
`npm run verify-release-workflows` tests.

| Job | What it does |
|---|---|
| `plan` | Accepts only a strict `vX.Y.Z` tag. The tag must resolve to the pushed commit and every version file must match it. Pre-release tags such as `v5.4.0-rc.1` are refused. It also decides `latest`: true only when the tag is the highest strict-semver tag in the repository. |
| `publish-sdks`, `publish-python`, `publish-rust`, `desktop` | Producers. They build from the planned commit and publish to npm, PyPI and crates.io. Each stages its release files as a `release-asset-*` workflow artifact (7 SDK tarballs, `agent-os-protocol-bridge-X.Y.Z.crate`, 6 installers + 6 manifests). None of them touches the GitHub Release. `desktop` calls [`release-desktop.yml`](.github/workflows/release-desktop.yml) as a reusable workflow. |
| `github-release` | The only job that creates or edits the GitHub Release. It waits for every producer, so whether the Rust job finishes first or last makes no difference. It checks the staged set against the expected manifest. It creates the release once with `--verify-tag`, uploads with `--clobber` and clears draft and pre-release flags. A rerun, or a draft left by a failed run, converges on the same single release. |
| `lobby-image`, `identity-bridge-image` | Call [`publish-lobby-image.yml`](.github/workflows/publish-lobby-image.yml) and [`publish-identity-bridge-image.yml`](.github/workflows/publish-identity-bridge-image.yml) through `workflow_call`, passing the validated tag and commit. Each builds that exact commit and smoke-tests it. It pushes `:vX.Y.Z`, but never overwrites a version tag built from another commit. It moves `:latest` only if the tag is still the highest release after a fresh `git fetch --tags`. |
| `verify-publication` | The completeness gate. Every job must have succeeded. The release must be published, not a draft or a pre-release, and must carry every expected asset. Both `ghcr.io/...:vX.Y.Z` digests must resolve to the digests the builds reported. When the tag is the highest release, `:latest` must match them. |

Why the images are called explicitly: a release created with `GITHUB_TOKEN` does not start other
workflows. For that reason the old `release: published` trigger never fired for v5.1.0–v5.3.0. The
trigger is removed rather than kept as a fallback. A release created by hand would start a second
build of the same tag, racing the explicit call. Branch pushes to `main` only push `:sha-<short>`.
`:latest` now means "the highest release".

Reusable workflows inherit the caller's
`GITHUB_TOKEN`. The caller grants `packages: write` to the image jobs and `contents: write` to
`github-release` only.

Rerunning a release: use "Re-run failed jobs" on the tag's run. Alternatively, dispatch
`publish-sdk.yml` from `main` with `tag=vX.Y.Z`, `sha=<commit>` and `dry_run=false`. With
`dry_run=true` (the default), the dispatch validates the tag and builds its commit without
publishing. A dispatch without a tag builds the selected branch.

### Desktop signing keys (Phase 47 `E47-07` Hardened Pipeline)

A standalone dispatch of [release-desktop.yml](.github/workflows/release-desktop.yml) accepts only a dry run. It builds unsigned Windows packages, an ad-hoc signed macOS app with unsigned DMG, and an unsigned updater feed. It skips notarization and release attestations. For a real build, push the validated release tag or dispatch [publish-sdk.yml](.github/workflows/publish-sdk.yml) on protected `main` with that tag and `dry_run=false`. On historical tags the dispatch uses the current workflow’s signing and verification scripts while building the tagged application.

Configure `release-signing` in GitHub Environments before providing credentials. Require human approval and restrict it to protected release tags and the protected `main` branch used for authorized backfills. The workflow selects this environment for publication planning and desktop jobs. Owners control its protection rules. Keep `desktop-build` free of signing secrets and set enforcement flags as repository variables.

Signing tracks remain optional pending owner provisioning. Each missing track emits a warning. Confirm the unsigned distribution disclosure with the owner before publishing without credentials.

- **Windows** uses `WINDOWS_SIGNING_PROVIDER=publisher-cert-signtool` or `custom-signtool` with `WINDOWS_CUSTOM_SIGN_ARGV_JSON` or `WINDOWS_CUSTOM_SIGN_COMMAND`. Configure `WINDOWS_EXPECTED_PUBLISHER` or `WINDOWS_EXPECTED_THUMBPRINT` to pin the expected signer. The workflow signs the Node sidecar before packaging. Tauri’s `bundle.windows.signCommand` signs the application and installers. The [verification script](scripts/release/sign-windows-authenticode.ps1) checks SignTool, timestamps and publisher identity. SignPath Foundation declined Windows OSS signing. Certificate selection, Microsoft Store MSIX, and Apple enrollment remain separate owner decisions. See [signed release engineering](docs/phase-47/signed-release-engineering.md).
- **macOS** uses `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` and `APPLE_SIGNING_IDENTITY`. Provide either `APPLE_ID`, `APPLE_APP_PASSWORD` and `APPLE_TEAM_ID`, or `APPLE_API_KEY`, `APPLE_API_ISSUER` and `APPLE_API_KEY_P8_BASE64` (base64 of the App Store Connect key file). An existing runner file can also be referenced with `APPLE_API_KEY_PATH`. The verifier checks app and DMG signatures, Hardened Runtime on embedded code including the Node sidecar, stapling and Gatekeeper.
- **Updater** uses `AGENT_OS_UPDATER_ED25519_PRIVATE_KEY_PEM` to sign `latest.json`. The release checks its signature and installer map and compares the downloaded feed with the staged SHA-256.
- **Detached Tauri signatures** use the literal base64 key file contents in the `TAURI_UPDATER_PRIVATE_KEY` secret and, for encrypted keys, `TAURI_UPDATER_PRIVATE_KEY_PASSWORD`. Independently pin the matching base64 `.pub` file contents in the `TAURI_UPDATER_PUBLIC_KEY` variable. Supplying any of these inputs enables this check on a real release. Missing counterparts or failed verification stop publication. With strict signing off and all three unset, the release reports that this track is unsigned.

After package verification the Ubuntu signer runs Tauri on copies of the six final installers and verifies each signature with minisign against the original file and pinned public key. Download `desktop-updater-signatures` from the Actions run for the Tauri `.sig` files and matching `SHA256SUMS.txt`. These are audit evidence. The public asset list and Panel update feed remain unchanged. The desktop application does not acquire native updater support through this step.

Ubuntu CI runs `bash scripts/release/install-updater-tools.sh` and `bash scripts/release/test-updater-signatures.sh` with disposable keys and synthetic files. Set `RUNNER_TEMP` to a new temporary directory to reproduce this locally on x86-64 Linux. This fixture tests both success and refusal of a wrong public key or modified installer. Production signing and installed-device evidence remain separate.

`AGENT_OS_REQUIRE_RELEASE_SIGNING=true` requires complete signing inputs. `AGENT_OS_REQUIRE_WINDOWS_SIGNING=true` enforces Windows signing independently. The desktop job must verify all six installer checksums, match the Windows and macOS report digests against those same files, and stage the manifests before registry or container publishing starts. The publication gate checks each downloaded installer against exactly one checksum for its version. Clean-device installation and updater trust with an independently distributed key still require separate evidence.

Configure the Panel with the independently distributed public key in `AGENT_OS_UPDATER_ED25519_PUBLIC_KEY_PEM`. Keep the corresponding private key exclusively in the release signer. The Panel uses the project release feed and refuses a verified update without the pinned key and a valid signature. The SDK's explicit `requireSignature: false` mode without a key returns version metadata only. It cannot offer an unsigned download.

### Hosted Project text workers

New Projects use manual assignment by default. Hosted drafts require a named running worker, an active Hosted model policy with quota, and a manager confirming one text-only turn. Existing BYOK credentials use `metered_api`. A positive estimate and a signed, single-use `financial_spend` approval must cover the exact task, provider profile, worker, context and project revision. The estimate is informational. Configure hard limits on the provider account and set Hosted token limits in Apps. Approval alone starts no work.

Leave `AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS` unset unless the operator has independently verified a zero marginal cost account. This optional server-only JSON array defaults to empty. Each entry requires the exact `lobby_id`, live `agent_id`, configured `provider`, `model`, `endpoint` (the exact configured base URL or `default`), and `credential_sha256` (lowercase SHA-256 of the credential computed privately). For agents assigned an ID at launch, set `AGENT_OS_HOSTED_INCLUDED_PROJECT_BINDINGS_FILE` to a read-only mounted JSON file (up to 64 KiB) and update it atomically with the live session ID. The file takes precedence over the inline array. Only deployment operators may write it. Keep configuration in the deployment secret store. Never put a key or its fingerprint in the UI, logs or release evidence. A role, display name or client estimate cannot grant included billing. Verify the board shows the intended profile and billing mode before confirming.

A closed browser leaves the server turn running. After a server restart or lost connection, reconcile interrupted work and explicitly resume. Verify the current roster and reassign disconnected workers before starting a new attempt. A replacement session cannot inherit a signed spend approval. Review the saved child-thread artifact before accepting. Repository changes still require an isolated worktree.

## Backfilling images and release assets

Run backfills from `main` after this pipeline has landed there. The dispatched workflow must be
the new one. `latest` only moves forward: backfilling an older tag pushes only its version and
`sha-` tags.

**1. Inspect before rebuilding.** Anonymous pulls work for the public packages. To check one
reference directly, run `docker buildx imagetools inspect ghcr.io/ronnikc/<image>:<tag>`:

```bash
for image in agent-os-protocol-lobby agent-os-concordium-identity-bridge; do
  for tag in v5.1.0 v5.2.0 v5.3.0 latest; do
    # wraps `docker buildx imagetools inspect --format '{{json .Manifest}}'`; exit 1 = not found
    printf '%s:%s  ' "$image" "$tag"
    node scripts/release/release-plan.mjs image-digest --image "ghcr.io/ronnikc/$image" --tag "$tag" || echo "missing"
  done
done
```

The six historical references were checked on 2026-12-19. All six (`:v5.1.0`, `:v5.2.0` and
`:v5.3.0` for both images) returned `not found`. `:latest` resolved to the `:v5.0.1` digest for
both images, built from `118b97a2f2310d9686e92a8da3c7c1d42f78aab8`. Re-run the loop before
dispatching. If a tag now exists, the workflow reuses it when its
`org.opencontainers.image.revision` label equals the tag's commit. It refuses to overwrite it
otherwise.

**2. Dispatch one backfill per tag, with its commit.** Each commit is `git rev-list -n1 <tag>`, after
`git fetch origin --tags`:

| Tag | Commit |
|---|---|
| `v5.1.0` | `397dc287044d37fee1d14698de29533ff964ee53` |
| `v5.2.0` | `8989888e52389ba9987630cc3f04a2fc48b4e71c` |
| `v5.3.0` | `9bfc7ce763b360408c36950793fe6175327afe79` |

```bash
gh workflow run publish-lobby-image.yml --ref main -f tag=v5.1.0 -f sha=397dc287044d37fee1d14698de29533ff964ee53
gh workflow run publish-lobby-image.yml --ref main -f tag=v5.2.0 -f sha=8989888e52389ba9987630cc3f04a2fc48b4e71c
gh workflow run publish-lobby-image.yml --ref main -f tag=v5.3.0 -f sha=9bfc7ce763b360408c36950793fe6175327afe79
gh workflow run publish-identity-bridge-image.yml --ref main -f tag=v5.1.0 -f sha=397dc287044d37fee1d14698de29533ff964ee53
gh workflow run publish-identity-bridge-image.yml --ref main -f tag=v5.2.0 -f sha=8989888e52389ba9987630cc3f04a2fc48b4e71c
gh workflow run publish-identity-bridge-image.yml --ref main -f tag=v5.3.0 -f sha=9bfc7ce763b360408c36950793fe6175327afe79
```

Each run fails before building if the tag does not resolve to the given commit. It also fails if
that commit's `package.json` carries another version. If v5.4.0 is already tagged, none of these
runs moves `:latest`. Otherwise `v5.3.0` moves it forward from v5.0.1. Afterwards, rerun step 1:
each `:vX.Y.Z` must resolve.

**3. Re-attach the missing `.crate` to v5.1.0, v5.2.0 and v5.3.0.** Those releases lack
`agent-os-protocol-bridge-X.Y.Z.crate`, although crates.io has all three versions. Attach the
registry's own bytes, verified against the crates.io checksum, so the GitHub asset matches the
published crate exactly:

```bash
for v in 5.1.0 5.2.0 5.3.0; do
  f="agent-os-protocol-bridge-$v.crate"
  curl -fsSL -o "$f" "https://static.crates.io/crates/agent-os-protocol-bridge/$f"
  want=$(curl -fsSL -A agent-os-release "https://crates.io/api/v1/crates/agent-os-protocol-bridge/$v" | jq -r .version.checksum)
  echo "$want  $f" | sha256sum -c -
  gh release upload "v$v" "$f" --clobber --repo ronnikc/agent-os-protocol
done
```

The expected checksums are:

| Version | SHA-256 |
|---|---|
| 5.1.0 | `21f08cb6e5f8d76b4c87b2e7895852b846710b825f376936435a4b528f803c56` |
| 5.2.0 | `42788dc79f2ce89383794c980b2178844153ca7f7daa66de432845ae4743834e` |
| 5.3.0 | `b76a882956be18e580fc350da21820c36df76ba1601029563b29a4bc15b66320` |

Then confirm each release is complete:
`GH_REPO=ronnikc/agent-os-protocol node scripts/release/release-plan.mjs verify-release --tag v5.1.0 --version 5.1.0`.
Repeat for 5.2.0 and 5.3.0.

## v6.0.0 Offline Release Rehearsal & Channel Rollback

Before cutting or tagging `v6.0.0` (only after explicit owner authorization), run the read-only offline rehearsal and verify checksums:

```bash
node scripts/release/release-plan.mjs rehearsal --version 6.0.0
npm run verify-v6-distribution-rehearsal
```

- **Read-only guarantee:** `rehearsal` outputs the deterministic 20-asset manifest, GHCR image tags, PyPI/crates.io/Go coordinates, and `publishingEndpointCalled: false`. It never tags, pushes, or calls a publish API.
- **Checksums & signatures:** After authorized publication, download `SHA256SUMS.txt` from the GitHub Release, verify every installer/SDK tarball/crate with `sha256sum -c SHA256SUMS.txt` (or `Get-FileHash -Algorithm SHA256` on Windows), and verify `latest.json` updater signatures and GHCR image digests via `release-plan.mjs verify-images`.
- **Channel rollback:** Registry versions on npm, PyPI, and crates.io are immutable — fix forward with a new patch version. For GitHub Releases, Desktop updater metadata, and hosted sites, hold announcements, restore the prior supported release tag (`v5.9.0`) as the recommended download/image digest, and document the affected version before issuing the corrective release.
- **Go nested modules:** `sdks/go/agentosbridge`, `sdks/go/agentosbridge-concordium`, and `sdks/go/agentosbridge-pq` use unsuffixed `go.mod` paths; a root `v6.0.0` tag does not publish Go `v6` submodules. Consume them via a validated commit or pseudo-version pending an explicit reviewed Go `/v6` module-path and prefixed-tag decision.

## Deferred (infra-gated — not part of the tag yet)

These need external infrastructure that cannot be booted or verified in CI, and are tracked in
[`agent-os/STATE.md`](agent-os/STATE.md):

- **npm publishing** of the bundled UI Assist framework wrappers (`-react`/`-next`/`-vue`/…) —
  needs a bundler.
- **Phase 2 commerce rollout** requires independent x401 verifier evidence, sponsored x402 settlement evidence, and agent wallet lifecycle verification. Live Marketplace escrow additionally requires released Concordium PLL support and finalized testnet evidence. See the [commerce release gates](docs/agent-wallets-and-payments-plan.md).
- **Phase 2 flagship recording and public benchmarks** follow beta exit and verification on a frozen release candidate. The [release evidence plan](docs/phase-2-release-evidence.md) records the clean-install rehearsal and publication criteria.


---

Licensed under **Apache-2.0** · © 2026 R Digital.
